import { assistant } from '../lib/assistant.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { QueueClient } from '@vercel/queue';
import desk, { manage } from '../api/desk.js';
import awake, { answer } from '../api/awake.js';
import { capture, readCall } from '../lib/history.js';
import { checkSettings, privateSettings, storage, unseal } from '../lib/private.js';
import { arm, deliver, heardAwake, mornings } from '../lib/wake.js';
import { authorizedInvite, ticket } from '../lib/voice.js';

const now = Date.parse('2026-12-16T04:45Z');
const env = {
  VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'voice.example.org',
  AEGIS_ACCESS_KEY: randomBytes(24).toString('hex'), TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
  TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'), TWILIO_NUMBER: '+12025550101',
  AEGIS_CALLERS: '+12025550102,+12025550103'
};
const config = privateSettings(env);
const starts = mornings('05:00', true, now);

function fixture() {
  const calls = [], jobs = [], docs = new Map();
  const store = {
    client: { calls: { async create(body) {
      calls.push(body);
      return { sid: 'CA' + String(calls.length).padStart(32, '0') };
    } } },
    async get(key) { return structuredClone(docs.get(key) || { data: null }); },
    async put(key, data, revision) {
      if (revision !== docs.get(key)?.revision) throw Object.assign(new Error(), { status: 412 });
      docs.set(key, { data: structuredClone(data), revision: (revision || 0) + 1 });
    }
  };
  const queue = {
    async send(topic, payload, options) {
      assert.equal(topic, 'aegis-wake');
      jobs.push({ payload, ...options });
      return { messageId: String(jobs.length) };
    }
  };
  const run = i => deliver(config, store, jobs[i].payload, now + jobs[i].delaySeconds * 1000);
  const respond = async (fields, round = '1') => {
    const curr = (await store.get('morning')).data;
    const url = new URL(config.origin + '/api/awake?alarm=morning&id=' + curr.id +
      '&attempt=' + curr.attempt + '&round=' + round);
    return answer(config, store, url, {
      From: config.from, To: config.owner, AccountSid: config.sid, CallSid: curr.sid, ...fields
    });
  };
  return { store, queue, calls, jobs, run, respond };
}

test('Tampa schedule has four mornings ending Saturday, with summer and DST rules', () => {
  assert.deepEqual(starts, [16,17,18,19].map(d => Date.parse('2026-12-' + d + 'T10:00Z')));
  assert.deepEqual(mornings('05:00', false, Date.parse('2026-06-04T04:01Z')), [Date.parse('2026-06-04T09:00Z')]);
  assert.throws(() => mornings('02:30', false, Date.parse('2026-03-08T05:01Z')));
  assert.throws(() => mornings('25:30', true, now));
});

test('24 scheduled attempts, only one paid call on concurrent delivery, voice skips rest of day', async () => {
  const { queue, store, jobs, run, calls, respond } = fixture();
  await manage({ action: 'morning', time: '05:00', series: true, starts, confirm: '0102' }, config, store, queue, now);
  assert.equal(jobs.length, 24);
  assert.equal(jobs[5].delaySeconds - jobs[0].delaySeconds, 1500);
  assert(!JSON.stringify(jobs).includes(config.owner));
  await Promise.all([run(0), run(0)]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, config.owner);
  assert.match(calls[0].twiml, /dtmf speech/);
  assert.match(await respond({ SpeechResult: 'Hi' }), /press one/);
  assert.equal(await respond({ Digits: '1', To: '+12025550999' }), null);
  assert.match(await respond({ SpeechResult: "I'm up!", Confidence: '0.98' }), /stopped/);
  for (let i = 1; i < 7; i++) await run(i);
  assert.equal(calls.length, 2);
  const before = await store.get('morning');
  const retry = await respond({ Digits: '2' });
  assert.match(retry, /press one/);
  assert.doesNotMatch(retry, /pillow|press two|snooze/i);
  assert.deepEqual(await store.get('morning'), before);
  await run(7);
  assert.match(await respond({ Digits: '1' }, '2'), /stopped/);
  await run(8);
  assert.equal(calls.length, 3);
  await manage({ action: 'stop', kind: 'morning' }, config, store, queue);
  await run(12);
  assert.equal(calls.length, 3);
});

test('silence and voicemail never acknowledge, retries end after six, tests are independent', async () => {
  for (const text of ['', 'hello', "I'm not awake", 'leave a message', 'not up']) {
    assert.equal(heardAwake({ SpeechResult: text }), false);
  }
  assert.equal(heardAwake({ SpeechResult: 'I am awake.', Confidence: '0.1' }), false);
  assert.equal(heardAwake({ SpeechResult: 'Yes, I’m awake.' }), true);
  const { queue, store, jobs, run, calls, respond } = fixture();
  await arm(queue, config, store, 'morning', starts.slice(0, 1), now);
  await manage({ action: 'test', confirm: '0102' }, config, store, queue, now);
  assert.equal(jobs.length, 7);
  await run(6);
  await run(0);
  assert.match(await respond({}), /press one/);
  assert.match(await respond({}, '2'), /didn’t catch/);
  for (let i = 1; i < 6; i++) await run(i);
  assert.equal(calls.length, 7);
  assert.match(await respond({ Digits: '2' }, '2'), /didn’t catch/);
});

