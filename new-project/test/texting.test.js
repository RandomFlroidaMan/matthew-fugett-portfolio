import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import twilio from 'twilio';
import sms from '../api/sms.js';
import { replyToText, texting } from '../lib/texting.js';
import { projects } from '../lib/projects.js';
import { privateSettings, storage } from '../lib/private.js';

const env = {
  VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'voice.example.org',
  AEGIS_ACCESS_KEY: randomBytes(24).toString('hex'), TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
  TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'), TWILIO_NUMBER: '+12025550101',
  AEGIS_CALLERS: '+12025550102,+12025550103'
};
const cfg = privateSettings(env);
const mg = 'MG' + 'b'.repeat(32);
const pn = 'PN' + 'c'.repeat(32);
const serviceSid = 'IS' + 'd'.repeat(32);
const incoming = { AccountSid: cfg.sid, From: cfg.owner, To: cfg.from, NumMedia: '0',
  MessagingServiceSid: mg, MessageSid: 'SM' + 'e'.repeat(32), Body: 'PING' };

function providers(t) {
  const line = { sid: pn, phone_number: cfg.from, capabilities: { SMS: true }, sms_method: 'POST', sms_url: '' };
  const campaign = { campaign_status: 'VERIFIED', mock: false };
  const messages = [], updates = [], docs = new Map();
  const service = { sid: mg, use_inbound_webhook_on_number: true };
  const page = values => Response.json({ meta: { key: 'items' }, items: values });
  const missing = () => Response.json({ code: 20404 }, { status: 404 });
  const mock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const path = url.pathname;
    if (path === '/v1/Services' && url.hostname === 'sync.twilio.com') {
      return page([{ unique_name: 'default', sid: serviceSid }]);
    }
    if (path.startsWith('/v1/Services/' + serviceSid + '/Documents')) {
      const key = opts.body?.get('UniqueName') || path.split('/').at(-1);
      const doc = docs.get(key);
      if (opts.method === 'get') return doc ? Response.json(doc) : missing();
      if (doc && opts.body.has('UniqueName')) return Response.json({}, { status: 409 });
      const saved = { data: JSON.parse(opts.body.get('Data')), revision: String(Number(doc?.revision || 0) + 1) };
      docs.set(key, saved);
      return Response.json(saved);
    }
    if (path.endsWith('/IncomingPhoneNumbers.json')) {
      assert.equal(url.searchParams.get('PhoneNumber'), cfg.from);
      return page([line]);
    }
    if (path === '/v1/Services') {
      assert.equal(url.hostname, 'messaging.twilio.com');
      return page([service]);
    }
    if (path === '/v1/Services/' + mg + '/PhoneNumbers/' + pn) return Response.json(line);
    if (path === '/v1/Services/' + mg + '/Compliance/Usa2p') return page([campaign]);
    if (path.endsWith('/' + pn + '.json')) {
      updates.push(Object.fromEntries(opts.body));
      line.sms_url = opts.body.get('SmsUrl');
      return Response.json(line);
    }
    if (path.endsWith('/Messages.json')) {
      messages.push(Object.fromEntries(opts.body));
      return Response.json({ sid: 'SM' + '1'.repeat(32) }, { status: 201 });
    }
    assert.fail('Unexpected network request');
  });
  return { line, campaign, service, messages, updates, mock };
}

test('check is read-only, connection is limited to SMS and confirmation requires consent', async t => {
  const { messages, updates, line, campaign } = providers(t);
  const store = await storage(cfg);
  const check = action => texting({ action, confirm: '0101' }, cfg, store);
  campaign.campaign_status = 'IN_PROGRESS';
  assert(!((await check('sms-connect')).connect));
  campaign.campaign_status = 'VERIFIED';
  line.sms_url = 'https://other.example.org/sms';
  await check('sms-connect');
  assert.deepEqual(updates, []);
  line.sms_url = '';
  assert((await check('sms-check')).connect);
  assert.deepEqual(updates, []);
  await check('sms-connect');
  assert.deepEqual(updates, [{ SmsUrl: cfg.origin + '/api/sms', SmsMethod: 'POST' }]);
  assert.equal((await check('sms-enable')).enabled, false);
  assert.equal(messages.length, 0);
  const consent = { action: 'sms-enable', confirm: '0102', verbalYes: true };
  await texting(consent, cfg, store);
  await texting(consent, cfg, store);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].To, cfg.owner);
  assert.equal(messages[0].From, cfg.from);
  assert.equal(messages[0].MessagingServiceSid, mg);
  assert.match(messages[0].Body, /HELP.*STOP/);
});

