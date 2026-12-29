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
  return { ask, store, jobs, time, queue };
}
const series = async () => ({ action: 'set_mornings',
  args: { entries: [17,18,19].map(d => ({ date: '2026-12-' + d, time: '05:00' })), replaceAll: false } });

test('the original 4 AM request schedules immediately across UTC midnight and returns a receipt', async () => {
  const { ask, store, jobs, time } = setup();
  time.now = Date.parse('2026-12-17T01:23Z'); // Dec 16, 8:23 PM Tampa
  const reply = await ask('Can you call me at 4 AM');
  assert.match(reply, /Scheduled.*Dec 17.*4:00 AM Tampa time.*six paid calls/i);
  assert.doesNotMatch(reply, /confirm|proposal|nothing changed/i);
  assert.deepEqual((await store.get('morning')).data.starts, [Date.parse('2026-12-17T09:00Z')]);
  assert.equal(jobs.length, 6);
  assert.match(await ask('Wake me up tomorrow at 4 AM'), /Already scheduled/);
  assert.equal(jobs.length, 6);
  assert.equal((await store.get('text_context')).data.turns[1].content, reply);
  assert.match(await ask('ALARM'), /Dec 17.*4:00 AM/);
});

test('owner can edit one day in a series and stop the whole schedule without a second text', async () => {
  const { ask, store, jobs } = setup();
  assert.match(await ask('5 am Thu through Sat please', series), /Dec 17.*5:00 AM.*Dec 19/);
  assert.equal(jobs.length, 18);
  const old = (await store.get('morning')).data;
  const reply = await ask('Wake me up at 4 AM tomorrow in Tampa');
  assert.match(reply, /Changed.*5:00 AM.*4:00 AM.*Other mornings unchanged/);
  const saved = (await store.get('morning')).data;
  assert.notEqual(saved.id, old.id);
  assert.deepEqual(saved.starts, [old.starts[0] - 3600000, ...old.starts.slice(1)]);
  assert.match(await ask('ALARM'), /Dec 17.*4:00 AM.*Dec 18.*5:00 AM.*Dec 19.*5:00 AM/);
  assert.match(await ask('stop mornings'), /Stopped all.*4:00 AM.*Dec 19/);
  assert.equal((await store.get('morning')).data.status, 'off');
  assert.match(await ask('STOP MORNINGS'), /already off/);
  assert.match(await ask('ALARM'), /off/);
  assert.equal(jobs.length, 36);
});

test('a clarification can complete a request without a code, and old codes never run', async () => {
  const { ask, store, jobs, time } = setup();
  await store.put('text_context', { enrollment: 12, at: time.now,
    plan: { expires: time.now + 300000, code: 'ABC123', starts: [time.now + 120000] } }, undefined, 86400);
  assert.match(await ask('CONFIRM ABC123'), /No change/);
  await ask('Wake me at four', async () => 'AM or PM?');
  assert.equal(jobs.length, 0);
  const reply = await ask('Yes, 4 AM tomorrow in Tampa', async (_, history) => {
    assert.equal(history.at(-1).content, 'AM or PM?');
    return { action: 'set_mornings', args: { entries: [{ time: '04:00', date: '2026-12-17' }], replaceAll: false } };
  });
  assert.match(reply, /Scheduled.*4:00 AM/);
  assert.equal(jobs.length, 6);
  assert.equal((await store.get('text_context')).data.plan, undefined);
});

test('stale, expired, unauthorized and invented requests leave schedules intact', async () => {
  const { ask, store, jobs, time, queue } = setup();
  const race = async () => {
    await store.put('morning', { status: 'off' });
    return series();
  };
  assert.match(await ask('set', race), /did not overwrite/);
  assert.match(await ask('do it', async () => ({ action: 'edit_code' })), /cannot/);
  assert.match(await ask('e', async () => ({ action: 'set_mornings',
    args: { entries: [{ date: '2026-12-15', time: '05:00' }], replaceAll: false } })), /future/);
  const request = enrolled => assistant('Wake me at 4 am', config, store, 12, enrolled, assert.fail, queue, () => time.now);
  assert.equal(await request(async () => false), undefined);
  assert.equal(jobs.length, 0);
  assert.equal(await request(async () => !jobs.length), undefined);
  assert.equal(jobs.length, 6);
  assert.equal((await store.get('morning')).data.status, 'off');
});

