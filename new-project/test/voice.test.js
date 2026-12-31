import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import twilio from 'twilio';
import { WebSocketServer } from 'ws';
import voice from '../api/voice.js';
import realtime from '../api/realtime.js';
import { configuration, ticket } from '../lib/voice.js';

const secret = randomBytes(32);
const caller = '+12025550123';
const settings = {
  AEGIS_CALLERS: '+12025550100, ' + caller,
  TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'),
  OPENAI_API_KEY: 'test-only', OPENAI_PROJECT_ID: 'proj_test',
  OPENAI_WEBHOOK_SECRET: 'whsec_' + secret.toString('base64')
};
const sid = 'CA' + 'a'.repeat(32);
const server = createServer((req, res) => {
  req.headers.host = 'voice.example.org';
  return (req.url.startsWith('/api/voice') ? voice : realtime)(req, res);
});

const control = new WebSocketServer({ server });
const greetings = [];
let greetingEvent;
let acceptStatus;
control.on('connection', (socket, req) => {
  socket.on('message', raw => {
    greetings.push({ url: req.url, event: JSON.parse(raw), endpoint: outbound.at(-1)?.url });
    socket.send(JSON.stringify(greetingEvent));
  });
});

const request = globalThis.fetch;
const outbound = [];
let base;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  // Route the SDK's sideband WebSocket to the loopback server. The HTTP
  // requests below are intercepted before they reach the network.
  settings.OPENAI_BASE_URL = base.replace('http:', 'ws:') + '/v1';
  // Keep the SDK's real request generation and signature checks, mock only its network.
  globalThis.fetch = async (url, init) => {
    outbound.push({ url: String(url), data: JSON.parse(init.body), method: init.method });
    return new Response(null, { status: acceptStatus });
  };
});
beforeEach(() => {
  Object.assign(process.env, settings);
  outbound.length = 0;
  greetings.length = 0;
  greetingEvent = { type: 'response.created' };
  acceptStatus = 200;
});
after(() => {
  globalThis.fetch = request;
  control.close();
  server.close();
});

function twilioCall(overrides = {}, signature, path = '/api/voice') {
  const fields = { CallSid: sid, From: caller, Direction: 'inbound', ...overrides };
  return request(base + path, {
    method: 'POST', body: new URLSearchParams(fields),
    headers: { 'x-twilio-signature': signature ?? twilio.getExpectedTwilioSignature(
      settings.TWILIO_AUTH_TOKEN, 'https://voice.example.org' + path, fields) }
  });
}

function incoming(headers, { tamper = false, age = 0, type = 'realtime.call.incoming' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    type, id: 'evt_test', created_at: now,
    data: { call_id: 'rtc_test', sip_headers: headers }
  }, null, 2);
  const timestamp = String(now - age);
  const mac = createHmac('sha256', secret).update('msg_test.' + timestamp + '.' + body).digest('base64');
  return request(base + '/api/realtime', {
    method: 'POST', body: tamper ? body + ' ' : body,
    headers: { 'content-type': 'application/json', 'webhook-id': 'msg_test',
      'webhook-timestamp': timestamp, 'webhook-signature': 'v1,' + mac }
  });
}

test('incomplete settings disable voice without disclosing values', async () => {
  delete process.env.OPENAI_WEBHOOK_SECRET;
  const response = await request(base + '/api/voice');
  assert.equal(response.status, 503);
  assert.equal(await response.text(), 'Voice setup incomplete');
  assert.equal((await twilioCall()).status, 503);
  assert.equal((await incoming([])).status, 503);
  assert.equal(configuration({ ...settings, AEGIS_CALLERS: '*' }), null);
});

test('unsigned and unauthorized calls never dial', async () => {
  assert.equal((await twilioCall({}, 'invalid')).status, 403);
  for (const fields of [{ From: '+12025550101' }, { Direction: 'outbound-api' }]) {
    const xml = await (await twilioCall(fields)).text();
    assert.match(xml, /<Reject/);
    assert.doesNotMatch(xml, /<Dial/);
  }
});