test('signed owner PING works once, other senders and duplicate deliveries receive no text', async t => {
  Object.assign(process.env, env);
  const local = globalThis.fetch;
  const { mock } = providers(t);
  const server = createServer(sms);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const request = (overrides = {}, signature) => {
    const fields = { ...incoming, ...overrides };
    return local('http://127.0.0.1:' + server.address().port + '/api/sms', {
      method: 'POST', body: new URLSearchParams(fields),
      headers: { 'x-twilio-signature': signature ?? twilio.getExpectedTwilioSignature(cfg.token, cfg.origin + '/api/sms', fields) }
    });
  };
  assert.equal((await request({}, 'bad')).status, 403);
  for (const fields of [{ From: '+12025550103' }, { NumMedia: '1' }, { ConversationSid: 'group' }]) {
    assert.doesNotMatch(await (await request(fields)).text(), /<Message/);
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.doesNotMatch(await (await request()).text(), /<Message/);
  const store = await storage(cfg);
  await store.put('texts', { enabled: true, service: mg, owner: cfg.owner, at: 42 });
  assert.match(await (await request()).text(), /Two-way texting works/);
  assert.doesNotMatch(await (await request()).text(), /<Message/);
  const fields = { ...incoming, Body: 'Which day?', MessageSid: 'SM' + '2'.repeat(32) };
  const result = await replyToText(fields, cfg, store, async () => 'Thursday');
  assert.match(result, /^Thursday/);
  assert.doesNotMatch(await (await request({ Body: 'STOP' })).text(), /<Message/);
  assert.equal((await store.get('texts')).data.enabled, false);
  assert.equal(await replyToText({ ...fields, MessageSid: 'SM' + '3'.repeat(32) }, cfg, store, assert.fail), undefined);
});

test('deferred replies use the approved line once, persist encrypted context, and respect mid-reply opt-out', async t => {
  const { messages, mock } = providers(t);
  const store = await storage(cfg);
  await store.put('texts', { enabled: true, service: mg, owner: cfg.owner, at: 42 });
  const tasks = [];
  const defer = promise => tasks.push(promise);
  const fields = { ...incoming, Body: 'What is my project?' };
  const respond = async () => 'Private answer';
  assert.equal(await replyToText(fields, cfg, store, respond, defer), undefined);
  await tasks[0];
  assert.equal(messages.length, 1);
  assert.equal(messages[0].To, cfg.owner);
  assert.equal(messages[0].MessagingServiceSid, mg);
  assert.match(messages[0].Body, /Private answer/);
  await replyToText(fields, cfg, store, assert.fail, defer);
  assert.equal(tasks.length, 1);
  const doc = mock.mock.calls.find(({ arguments: [, opts] }) => opts.body?.get('UniqueName') === store.name('text_context'));
  assert.equal(doc.arguments[1].body.get('Ttl'), '86400');
  assert(!doc.arguments[1].body.get('Data').includes('Private'));
  await replyToText({ ...fields, MessageSid: 'SM' + '3'.repeat(32) }, cfg, store, async (_, history) => {
    assert.equal(history.at(-1).content, 'Private answer');
    await replyToText({ ...incoming, Body: 'STOP' }, cfg, store, assert.fail);
    return 'No longer allowed';
  }, defer);
  await tasks[1];
  assert.equal(messages.length, 1);
  assert.equal((await store.get('texts')).data.enabled, false);
});

test('only the enrolled owner can cancel mornings by SMS and gets one verified receipt', async t => {
  const { messages } = providers(t);
  const store = await storage(cfg);
  await store.put('texts', { enabled: true, service: mg, owner: cfg.owner, at: 42 });
  const start = Date.now() + 3600000;
  await store.put('morning', { id: 'active', status: 'scheduled', start, starts: [start], count: 6, spacing: 5, attempt: 0 });
  const fields = { ...incoming, Body: 'STOP MORNINGS' };
  const send = async input => {
    const pending = [];
    await replyToText(input, cfg, store, assert.fail, promise => pending.push(promise));
    await Promise.all(pending);
  };
  await send({ ...fields, From: '+12025550103' });
  await send({ ...fields, MessagingServiceSid: 'MG' + '0'.repeat(32) });
  assert.equal((await store.get('morning')).data.status, 'scheduled');
  assert.equal(messages.length, 0);
  await send(fields);
  await send(fields);
  assert.equal((await store.get('morning')).data.status, 'off');
  assert.equal((await store.get('texts')).data.enabled, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].To, cfg.owner);
  assert.match(messages[0].Body, /^Stopped all morning calls.*Tampa time/);
  assert.doesNotMatch(messages[0].Body, /AEGIS:|unsubscribe/i);
  assert.doesNotMatch(messages[0].Body, /CONFIRM/);
});

