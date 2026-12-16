import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { once } from 'node:events';
import { createServer } from 'node:http';
import OpenAI from 'openai';
import { assistant, generate } from '../lib/assistant.js';
import { followUp, readCall } from '../lib/history.js';
import { seal } from '../lib/private.js';
import { callNow } from '../lib/wake.js';
import { synthesize, wav } from '../lib/wake-audio.js';
import audio from '../api/wake-audio.js';

const config = { signing: randomBytes(32), encryption: randomBytes(32), owner: '+12025550100', from: '+12025550101' };
function setup() {
  const docs = new Map();
  const jobs = [];
  const store = {
    async get(key) { return structuredClone(docs.get(key) ?? { data: null }); },
    async put(key, data, revision, ttl) {
      const old = docs.get(key);
      if (old?.revision !== revision) throw Object.assign(new Error('stale'), { status: 412 });
      if (key === 'text_context') assert.equal(ttl, 86400);
      docs.set(key, { data: structuredClone(data), revision: (revision ?? 0) + 1 });
    }
  };
  const queue = { async send(topic, job) { jobs.push(job); return { messageId: 'sent' }; } };
  const time = { now: Date.parse('2026-12-16T14:00Z') };
  const ask = (text, respond = assert.fail, at = 12) =>
    assistant(text, config, store, at, async () => true, respond, queue, () => time.now);
  return { ask, store, jobs, time };
}
const propose = async () => ({ action: 'set_mornings',
  args: { time: '05:00', date: '2026-12-17', throughSaturday: true } });
const confirmation = reply => reply.match(/CONFIRM [A-F0-9]{6}/)[0];

test('one-time owner confirmation updates actual dashboard schedule; cancellation also needs confirmation', async () => {
  const { ask, store, jobs } = setup();
  const reply = await ask('Wake me tomorrow through Saturday at 5 am', propose);
  assert.match(reply, /Dec 17.*5:00 AM.*Dec 19/);
  assert.equal(jobs.length, 0);
  assert.match(await ask('confirm invalid'), /No matching/);
  const code = confirmation(reply);
  assert.match(await ask(code.toLowerCase()), /Scheduled/);
  assert.equal(jobs.length, 18);
  assert.equal((await store.get('morning')).data.starts.length, 3);
  assert.match(await ask(code), /No matching/);
  assert.match(await ask('ALARM'), /Dec 17/);
  const stop = await ask('stop mornings');
  assert.equal((await store.get('morning')).data.status, 'scheduled');
  await ask(confirmation(stop));
  assert.equal((await store.get('morning')).data.status, 'off');
  assert.equal(jobs.length, 18);
});

test('stale, expired, unauthorized and invented tool requests leave schedules intact', async () => {
  const { ask, store, jobs, time } = setup();
  const first = confirmation(await ask('set', propose));
  await store.put('morning', { status: 'off' });
  assert.match(await ask(first), /changed/);
  const expiry = confirmation(await ask('set', propose));
  time.now += 300000;
  assert.match(await ask(expiry), /No matching/);
  const other = confirmation(await ask('set', propose));
  assert.match(await ask(other, assert.fail, 13), /No matching/);
  assert.match(await ask('do it', async () => ({ action: 'edit_code' })), /cannot/);
  assert.match(await ask('e', async () => ({ action: 'set_mornings',
    args: { date: '2026-12-15', time: '05:00', throughSaturday: false } })), /future/);
  assert.equal(jobs.length, 0);
});

test('short SMS context is bounded, expires and can be forgotten', async () => {
  const { ask, time } = setup();
  for (let i = 0; i < 9; i++) {
    await ask('follow-up ' + i, async (_, turns) => {
      assert.equal(turns.length, Math.min(i, 6) * 2);
      if (i) assert.equal(turns.at(-1).content, 'answer ' + (i - 1));
      return 'answer ' + i;
    });
  }
  assert.match(await ask('forget'), /Cleared/);
  const empty = async (_, turns) => { assert.deepEqual(turns, []); return 'Hello'; };
  await ask('new', empty);
  time.now += 86400001;
  await ask('again', empty);
});