test('queue failure, replaced schedule, tampered queue job, wrong suffix and late delivery cannot dial', async () => {
  const { queue, store, jobs, run, calls } = fixture();
  await assert.rejects(manage({ action: 'test', confirm: '0000' }, config, store, queue));
  await assert.rejects(arm({ async send() { throw new Error(); } }, config, store, 'test', [now], now));
  assert.equal((await store.get('test')).data, null);
  await arm(queue, config, store, 'morning', starts, now);
  await arm(queue, config, store, 'morning', starts, now);
  await run(0);
  await deliver(config, store, { ...jobs[24].payload, attempt: 4 }, starts[0]);
  await deliver(config, store, jobs[24].payload, starts[0] + 70000);
  assert.equal(calls.length, 0);
});

test('immediate test bypasses the queue, checks consent, dials only once and leaves mornings alone', async () => {
  const { queue, store, calls, jobs } = fixture();
  await arm(queue, config, store, 'morning', starts, now);
  const before = await store.get('morning');
  const request = (confirm = '0102') => manage({ action: 'now', confirm, to: '+12025550999' },
    config, store, undefined, now);
  await assert.rejects(request('0000'), /destination/);
  assert.equal(calls.length, 0);
  const results = await Promise.allSettled([request(), request()]);
  assert.equal(results.filter(r => r.value?.status === 'requested').length, 1);
  assert.match(results.find(r => r.reason).reason.message, /two minutes/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, config.owner);
  assert.equal(calls[0].from, config.from);
  assert.match(calls[0].twiml, /press one/);
  assert.equal(jobs.length, 24);
  const test = (await store.get('test')).data;
  const url = new URL(config.origin + '/api/awake?alarm=test&id=' + test.id + '&attempt=1&round=1');
  const fields = { AccountSid: config.sid, From: config.from, To: config.owner, CallSid: test.sid };
  assert.match(await answer(config, store, url, fields), /press one/);
  assert.match(await answer(config, store, url, { ...fields, Digits: '1' }), /test worked/);
  assert.equal((await store.get('test')).data.status, 'awake');
  assert.deepEqual(await store.get('morning'), before);
  await manage({ action: 'test', confirm: '0102' }, config, store, queue, now);
  await assert.rejects(request(), /scheduled/);
});

test('Twilio failures expose only a numeric error and never auto-redial', async () => {
  const { store } = fixture();
  let count = 0;
  store.client.calls.create = async () => {
    count++;
    throw Object.assign(new Error(config.owner), { code: 21215 });
  };
  const request = () => manage({ action: 'now', confirm: '0102' }, config, store, null, now);
  const result = await request();
  assert.equal(result.status, 'failed');
  assert.equal(result.failureCode, 21215);
  assert(!JSON.stringify(result).includes(config.owner));
  await assert.rejects(request(), /two minutes/);
  assert.equal(count, 1);
});

test('real queue client publishes delayed JSON and reports denied requests without replacing a working alarm', async t => {
  const { store, calls } = fixture();
  const queue = new QueueClient({ region: 'iad1', deploymentId: 'dpl_example', token: 'fake' });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    sent.push({ url, headers: opts.headers, job: JSON.parse(Buffer.from(opts.body).toString()) });
    if (sent.length === 3) return Response.json({ message: config.key }, { status: 403 });
    return Response.json({ messageId: 'id-' + sent.length });
  });
  await arm(queue, config, store, 'test', [now + 60000], now);
  assert.equal(sent[0].headers.get('Vqs-Delay-Seconds'), '60');
  assert.equal(sent[0].headers.get('Vqs-Deployment-Id'), 'dpl_example');
  assert.match(sent[0].url, /aegis-wake$/);
  await deliver(config, store, sent[0].job, now + 60000);
  assert.equal(calls.length, 1);
  const original = await arm(fixture().queue, config, store, 'morning', starts, now);
  await assert.rejects(arm(queue, config, store, 'morning', starts, now),
    e => e.message.includes('denied queue access') && !e.message.includes(config.key));
  assert.deepEqual((await store.get('morning')).data, original);
  await deliver(config, store, sent[1].job, starts[0]);
  assert.equal(calls.length, 1);
});