test('signed caller connects to Realtime through the SIP header', async () => {
  const check = await request(base + '/api/voice');
  assert.equal(await check.text(), 'Voice settings present');
  const response = await twilioCall();
  assert.equal(response.status, 200);
  const xml = await response.text();
  assert.doesNotMatch(xml, /<Say|<Play|<Pause/);
  assert.match(xml, /<Response><Dial [^>]*answerOnBridge="true"/);
  assert.match(xml, /timeLimit="300"/);
  assert.match(xml, /sip:proj_test@sip\.api\.openai\.com;transport=tls/);
  for (const value of [caller, settings.TWILIO_AUTH_TOKEN, settings.OPENAI_API_KEY]) {
    assert.equal(xml.includes(value), false);
  }
  const proof = xml.match(/X-Aegis=([^<]+)/)[1];
  assert.equal((await incoming([{ name: 'x-aEgIs', value: proof }])).status, 204);
  assert.equal(outbound.length, 1);
  const call = outbound[0];
  assert.equal(call.method, 'POST');
  assert.equal(call.url, settings.OPENAI_BASE_URL + '/realtime/calls/rtc_test/accept');
  assert.equal(call.data.type, 'realtime');
  assert.equal(call.data.tools,undefined);
  assert.equal(call.data.audio.output.voice, 'marin');
  assert.equal(greetings.length, 1);
  const { url, event, endpoint } = greetings[0];
  assert.equal(endpoint, call.url);
  assert.equal(url, '/v1/realtime?call_id=rtc_test');
  assert.equal(event.type, 'response.create');
  assert.deepEqual(event.response.output_modalities, ['audio']);
  assert.match(event.response.instructions, /Aegis, your AI assistant/);
});

test('a failed greeting leaves the accepted call available for speech', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  greetingEvent = { type: 'error', error: { message: 'simulated failure' } };
  const response = await incoming([{ name: 'X-Aegis', value: ticket(configuration(), sid) }]);
  assert.equal(response.status, 204);
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(greetings.length, 1);
  assert.equal(outbound.length, 1);
  assert.match(outbound[0].url, /rtc_test\/accept$/);
});

test('a redelivered event for an already accepted call does not greet twice', async t => {
  t.mock.method(console, 'error', () => {});
  acceptStatus = 409;
  const response = await incoming([{ name: 'X-Aegis', value: ticket(configuration(), sid) }]);
  assert.equal(response.status, 204);
  assert.equal(greetings.length, 0);
});

test('modified, stale and unrelated webhooks cannot trigger a call', async () => {
  assert.equal((await incoming([], { tamper: true })).status, 400);
  assert.equal((await incoming([], { age: 600 })).status, 400);
  assert.equal((await incoming([], { type: 'response.completed' })).status, 204);
  assert.equal(outbound.length, 0);
});

test('direct, expired, duplicate and forged SIP proofs are rejected', async () => {
  const config = configuration();
  const proof = { name: 'X-Aegis', value: ticket(config, sid) };
  const expired = ticket(config, sid, Math.floor(Date.now()/1000) - 90);
  const forged = ticket({ ...config, token: 'fake' }, sid);
  for (const headers of [[], [proof, proof], [{ ...proof, value: expired }], [{ ...proof, value: forged }]]) {
    assert.equal((await incoming(headers)).status, 204);
    assert.match(outbound.at(-1).url, /rtc_test\/reject$/);
    assert.equal(outbound.at(-1).data.status_code, 403);
  }
  assert.equal(outbound.length, 4);
  assert.equal(greetings.length, 0);
});

test('only opted-in incoming owner calls receive a signed save flag, excluding wake-ups and other callers', async t => {
  const { privateSettings, seal } = await import('../lib/private.js');
  const owner = settings.AEGIS_CALLERS.split(',')[0];
  const env = { VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'voice.example.org',
    TWILIO_ACCOUNT_SID: 'AC' + 'd'.repeat(32), TWILIO_NUMBER: '+12025550104',
    AEGIS_ACCESS_KEY: randomBytes(24).toString('hex') };
  Object.assign(process.env, env);
  const config = privateSettings();
  let enabled = false;
  const mock = t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname === '/v1/Services') return Response.json({ services: [
      { sid: 'IS' + 'a'.repeat(32), unique_name: 'default' }], meta: { key: 'services' } });
    assert(url.pathname.endsWith('_consent'));
    return Response.json({ data: seal(config, 'consent', { enabled }) });
  });
  const fields = { From: owner, To: config.from, AccountSid: config.sid };
  assert.doesNotMatch(await (await twilioCall(fields)).text(), /\.save\./);
  enabled = true;
  const xml = await (await twilioCall(fields)).text();
  assert.match(xml, /\.save\./);
  assert.match(xml, /timeLimit="275"/);
  assert.doesNotMatch(xml, /<Record/);
  assert.doesNotMatch(await (await twilioCall({ ...fields, From: caller })).text(), /\.save\./);
  assert.doesNotMatch(await (await twilioCall({ ...fields, Direction: 'outbound-api' })).text(), /\.save\.|<Dial/);
  assert.equal(mock.mock.callCount(), 4);
});