test('SMS Responses request uses recent messages and restricted tools, with no remote conversation storage', async t => {
  process.env.OPENAI_API_KEY = 'test-only';
  let params;
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    params = JSON.parse(init.body);
    return Response.json({ status: 'completed', output: [{ type: 'function_call',
      name: 'alarm_status', arguments: '{}' }] });
  });
  const result = await generate('and my alarm?', [{ role: 'user', content: 'Good morning' }], Date.now());
  assert.equal(params.store, false);
  assert.equal(params.model, 'gpt-5.4');
  assert.equal(params.input.length, 2);
  assert.deepEqual(params.tools.map(t => t.name), ['alarm_status', 'stop_mornings', 'set_mornings']);
  assert.equal(result.action, 'alarm_status');
  delete process.env.OPENAI_API_KEY;
});

test('saved chat can be continued privately, with encrypted turns and stale replies rejected', async () => {
  const id = '1234567890123_' + 'a'.repeat(32);
  const rows = [{ key: '000001', data: seal(config, id + '/000001', { role: 'You', text: 'Blue sky' }) }];
  const store = { name: k => k, service: { syncMaps: () => ({ syncMapItems: {
    list: async () => rows, create: async row => rows.push(row)
  } }) } };
  const body = { id, count: 1, message: 'Why blue?' };
  await followUp(store, config, body, async (_, history) => {
    assert.deepEqual(history, [{ role: 'user', content: 'Blue sky' }]);
    return 'Light scattering';
  });
  assert(!JSON.stringify(rows).includes('scattering'));
  assert.deepEqual((await readCall(store, config, id)).map(t => t.text), ['Blue sky', 'Why blue?', 'Light scattering']);
  await assert.rejects(followUp(store, config, body, assert.fail), /Reopen/);
});

test('Marin renders fixed prompts using Realtime, cache serves WAV, failed playback check falls back without recording', async t => {
  const server = createServer(audio);
  const ws = new WebSocketServer({ server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { ws.close(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const requests = [];
  let mismatch = false;
  ws.on('connection', socket => {
    socket.send(JSON.stringify({ type: 'session.created' }));
    socket.on('message', raw => {
      const request = JSON.parse(raw);
      requests.push(request);
      const transcript = mismatch ? 'wrong' : request.response.instructions.split('Script: ')[1];
      const send = event => socket.send(JSON.stringify(event));
      send({ type: 'response.output_audio.delta', delta: Buffer.alloc(8000, 255).toString('base64') });
      send({ type: 'response.output_audio_transcript.done', transcript });
      send({ type: 'response.done', response: { status: 'completed' } });
    });
  });
  Object.assign(process.env, { OPENAI_API_KEY: 'test-only', OPENAI_PROJECT_ID: 'proj_test',
    OPENAI_BASE_URL: base.replace('http:', 'ws:') + '/v1', TWILIO_AUTH_TOKEN: 'test',
    AEGIS_CALLERS: config.owner, OPENAI_WEBHOOK_SECRET: 'test' });
  const calls = [];
  async function testDial(origin) {
    const { store } = setup();
    store.client = { calls: { create: async body => {
      calls.push(body);
      return { sid: 'CA' + 'c'.repeat(32) };
    } } };
    return callNow({ ...config, origin }, store);
  }
  assert.equal((await testDial(base)).voice, 'Marin');
  assert.equal(calls[0].record, false);
  assert.doesNotMatch(calls[0].twiml, /<Record|<Say/);
  const url = calls[0].twiml.match(/<Play>([^<]+)/)[1];
  const file = Buffer.from(await (await fetch(url)).arrayBuffer());
  assert.equal(file.toString('ascii', 0, 4), 'RIFF');
  assert.equal(file.length, 16044);
  assert.equal(file.readInt16LE(44), 0);
  assert.equal(wav(Buffer.from([0])).readInt16LE(44), -32124);
  assert.equal((await fetch(base + '/api/wake-audio?clip=test')).status, 404);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].response.audio.output.voice, 'marin');
  assert.deepEqual(requests[0].response.input, []);
  assert(!JSON.stringify(requests).includes(config.owner));
  assert.equal((await testDial('http://127.0.0.1:1')).voice, 'Backup voice');
  assert.match(calls[1].twiml, /<Say/);
  assert.equal(requests.length, 1);
  mismatch = true;
  await assert.rejects(synthesize('Good morning', new OpenAI(), 2000), /unavailable/);
});
