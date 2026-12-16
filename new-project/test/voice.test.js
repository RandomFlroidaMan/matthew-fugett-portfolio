import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import twilio from 'twilio';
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
  return (req.url === '/api/voice' ? voice : realtime)(req, res);
});

const request = globalThis.fetch;
const outbound = [];
let base;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  // Keep the SDK's real request generation and signature checks, mock only its network.
  globalThis.fetch = async (url, init) => {
    outbound.push({ url: String(url), data: JSON.parse(init.body), method: init.method });
    return new Response(null, { status: 200 });
  };
});
beforeEach(() => {
  Object.assign(process.env, settings);
  outbound.length = 0;
});
after(() => {
  globalThis.fetch = request;
  server.close();
});

function twilioCall(overrides = {}, signature) {
  const fields = { CallSid: sid, From: caller, Direction: 'inbound', ...overrides };
  return request(base + '/api/voice', {
    method: 'POST', body: new URLSearchParams(fields),
    headers: { 'x-twilio-signature': signature ?? twilio.getExpectedTwilioSignature(
      settings.TWILIO_AUTH_TOKEN, 'https://voice.example.org/api/voice', fields) }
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
  assert.equal(call.url, 'https://api.openai.com/v1/realtime/calls/rtc_test/accept');
  assert.equal(call.data.type, 'realtime');
  assert.equal(call.data.audio.output.voice, 'marin');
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
});