test('no unauthenticated control or unsigned acknowledgement, preview cannot dial', async t => {
  assert.equal(privateSettings({ ...env, VERCEL_ENV: 'preview' }), null);
  assert.equal(privateSettings({ ...env, AEGIS_ACCESS_KEY: 'bad' }), null);
  Object.assign(process.env, env);
  const server = createServer((req, res) => (req.url === '/api/desk' ? desk : awake)(req, res));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/api/desk', { method: 'POST' })).status, 401);
  assert.equal((await fetch(base + '/api/awake', { method: 'POST', body: new URLSearchParams('Digits=1') })).status, 403);
  const response = await fetch(base + '/api/desk', { method: 'POST',
    headers: { authorization: 'Bearer ' + config.key },
    body: JSON.stringify({ action: 'preview', time: '05:00', series: false }) });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).starts.length, 1);
});

test('signed saving flag, encrypted incremental transcription, out-of-order completion', async () => {
  const proof = ticket(config, 'CA' + '0'.repeat(32), undefined, true);
  assert(authorizedInvite(config, [{ name: 'x-aegis', value: proof }]));
  assert(!authorizedInvite(config, [{ name: 'x-aegis', value: proof.replace('.save', '') }]));
  const socket = new EventEmitter();
  const control = Object.assign(new EventEmitter(), { socket });
  const rows = [];
  let id;
  const maps = name => ({ syncMapItems: name === 'history' ?
    { create: async item => { id = item.key; } } :
    { create: async item => rows.push(item), list: async () => rows.sort((a,b) => a.key.localeCompare(b.key)) } });
  maps.create = async opts => ({ sid: opts.uniqueName });
  const store = { name: s => s, service: { syncMaps: maps } };
  const done = capture(control, config, store);
  for (const id of ['a','b']) control.emit('conversation.item.added', { item: { id } });
  control.emit('response.output_audio_transcript.done', { item_id: 'b', transcript: 'Private answer' });
  control.emit('conversation.item.input_audio_transcription.completed', { item_id: 'a', transcript: 'Private question' });
  socket.emit('close');
  await done;
  assert(!JSON.stringify(rows).includes('Private'));
  assert.throws(() => unseal(config, 'different', rows[0].data));
  assert.deepEqual(await readCall(store, config, id), [
    { role: 'You', text: 'Private question' }, { role: 'AEGIS', text: 'Private answer' }
  ]);
});

test('diagnostics name missing or malformed settings without exposing any values', () => {
  for (const name of ['TWILIO_ACCOUNT_SID', 'TWILIO_NUMBER', 'AEGIS_CALLERS', 'TWILIO_AUTH_TOKEN', 'AEGIS_ACCESS_KEY', 'VERCEL_PROJECT_PRODUCTION_URL']) {
    const { config, error } = checkSettings({ ...env, [name]: undefined });
    assert.equal(config, null);
    assert(error.includes(name));
    for (const value of Object.values(env)) assert(!error.includes(value));
  }
  const broken = checkSettings({ ...env, TWILIO_ACCOUNT_SID: 'bad-sid', AEGIS_ACCESS_KEY: 'short-key' });
  assert.match(broken.error, /TWILIO_ACCOUNT_SID/);
  assert.match(broken.error, /AEGIS_ACCESS_KEY/);
  assert.doesNotMatch(broken.error, /bad-sid|short-key/);
  assert.equal(privateSettings({ ...env, TWILIO_NUMBER: '(202) 555-0101' }).namespace, config.namespace);
  assert.equal(privateSettings({ ...env, TWILIO_NUMBER: '1 202-555-0101' }).from, config.from);
  assert.equal(privateSettings({ ...env, TWILIO_NUMBER: '2025550102' }), null);
});

