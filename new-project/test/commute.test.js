import test from 'node:test';
import assert from 'node:assert/strict';
import { commute, commuteText, traffic, morningBrief, earlierWake } from '../lib/commute.js';
import { arm, deliver } from '../lib/wake.js';
import { answer } from '../api/awake.js';

const minute = 60000;
const wake = Date.parse('2026-12-18T10:00:00Z'); // Friday 5 AM in Tampa
const check = wake - 65 * minute;
const route = { origin:'Private Start', destination:'Work Place', arrival:'07:00', buffer:10,
  earlyWake:true, days:[5], avoidTolls:true };
const config = { signing:'test-secret', owner:'+12025550101', from:'+12025550102', sid:'AC'+'b'.repeat(32),
  origin:'https://example.test' };

function fixture(t, settings = route) {
  const old = process.env.GOOGLE_ROUTES_API_KEY;
  process.env.GOOGLE_ROUTES_API_KEY = 'test';
  t.after(() => {
    if (old === undefined) delete process.env.GOOGLE_ROUTES_API_KEY;
    else process.env.GOOGLE_ROUTES_API_KEY = old;
  });
  const docs = new Map([['commute',{data:settings, revision:1}]]);
  const jobs = [], calls = [], requests = [];
  const store = {
    async get(k) { return structuredClone(docs.get(k) || { data:null }); },
    async put(k, data, revision) {
      assert.equal(docs.get(k)?.revision, revision);
      docs.set(k, { data:structuredClone(data), revision:(revision || 0) + 1 });
    },
    client:{ calls:{ async create(body) {
      calls.push(body);
      return { sid:'CA'+'a'.repeat(32) };
    } } }
  };
  const queue = { async send(topic, job, opts) {
    assert.equal(topic,'aegis-wake');
    assert.equal(opts.idempotencyKey, job.proof);
    jobs.push({ job, ...opts });
  } };
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://routes.googleapis.com/directions/v2:computeRoutes');
    assert.equal(init.headers['X-Goog-Api-Key'], 'test');
    requests.push(JSON.parse(init.body));
    return Response.json({ routes:[{ duration:'5000s', description:'I-4' },
      { duration:'3780s', description:'I-75 S', distanceMeters:16093 }] });
  });
  return { store, queue, jobs, requests, mock, calls, alarm:async () => (await store.get('morning')).data };
}

test('5 AM wake plans a 6 AM drive, checks an earlier departure and respects the arrival buffer', async t => {
  const {store, requests} = fixture(t);
  const brief = await morningBrief(store, wake);
  assert.match(brief, /63 minutes to work via I-75 S.*5:47 AM.*13 minutes earlier/);
  assert.doesNotMatch(brief, /Private Start|Work Place/);
  assert.deepEqual(requests.map(r => r.departureTime), ['2026-12-18T11:00:00.000Z','2026-12-18T10:47:00.000Z']);
  assert.equal(requests[0].routingPreference, 'TRAFFIC_AWARE');
  assert.equal(requests[0].computeAlternativeRoutes, true);
  assert.equal(requests[0].routeModifiers.avoidTolls, true);
  assert.equal((await earlierWake(store, wake, check)).next, wake - 13 * minute);
  await store.put('commute', { ...route, buffer:0 }, 1);
  assert.equal((await earlierWake(store, wake, check)).next, wake - 3 * minute);
});

test('preview uses the next workday and the right DST offset without changing saved settings', async t => {
  const {store, requests} = fixture(t);
  const monday = Date.parse('2026-03-09T09:00:00Z');
  const now = Date.parse('2026-03-06T14:00:00Z');
  await store.put('morning', { starts:[monday], status:'scheduled' });
  const preview = await commute({ ...route, action:'commute-preview', days:[1], readyMinutes:45 }, store, now);
  assert.equal(requests[0].departureTime,'2026-03-09T09:45:00.000Z');
  assert.match(preview.arrival, /Mon, Mar 9 at 7:00 AM/);
  assert.equal(preview.options[0].miles, 10);
  assert.deepEqual((await store.get('commute')).data, route);
  assert.equal((await store.get('morning')).revision, 1);
  assert.match(await commuteText({tripDate:'2026-02-30'},store,now), /Which day/);
  assert.match(await commuteText({tripMode:'directions'},store,now), /Enable Maps links/);
  assert.equal(requests.length, 1);
});