test('enrolled SMS project notes are scoped and deduplicated', async t => {
  providers(t);
  const store = await storage(cfg);
  await store.put('texts', { enabled: true, service: mg, owner: cfg.owner, at: 42 });
  await projects({ action: 'memory-settings', enabled: true, active: 'general', pin: '123456', photos: false }, cfg, store);
  const fields = { ...incoming, Body: '#remember #outfit My boots are brown.' };
  assert.match(await replyToText(fields, cfg, store, assert.fail), /Saved a note in #outfit/);
  assert.equal(await replyToText(fields, cfg, store, assert.fail), undefined);
  assert.equal((await projects({ action: 'memory-read', tag: 'outfit' }, cfg, store)).notes, 'My boots are brown.');
  assert.equal((await projects({ action: 'memory-read', tag: 'general' }, cfg, store)).notes, '');
});

test('overlapping texts wait for the earlier response before reading the conversation',async t=>{
  const { messages } = providers(t);
  const store = await storage(cfg);
  await store.put('texts',{enabled:true,service:mg,owner:cfg.owner,at:42});
  const tasks = [];
  const defer = p => tasks.push(p);
  let release, ready, later;
  const firstStarted = new Promise(resolve=>{ ready=resolve; });
  const firstPending = new Promise(resolve=>{ release=resolve; });
  await replyToText({...incoming,Body:'List two colors'},cfg,store,async ()=>{
    ready();
    await firstPending;
    return 'Red and blue';
  },defer);
  await firstStarted;
  await replyToText({...incoming,Body:'What was the second?', MessageSid:'SM'+'2'.repeat(32)},cfg,store,async (_,turns)=>{
    later=turns;
    return 'Blue';
  },defer);
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(later,undefined);
  release();
  await Promise.all(tasks);
  assert.equal(later.at(-1).content,'Red and blue');
  assert.equal(messages.length,2);
  assert.match(messages[1].Body,/Blue/);
  assert.deepEqual((await store.get('sms_order')).data.items,[]);
});

test('enrolled SMS memory settings, tags and follow-ups work through Twilio Sync',async t=>{
  providers(t);
  const store=await storage(cfg);
  await store.put('texts',{enabled:true,service:mg,owner:cfg.owner,at:123});
  let seq=0;
  const send=Body=>replyToText({...incoming,Body,MessageSid:'SM'+String(++seq).padStart(32,'0')},cfg,store,assert.fail);
  assert.match(await send('#memory'),/memory is off/);
  await projects({action:'memory-settings',enabled:false,textOnly:true,active:'general',photos:false,longer:true},cfg,store);
  assert.match(await send('#outfit'),/Now texting in #outfit/);
  assert.match(await send('Remember that my jacket is blue.'),/Saved a note in #outfit/);
  assert.match(await send('#memory'),/#outfit.*Saved notes.*30 days/);
  assert.match(await send('ALARM'),/Morning calls are off/);
  assert.match(await send('FORGET'),/Cleared recent texts for #outfit/);
});

test('office commands reach the enrolled owner even with project memory on', async t => {
  providers(t);
  const store = await storage(cfg);
  await store.put('texts', { enabled: true, service: mg, owner: cfg.owner, at: 42 });
  await projects({ action: 'memory-settings', enabled: false, textOnly: true, active: 'outfit', photos: false }, cfg, store);
  const fields = { ...incoming, Body: '#calendar settings duration 45' };
  assert.equal(await replyToText({ ...fields, From: '+12025550103' }, cfg, store, assert.fail), undefined);
  assert.equal((await store.get('office_settings')).data, null);
  assert.match(await replyToText(fields, cfg, store, assert.fail), /45 minutes/);
  assert.equal((await store.get('office_settings')).data.minutes, 45);
  assert.equal((await store.get('text_context')).data, null);
});