test('queue failure leaves previous schedule intact and a failed readback never claims success', async () => {
  const { ask, store, queue } = setup();
  await ask('Wake me at 5 AM tomorrow');
  const original = await store.get('morning');
  const send = queue.send;
  queue.send = async () => { throw new Error('private details'); };
  const error = await ask('Wake me at 4 AM tomorrow');
  assert.match(error, /Schedule unchanged/);
  assert.doesNotMatch(error, /private details/);
  assert.deepEqual(await store.get('morning'), original);
  queue.send = send;
  const put = store.put;
  store.put = (key, ...args) => key === 'morning' ? Promise.resolve() : put(key, ...args);
  assert.match(await ask('Wake me at 4 AM tomorrow'), /could not verify/);
  assert.match(await ask('STOP MORNINGS'), /could not verify/);
});

test('a context write conflict does not suppress the receipt for a verified action', async () => {
  const { ask, store } = setup();
  const put = store.put;
  store.put = async (key, ...args) => {
    if (key === 'text_context') throw new Error('conflict');
    return put(key, ...args);
  };
  assert.match(await ask('Call me tomorrow at 4:15 AM'), /Scheduled.*4:15 AM/);
});

test('short SMS context is bounded, expires and can be forgotten', async () => {
  const { ask, time } = setup();
  for (let i = 0; i < 23; i++) {
    await ask('follow-up ' + i, async (_, turns) => {
      assert.equal(turns.length, Math.min(i, 20) * 2);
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
  assert.equal(params.model, 'gpt-6.3-astra');
  assert.equal(params.reasoning, undefined);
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

test('editing a future date during a retry leaves that wake-up intact and never re-arms an awake morning', async () => {
  const { ask, store, jobs, time } = setup();
  await ask('Wake me tomorrow at 5 AM through Saturday');
  const original = await store.get('morning');
  time.now = original.data.start + 60000;
  assert.match(await ask('Wake me tomorrow at 6 AM'), /in progress/);
  assert.equal(jobs.length, 18);
  assert.deepEqual(await store.get('morning'), original);
  await store.put('morning', { ...original.data, status: 'awake', attempt: 1 }, original.revision);
  assert.match(await ask('Wake me tomorrow at 6 AM'), /Changed.*Dec 18.*6:00 AM/);
  const saved = (await store.get('morning')).data;
  assert.deepEqual(saved.starts, [original.data.starts[1] + 3600000, original.data.starts[2]]);
  assert.equal(jobs.length, 30);
});

test('explicit full replacement reports removed mornings and keeps only the requested date', async () => {
  const { ask, store } = setup();
  await ask('Wake me tomorrow at 5 AM through Saturday');
  const reply = await ask('Replace all of those with just tomorrow at 4 am', async () => ({
    action: 'set_mornings', args: { entries: [{ date: '2026-12-17', time: '04:00' }], replaceAll: true }
  }));
  assert.match(reply, /Changed.*Dec 19.*to .*Dec 17.*4:00 AM/);
  assert.deepEqual((await store.get('morning')).data.starts, [Date.parse('2026-12-17T09:00Z')]);
});

const fridayText = 'Set alarms for tomorrow at 5am and Monday-Friday next week at 6am';
const weekQuestion = 'Ok and next week did you get that too?';
const correction = 'No no no, TOMORROW 5 am. NEXT WEEK 6 am Monday through Friday.';
const sixDates = [Date.parse('2026-12-19T10:00Z'),
  ...[21,22,23,24,25].map(d => Date.parse('2026-12-' + d + 'T11:00Z'))];

test('Friday request commits all six dates together, reads next week and handles a repeat without more jobs', async () => {
  const { ask, store, jobs, time, queue } = setup();
  time.now = Date.parse('2026-12-18T11:43Z');
  const send = queue.send;
  queue.send = async (topic, payload, options) => {
    assert.ok(options.retentionSeconds <= 604800);
    assert.ok(options.retentionSeconds >= options.delaySeconds + 300);
    assert.equal(time.now + options.delaySeconds * 1000, payload.start + (payload.attempt - 1) * 300000);
    return send(topic, payload);
  };
  const receipt = await ask(fridayText);
  assert.match(receipt, /Scheduled.*Dec 19.*5:00 AM.*Dec 21.*6:00 AM.*Dec 25.*6:00 AM/);
  const original = await store.get('morning');
  assert.deepEqual(original.data.starts, sixDates);
  assert.equal(jobs.length, 36);
  const status = await ask(weekQuestion);
  assert.match(status, /Next week.*Dec 21.*Dec 25/);
  assert.doesNotMatch(status, /Dec 19/);
  assert.match(await ask(correction), /Already scheduled.*Dec 25/);
  assert.deepEqual(await store.get('morning'), original);
  assert.equal(jobs.length, 36);
});

test('a previously partial schedule can be checked and repaired by the correction alone', async () => {
  const { ask, store, time } = setup();
  time.now = Date.parse('2026-12-18T11:43Z');
  await ask('Call me tomorrow at 5 AM');
  assert.match(await ask(weekQuestion), /No wake-up calls scheduled for next week/);
  assert.match(await ask(correction), /Scheduled.*Dec 25/);
  assert.deepEqual((await store.get('morning')).data.starts, sixDates);
});

test('no partial success on invalid, conflicting or omitted dates, or a late queue failure', async () => {
  const { ask, store, time, queue, jobs } = setup();
  time.now = Date.parse('2026-12-18T11:43Z');
  await ask('Call me tomorrow at 5 AM');
  const saved = await store.get('morning');
  const one = { date: '2026-12-19', time: '05:00' };
  const parsed = entries => async () => ({ action: 'set_mornings', args: { entries, replaceAll: false } });
  assert.match(await ask('Please handle tomorrow 5am and next week Mon-Fri 6am', parsed([one])), /Nothing changed/);
  assert.match(await ask('Try both times', parsed([one, { ...one, time: '06:00' }])), /Nothing changed/);
  assert.match(await ask('Try those days', parsed([one, { ...one, date: '2027-01-27' }])), /No change/);
  assert.equal(jobs.length, 6);
  const send = queue.send;
  queue.send = async (topic, payload) => {
    if (payload.start === sixDates.at(-1)) throw new Error('queue unavailable');
    return send(topic, payload);
  };
  assert.match(await ask(fridayText), /Schedule unchanged/);
  assert.deepEqual(await store.get('morning'), saved);
});

test('model entries support multiple times, preserve unrelated dates and use Tampa DST', async () => {
  const { ask, time, store } = setup();
  time.now = Date.parse('2026-03-06T11:43Z');
  await ask('Call me tomorrow at 5 am');
  await ask('Also do Sunday at six and next Wednesday at seven', async () => ({
    action: 'set_mornings', args: { entries: [
      { date: '2026-03-11', time: '07:00' }, { date: '2026-03-08', time: '06:00' }
    ], replaceAll: false }
  }));
  assert.deepEqual((await store.get('morning')).data.starts,
    ['2026-03-07T10:00Z','2026-03-08T10:00Z','2026-03-11T11:00Z'].map(Date.parse));
});

test('SMS never silently downgrades on model access errors or executes truncated tool JSON', async t => {
  const oldKey = process.env.OPENAI_API_KEY;
  const oldModel = process.env.OPENAI_TEXT_MODEL;
  process.env.OPENAI_API_KEY = 'test-only';
  process.env.OPENAI_TEXT_MODEL = 'gpt-test-config';
  t.after(() => {
    if (oldKey) process.env.OPENAI_API_KEY = oldKey;
    else delete process.env.OPENAI_API_KEY;
    if (oldModel) process.env.OPENAI_TEXT_MODEL = oldModel;
    else delete process.env.OPENAI_TEXT_MODEL;
  });
  const models = [];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    models.push(JSON.parse(init.body).model);
    if (models.length === 1) return Response.json({error:{message:'private detail'}}, {status:403});
    return Response.json({status:'completed', output:[{type:'function_call', name:'stop_mornings', arguments:'{'}]});
  });
  const { ask, store } = setup();
  await assert.rejects(ask('question', generate), /configured text model/);
  assert.deepEqual(models, ['gpt-test-config']);
  await assert.rejects(ask('second question', generate), /complete request/);
  assert.equal((await store.get('morning')).data, null);
});

test('ALARM distinguishes accepted requests from late or unrecorded attempts', async () => {
  const { ask, store, time } = setup();
  await ask('Wake me tomorrow at 4 AM');
  const { data } = await store.get('morning');
  time.now = data.start + 120000;
  assert.match(await ask('ALARM'), /No call attempt recorded/);
  for (const [status, hint] of [['requested', /Answer unconfirmed/], ['missed', /minute late/],
    ['failed', /code 21215/], ['awake', /confirmed you were awake/]]) {
    await store.put('morning', { ...data, attempt:1, failureCode:21215, status }, (await store.get('morning')).revision);
    assert.match(await ask('ALARM'), hint);
  }
});

test('a link or long number no longer discards the useful part of an answer', async () => {
  const { ask } = setup();
  const result = await ask('How do I start?', async () => 'Start with the checklist. https://example.org or 202-555-0102');
  assert.match(result, /^Start with the checklist/);
  assert.doesNotMatch(result, /example|555/);
});

test('ALARM reads only the current owner call and never treats voicemail as an awake confirmation', async () => {
  const { ask, store, time } = setup();
  await ask('Wake me tomorrow at 5 AM');
  const { data, revision } = await store.get('morning');
  const sid = 'CA' + 'a'.repeat(32);
  await store.put('morning', { ...data, status:'requested', attempt:1, sid }, revision);
  time.now = data.start + 90000;
  let result;
  store.client = { calls: id => ({ fetch: async () => {
    assert.equal(id, sid);
    if (!result) throw new Error('provider unavailable');
    return { sid, to: config.owner, from: config.from, ...result };
  } }) };
  assert.match(await ask('ALARM'), /Next wake-up.*Answer unconfirmed/);
  result = {status:'no-answer'};
  assert.match(await ask('ALARM'), /Twilio reported no answer/);
  result = {status:'completed'};
  assert.match(await ask('ALARM'), /possibly voicemail.*unconfirmed/);
  result = {status:'busy', to:'+12025550103'};
  assert.doesNotMatch(await ask('ALARM'), /busy/);
  assert.equal((await store.get('morning')).data.status, 'requested');
});

test('Pensacola correction after a rejected snooze uses the local clock and reports both cities',async()=>{
  const {ask,store,time,jobs}=setup();
  time.now=Date.parse('2026-12-29T11:46Z');
  assert.match(await ask('Please snooze call to 6 am pensacol time'),/Snooze is off/);
  assert.equal(jobs.length,0);
  assert.match(await ask('Change calls to 6am for today'),/6:00 AM Pensacola time.*7:00 AM Tampa time/);
  assert.equal((await store.get('morning')).data.start,Date.parse('2026-12-29T12:00Z'));
  assert.match(await ask('Cancel calls today'),/Stopped today/);
  assert.match(await ask('Call me at 6 am Pensacola Time please'),/Scheduled.*6:00 AM Pensacola/);
  assert.match(await ask('Please call me today at 6:05 am for a wake up call'),/Changed.*6:05 AM Pensacola time.*7:05 AM Tampa time/);
  const saved=await store.get('morning');
  assert.equal(saved.data.start,Date.parse('2026-12-29T12:05Z'));
  assert.match(await ask('Pensacola home'),/Next wake-up.*6:05 AM Pensacola time/);
  assert.match(await ask('Snooze'),/Snooze is off/);
  assert.match(await ask('Can we snooze the alarm?',series),/Snooze is off/);
  assert.deepEqual(await store.get('morning'),saved);
  assert.equal(jobs.length,18);
});

test('travel clock expires, follows enrollment and resets on explicit Tampa time',async()=>{
  const {ask,time}=setup();
  time.now=Date.parse('2026-06-02T09:10Z');
  assert.match(await ask('Call me at 6 am Pcola time'),/6:00 AM Pensacola time.*7:00 AM Tampa time/);
  assert.match(await ask('Call me at 6 am'),/Already scheduled.*Pensacola/);
  assert.doesNotMatch(await ask('Call me at 6 am',assert.fail,34),/Pensacola/);
  await ask('Call me at 6 am Pensacola time');
  time.now+=31*60000;
  assert.doesNotMatch(await ask('Call me at 6 am'),/Pensacola/);
  await ask('Call me at 6 am Pensacola time');
  assert.doesNotMatch(await ask('Call me at 6 am Tampa time'),/Pensacola/);
  assert.doesNotMatch(await ask('Call me at 6:05 am'),/Pensacola/);
});

test('Pensacola validates local wall times, today, DST boundaries and calendar rollovers before enqueueing',async()=>{
  const {ask,time,store,jobs}=setup();
  time.now=Date.parse('2026-12-29T05:15Z'); // still Monday evening in Pensacola
  assert.match(await ask('Call me tomorrow at 6 am Pensacola time'),/Dec 29.*6:00 AM Pensacola time/);
  const saved=await store.get('morning');
  const model=async(_text,_turns,_now,_alarm,city)=>{
    assert.equal(city,'Pensacola');
    return {action:'set_mornings',args:{entries:[{date:'2026-12-29',time:'07:00'}],replaceAll:false}};
  };
  assert.match(await ask('Try 6am tomorrow in Pensacola instead',model),/Nothing changed/);
  assert.match(await ask('Try 7am today in Pensacola',model),/Nothing changed/);
  assert.match(await ask('Call me today at 6 am Pensacola time'),/No change/);
  time.now=Date.parse('2027-03-14T06:30Z');
  assert.match(await ask('Call me today at 2:30 am Pensacola time'),/No change/);
  time.now=Date.parse('2027-11-07T05:30Z');
  assert.match(await ask('Call me today at 1:30 am Pensacola time'),/No change/);
  assert.equal(jobs.length,6);
  assert.deepEqual(await store.get('morning'),saved);
});