test('traffic can move one workday earlier, with one paid call per attempt and no stale original calls', async t => {
  const {store, queue, calls, jobs, alarm} = fixture(t);
  const tomorrow = wake + 86400000;
  await arm(queue,config,store,'morning',[wake, tomorrow],wake - 180 * minute);
  const forecast = jobs.find(({job}) => job.attempt === -1);
  assert.equal(forecast.delaySeconds, 115 * 60);
  assert.equal(jobs.length, 13);
  await deliver(config,store,{...forecast.job, proof:'forged'},check,queue);
  assert.equal(jobs.length,13);
  await deliver(config,store,forecast.job,check,queue);
  await deliver(config,store,forecast.job,check,queue);
  const next = wake - 13 * minute;
  assert.deepEqual((await alarm()).starts,[next, tomorrow]);
  assert.equal(jobs.length,19);
  assert.equal(calls.length,0);
  const moved = jobs.filter(({job}) => job.start === next);
  assert.deepEqual(moved.map(j => j.delaySeconds/60),[52,57,62,67,72,77]);
  t.mock.method(Date,'now',()=>next);
  await deliver(config,store,moved[0].job,next,queue);
  assert.match(calls[0].twiml, /moved your call up by 13 minutes.*5:47 AM/);
  assert.equal(calls[0].record, false);
  const { id, sid } = await alarm();
  await answer(config,store,new URL(config.origin+'/api/awake?alarm=morning&id='+id+'&attempt=1&round=1'),
    { To:config.owner, From:config.from, AccountSid:config.sid, CallSid:sid, Digits:'1' });
  for (const {job} of jobs) {
    if (job.start <= wake && job.attempt > 0) await deliver(config,store,job,job.start+(job.attempt-1)*5*minute,queue);
  }
  assert.equal(calls.length, 1);
  assert.equal((await alarm()).status,'awake');
});

test('failed replacement publishing leaves original schedule usable and partial jobs inactive', async t => {
  const {store,queue,jobs,calls,alarm} = fixture(t);
  await arm(queue,config,store,'morning',[wake],wake - 180 * minute);
  const send = queue.send;
  queue.send = (...args) => {
    if (args[1].attempt === 5) throw new Error('queue unavailable');
    return send(...args);
  };
  await deliver(config,store,jobs.find(j => j.job.attempt === -1).job,check,queue);
  assert.deepEqual((await alarm()).starts,[wake]);
  const orphan = jobs.find(j => j.job.start < wake).job;
  await deliver(config,store,orphan,orphan.start,queue);
  assert.equal(calls.length,0);
  await deliver(config,store,jobs[0].job,wake,queue);
  assert.equal(calls.length,1);
});

test('Google failure or opt-out preserves the original alarm, and large delays cap the shift at 60 min', async t => {
  const { store, queue, jobs, alarm, mock } = fixture(t);
  await arm(queue,config,store,'morning',[wake],wake - 180 * minute);
  const job = jobs.find(j => j.job.attempt === -1).job;
  mock.mock.mockImplementation(async () => new Response('',{status:403}));
  await deliver(config,store,job,check,queue);
  assert.equal((await alarm()).start, wake);
  assert.equal(await morningBrief(store,wake),'');
  mock.mock.mockImplementation(async () => Response.json({routes:[{duration:'9000s'}]}));
  assert.equal((await earlierWake(store,wake,check)).next, wake - 60 * minute);
  await store.put('commute', {...route,earlyWake:false}, 1);
  await deliver(config,store,job,check,queue);
  assert.equal((await alarm()).start, wake);
  assert.equal((await arm(queue,config,store,'morning',[wake],check)).trafficStarts,undefined);
});

test('short drives never delay the alarm and late traffic checks give a current ETA', async t => {
  const { store, mock } = fixture(t);
  mock.mock.mockImplementation(async () => Response.json({routes:[{duration:'1800s'}]}));
  assert.equal(await earlierWake(store,wake,check),undefined);
  const estimate = await traffic(route, wake+117*minute, 'test');
  assert.match(estimate.message, /passed.*7:27 AM/);
  const live = await traffic(route, wake,'test',{mode:'now'});
  assert.match(live.message, /5:30 AM/);
});

test('repeating a text for a pre-existing alarm adds the forecast once, then reports the adjusted time', async t => {
  const { assistant } = await import('../lib/assistant.js');
  const {store, queue, jobs, calls, alarm} = fixture(t, {...route,earlyWake:false});
  let now = wake - 180 * minute;
  const ask = text => assistant(text,config,store,42,async()=>true,assert.fail,queue,()=>now);
  assert.match(await ask('Call me at 5 AM'), /Scheduled/);
  assert.equal(jobs.length,6);
  await store.put('commute',route,1);
  assert.match(await ask('Call me at 5 AM'), /Traffic may move/);
  assert.match(await ask('Call me at 5 AM'), /Already scheduled/);
  assert.equal(jobs.length,13);
  now = check;
  await deliver(config,store,jobs.find(j=>j.job.attempt===-1).job,now,queue);
  assert.match(await ask('ALARM'), /4:47 AM/);
  assert.match(await ask('Call me tomorrow at 5 AM'), /Other mornings unchanged/);
  assert.equal((await alarm()).advanced[wake-13*minute],13);
  assert.equal(jobs.filter(j=>j.job.attempt===-1).length,1);
  await ask('STOP MORNINGS');
  await deliver(config,store,jobs.at(-12).job,wake-13*minute,queue);
  assert.equal((await alarm()).status,'off');
  assert.equal(calls.length,0);
});

test('cancelling while Google is responding cannot reactivate an alarm', async t => {
  const {store, queue, jobs, alarm, mock} = fixture(t);
  await arm(queue,config,store,'morning',[wake],wake - 180 * minute);
  mock.mock.mockImplementation(async () => {
    const {data,revision} = await store.get('morning');
    await store.put('morning',{...data,status:'off'},revision);
    return Response.json({routes:[{duration:'3780s'}]});
  });
  await deliver(config,store,jobs.find(j=>j.job.attempt===-1).job,check,queue);
  assert.equal((await alarm()).status,'off');
  assert.equal((await alarm()).start,wake);
});