test('fresh Sync account, authenticated unlock, service reuse, call request and acknowledgement', async t => {
  const original = globalThis.fetch;
  const services = [], docs = new Map(), calls = [];
  const serviceSid = 'IS' + 'a'.repeat(32);
  const callSid = 'CA' + 'b'.repeat(32);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Basic ' + Buffer.from(config.sid + ':' + config.token).toString('base64'));
    if (url.pathname === '/v1/Services') {
      if (opts.method === 'get') return Response.json({ services, meta: { key: 'services' } });
      assert.equal(opts.body.get('AclEnabled'), 'true');
      const service = { sid: serviceSid, friendly_name: opts.body.get('FriendlyName'), acl_enabled: true };
      services.push(service);
      return Response.json(service, { status: 201 });
    }
    if (url.pathname.endsWith('/Calls.json')) {
      calls.push(opts.body);
      return Response.json({ sid: callSid }, { status: 201 });
    }
    assert(url.pathname.startsWith('/v1/Services/' + serviceSid + '/Documents'));
    const name = opts.body?.get('UniqueName') || url.pathname.split('/').at(-1);
    const doc = docs.get(name);
    if (opts.method === 'get') {
      return doc ? Response.json(doc) : Response.json({ code: 20404 }, { status: 404 });
    }
    if (doc) assert.equal(opts.headers['If-Match'], doc.revision);
    const next = { revision: String(Number(doc?.revision || 0) + 1), data: JSON.parse(opts.body.get('Data')) };
    docs.set(name, next);
    return Response.json(next);
  });
  Object.assign(process.env, env);
  const server = createServer(desk);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const status = (key, body = { action: 'status' }) => original('http://127.0.0.1:' + server.address().port + '/api/desk', {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal((await status('wrong')).status, 401);
  assert.equal(services.length, 0);
  const result = await (await status(config.key)).json();
  assert.deepEqual(result, { test: null, morning: null, suffix: '0102', saving: false });
  const store = await storage(config);
  const call = { action: 'now', confirm: '0102' };
  assert.equal((await status('wrong', call)).status, 401);
  assert.equal((await (await status(config.key, call)).json()).status, 'requested');
  const alarm = (await store.get('test')).data;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].get('To'), config.owner);
  assert.match(calls[0].get('Twiml'), /Gather/);
  const url = new URL(config.origin + '/api/awake?alarm=test&id=' + alarm.id + '&attempt=1');
  await answer(config, store, url, { AccountSid: config.sid, From: config.from,
    To: config.owner, CallSid: callSid, Digits: '1' });
  assert.equal((await (await status(config.key)).json()).test.status, 'awake');
  assert.equal(services.length, 1);
});

test('an existing default Sync service keeps its documents and never creates a new service', async t => {
  const sid = 'IS' + 'd'.repeat(32);
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.method, 'get');
    if (url.pathname === '/v1/Services') return Response.json({ services: [{ sid, unique_name: 'default' }] });
    assert(url.pathname.includes('/' + sid + '/Documents/'));
    return Response.json({ code: 20404 }, { status: 404 });
  });
  assert.equal((await (await storage(config, true)).get('morning')).data, null);
});

test('a distant morning is staged with a signed job and becomes six bounded, deduplicated attempts', async () => {
  const { queue, store, jobs, calls } = fixture();
  const start = now + 13 * 86400000;
  await arm(queue, config, store, 'morning', [start], now);
  assert.equal(jobs.length, 1);
  const stage = jobs[0];
  assert.equal(stage.payload.attempt, 0);
  const when = now + stage.delaySeconds * 1000;
  await deliver(config, store, { ...stage.payload, proof: 'tampered' }, when, queue);
  assert.equal(jobs.length, 1);
  await deliver(config, store, stage.payload, when, queue);
  assert.equal(calls.length, 0);
  assert.equal(jobs.length, 7);
  for (const [i, job] of jobs.slice(1).entries()) {
    assert.equal(job.payload.attempt, i+1);
    assert.equal(when + job.delaySeconds * 1000, start + i * 300000);
    assert.ok(job.retentionSeconds <= 604800 && job.delaySeconds < job.retentionSeconds);
  }
  await deliver(config, store, stage.payload, when, queue);
  assert.deepEqual(jobs.slice(1, 7).map(j => j.idempotencyKey), jobs.slice(7).map(j => j.idempotencyKey));
  await deliver(config, store, jobs[1].payload, start);
  await deliver(config, store, jobs[7].payload, start);
  assert.equal(calls.length, 1);
});

test('a canceled distant schedule cannot enqueue paid attempts', async () => {
  const { queue, store, jobs, calls } = fixture();
  await arm(queue, config, store, 'morning', [now + 10 * 86400000], now);
  await manage({ action: 'stop', kind: 'morning' }, config, store, queue);
  await deliver(config, store, jobs[0].payload, now + jobs[0].delaySeconds * 1000, queue);
  assert.equal(jobs.length, 1);
  assert.equal(calls.length, 0);
});

test('cancel calls today invalidates remaining retries while tomorrow still dials exactly once',async()=>{
  const {queue,store,jobs,run,calls,respond}=fixture();
  await arm(queue,config,store,'morning',starts.slice(0,2),now);
  await run(0);
  const ask=text=>assistant(text,config,store,42,async()=>true,assert.fail,queue,()=>starts[0]+60000);
  assert.match(await ask('Cancel calls today'),/Stopped today.*Dec 17/);
  assert.equal(await respond({Digits:'1'}),null);
  assert.match(await ask('Cancel calls today'),/No more/);
  assert.deepEqual((await store.get('morning')).data.starts,[starts[1]]);
  assert.equal(jobs.length,12);
  for(let i=1;i<6;i++) await run(i);
  assert.equal(calls.length,1);
  await run(6);
  assert.equal(calls.length,2);
  assert.match(await respond({Digits:'1'}),/stopped/);
  await run(7);
  assert.equal(calls.length,2);
});