test('the signed Twilio PIN step gates the project ticket and allows private skip', async t => {
  const { privateSettings, seal } = await import('../lib/private.js');
  Object.assign(process.env, { VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'voice.example.org',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32), TWILIO_NUMBER: '+12025550104',
    AEGIS_ACCESS_KEY: randomBytes(24).toString('hex') });
  const config = privateSettings();
  const generation = 'a'.repeat(24);
  const pin = createHmac('sha256',config.signing).update('pin:124569').digest('hex');
  const consent = seal(config,'consent',{enabled:true, library:{enabled:true,generation,pin}});
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if (url.pathname === '/v1/Services') return Response.json({ services: [
      { sid: 'IS' + 'b'.repeat(32), unique_name: 'default' }], meta: { key: 'services' } });
    if (url.pathname.endsWith('_consent')) return Response.json({data:consent});
    if (opts.method === 'post') return Response.json({ revision:'1' });
    return Response.json({}, {status:404});
  });
  const fields = { From:config.owner,To:config.from,AccountSid:config.sid };
  const path = '/api/voice?project=1';
  const prompt = await (await twilioCall(fields)).text();
  assert.match(prompt, /Gather.*project=1/);
  assert.doesNotMatch(prompt, /<Dial/);
  assert.equal((await twilioCall({...fields,Digits:'124569'},'bad',path)).status,403);
  const skip = await (await twilioCall({...fields,Digits:''},undefined,path)).text();
  assert.match(skip, /<Dial/);
  assert.doesNotMatch(skip, /\.save\.|\.owner\./);
  const approved = await (await twilioCall({...fields,Digits:'124569'},undefined,path)).text();
  assert.match(approved, /\.owner\.save\.pa{24}\./);
  assert.doesNotMatch(approved,/124569/);
});

test('only a signed owner call can access Realtime reminder and Gmail tools with history off',async t=>{
  const { privateSettings,seal } = await import('../lib/private.js');
  Object.assign(process.env,{VERCEL_ENV:'production',VERCEL_PROJECT_PRODUCTION_URL:'voice.example.org',
    TWILIO_ACCOUNT_SID:'AC'+'f'.repeat(32),TWILIO_NUMBER:'+12025550104',AEGIS_ACCESS_KEY:randomBytes(24).toString('hex')});
  const cfg=privateSettings();
  const original=globalThis.fetch;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if (url.pathname === '/v1/Services') return Response.json({services:[
      {sid:'IS'+'b'.repeat(32),unique_name:'default'}],meta:{key:'services'}});
    if (url.pathname?.endsWith('_consent')) return Response.json({data:seal(cfg,'consent',{enabled:false})});
    if (/_reminders$|_future_calls$|_texts$|_office_settings$|_mail_gmail$/.test(url.pathname)) return Response.json({}, {status:404});
    return original(url,init);
  });
  const owner={From:cfg.owner,To:cfg.from,AccountSid:cfg.sid};
  const proof=(await (await twilioCall(owner)).text()).match(/X-Aegis=([^<]+)/)[1];
  assert.match(proof,/\.owner\./);
  assert.doesNotMatch(proof,/\.save\./);
  const guest=await (await twilioCall({...owner,From:caller})).text();
  assert.doesNotMatch(guest,/\.owner\./);
  await incoming([{name:'X-Aegis',value:proof.replace('.owner.','.')}]);
  assert.match(outbound.at(-1).url,/reject$/);
  const ctx=Symbol.for('@vercel/request-context');
  const pending=[],old=globalThis[ctx];
  globalThis[ctx]={get:()=>({waitUntil:promise=>pending.push(promise)})};
  t.after(()=>{if(old)globalThis[ctx]=old;else delete globalThis[ctx];});
  assert.equal((await incoming([{name:'X-Aegis',value:proof}])).status,204);
  const options=outbound.at(-1).data;
  assert.deepEqual(options.tools.map(tool=>tool.name),['reminder_call','watch_gmail']);
  assert.deepEqual(options.tools[1].parameters.required,['sender','caseId','topic']);
  assert.match(options.instructions,/watch_gmail/);
  assert.equal(options.audio.input,undefined);
  assert.equal(pending.length,1);
  const [socket]=control.clients;
  try {
    const results = new Promise((resolve,reject)=>{
      const events = [];
      const timer=setTimeout(()=>reject(new Error('no result from live control socket')),2000);
      socket.on('message',raw=>{
        events.push(JSON.parse(raw));
        if (events.length === 3) {clearTimeout(timer);resolve(events);}
      });
    });
    socket.send(JSON.stringify({type:'response.done',response:{status:'completed',output:[
      {type:'function_call',name:'reminder_call',status:'completed',call_id:'call1',arguments:JSON.stringify({operation:'list',note:''})},
      {type:'function_call',name:'watch_gmail',status:'completed',call_id:'call2',
        arguments:JSON.stringify({sender:'apple.com',caseId:'123456789',topic:''})}
    ]}}));
    const [event,alert,speech]=await results;
    assert.equal(alert.item.call_id,'call2');
    assert.match(alert.item.output,/Enable texts/);
    assert.equal(speech.response.tool_choice,'none');
    assert.match(speech.response.instructions,/digit by digit/);
    assert.equal(event.item.call_id,'call1');
    assert.match(event.item.output,/No pending reminder calls/);
  } finally {
    socket.close();
    await Promise.all(pending);
  }
});
