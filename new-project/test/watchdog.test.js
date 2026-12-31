import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { deliverWatch, healthCode, watchPanel } from '../lib/watchdog.js';

const config={signing:randomBytes(32),owner:'owner',from:'line',origin:'https://unit.test'};
const base=Date.UTC(2026,11,29,10);
const minute=60000;

function setup(t) {
  const jobs=[],sms=[],docs=new Map(),probes=[];
  const env=process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY='test';
  t.after(()=>{if(env===undefined) delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=env;});
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(url,'https://api.openai.com/v1/models');
    assert.equal(init.body,undefined);
    probes.push(url);
    return Response.json({data:[{id:process.env.OPENAI_TEXT_MODEL || 'gpt-test'}]});
  });
  const store={
    get:async k=>structuredClone(docs.get(k) || {data:null}),
    put:async (k,data,revision)=>{
      if (revision!==docs.get(k)?.revision) throw Object.assign(Error('conflict'),{status:412});
      docs.set(k,{data:structuredClone(data),revision:(revision||0)+1});
    },
    client:{
      incomingPhoneNumbers:{list:async()=>[{sid:'line',phoneNumber:config.from,capabilities:{sms:true},smsMethod:'POST',smsUrl:config.origin+'/api/sms'}]},
      messaging:{v1:{services:Object.assign(()=>({
        phoneNumbers:()=>({fetch:async()=>({phoneNumber:config.from})}),
        usAppToPerson:{list:async()=>[{campaignStatus:'APPROVED'}]}
      }),{list:async()=>[{sid:'route',useInboundWebhookOnNumber:true}]})}},
      messages:{create:async msg=>{sms.push(msg);return {sid:'sent'};}},
      calls:()=>({fetch:async()=>({status:'completed'})})
    }
  };
  const set=(k,data)=>store.put(k,data,docs.get(k)?.revision);
  const queue={send:async(topic,job,opts)=>{
    assert.equal(topic,'aegis-health');
    assert.equal(opts.idempotencyKey,job.proof);
    jobs.push(job);
  }};
  const panel=(action,alerts=false,now=base)=>watchPanel({action,alerts},config,store,queue,now);
  const run=(index,now=base+15000+index*5*minute)=>deliverWatch(config,async()=>store,jobs[index],queue,now);
  const texts={owner:config.owner,service:'route',enabled:true,at:42};
  return {jobs,sms,store,run,panel,set,queue,texts,probes};
}

test('a one-time health check is read-only and enabling SMS requires enrollment',async t=>{
  const {panel,store,sms,jobs,probes}=setup(t);
  const sample=await panel('watch-check');
  assert.equal(sample.enabled,false);
  assert.equal(sample.sample.find(c=>c.label==='OpenAI access').state,'ready');
  assert.equal(probes.length,1);
  await assert.rejects(panel('watch-start',true),/Enable texting/);
  assert.equal((await store.get('watchdog')).data,null);
  assert.deepEqual([sms,jobs],[[],[]]);
});

test('only authenticated ticks can advance monitoring, status expires and stop revokes jobs and observer tokens',async t=>{
  const {panel,store,jobs,run,probes}=setup(t);
  await panel('watch-start');
  const auth='Bearer '+(await panel('watch-token')).token;
  assert.equal(await healthCode(config,store,auth,base),503);
  assert.equal(await healthCode(config,store,'bad',base),401);
  await deliverWatch(config,()=>assert.fail(),{...jobs[0],tick:99});
  await run(0);
  await run(0);
  assert.equal(jobs.length,2);
  assert.equal(await healthCode(config,store,auth,base+minute),204);
  assert.equal(await healthCode(config,store,auth,base+15*minute),503);
  assert.equal((await panel('watch-read',false,base+15*minute)).stale,true);
  await run(1);
  assert.equal(probes.length,1);
  await panel('watch-stop');
  await run(2);
  assert.equal(jobs.length,3);
  assert.equal(await healthCode(config,store,auth),401);
});

test('missed wake triggers one owner alert and does not mutate, redial or expose any job contents',async t=>{
  const {panel,set,store,sms,jobs,run,texts}=setup(t);
  await set('texts',texts);
  const alarm={starts:[base-3*minute],start:base-3*minute,status:'scheduled',attempt:0};
  await set('morning',alarm);
  await set('gmail_alerts',{items:[{status:'watching',start:base-30*minute,expires:base+minute,topic:'private subject'}]});
  await set('reminders',{items:[{due:base-5*minute,note:'private note'}]});
  await panel('watch-start',true);
  await run(0);
  await run(0);
  await run(1);
  assert.equal(sms.length,1);
  assert.equal(sms[0].to,'owner');
  assert.match(sms[0].body,/Wake-up call overdue.*backup alarm/);
  const result=await panel('watch-read');
  assert.equal(result.delivery,'accepted');
  assert.doesNotMatch(JSON.stringify([result,jobs,sms]),/private subject|private note/);
  assert.deepEqual((await store.get('morning')).data,alarm);
  assert.equal(result.checks.find(c=>c.label==='Twilio inbound routing').state,'ready');
});

test('opt-out, new enrollment and dashboard-only mode suppress all paid alerts',async t=>{
  const {panel,set,sms,run,texts}=setup(t);
  await set('texts',texts);
  await panel('watch-start',true);
  await set('texts',{...texts,enabled:false});
  await set('morning',{status:'failed',starts:[base],start:base});
  await run(0);
  await set('texts',{...texts,at:47});
  await set('gmail_research',{status:'failed'});
  await run(1);
  assert.equal((await panel('watch-read')).alerts,false);
  await panel('watch-start',false);
  await run(3);
  assert.deepEqual(sms,[]);
});

test('failed queue publish preserves existing monitoring and a failed alert is never resent blindly',async t=>{
  const {panel,store,run,queue,set,texts}=setup(t);
  await set('texts',texts);
  await panel('watch-start',true);
  const old=await store.get('watchdog');
  const send=queue.send;
  queue.send=async()=>{throw Error('outage');};
  await assert.rejects(panel('watch-start'),/unchanged/);
  await assert.rejects(run(0),/outage/);
  assert.deepEqual(await store.get('watchdog'),old);
  queue.send=send;
  let count=0;
  store.client.messages.create=async()=>{count++;throw Error('timeout');};
  await set('morning',{starts:[base],start:base,status:'missed'});
  await run(0);
  await run(0);
  await run(1);
  assert.equal(count,1);
  assert.equal((await panel('watch-read')).delivery,'unconfirmed');
});

test('monitoring detects lost connections and a stuck Gmail job before its record expires',async t=>{
  const {panel,set,run,texts,sms}=setup(t);
  await set('texts',texts);
  await set('mail_gmail',{refresh:'test'});
  await panel('watch-start',true);
  await set('texts',null);
  await set('mail_gmail',null);
  await set('gmail_research',{id:'job',tick:3,status:'running',expires:base+30*minute});
  await run(0);
  const status=async label=>(await panel('watch-read')).checks.find(c=>c.label===label).state;
  assert.equal(await status('Gmail access'),'unverified');
  assert.equal(await status('Text enrollment'),'unverified');
  assert.equal(await status('Gmail search'),'running');
  await run(1);
  await run(2);
  assert.equal(await status('Gmail search'),'stalled');
  await set('gmail_research',{id:'job',tick:4,status:'running',expires:base+30*minute});
  await run(3);
  assert.equal(await status('Gmail search'),'running');
  assert.deepEqual(sms,[]);
});

test('watchdog detects missed long-range checkpoints and stalled private check-ins without exposing details',async t=>{
  const {panel,set,texts}=setup(t);
  await set('texts',texts);
  await set('owner_checkins',{items:[{at:texts.at,service:texts.service,next:base-3*minute,time:'06:41'}]});
  await set('future_calls',{items:[{checkpoint:base-20*minute,due:base+86400000,note:'Hidden task'}]});
  const {sample}=await panel('watch-check');
  for (const label of ['Private check-ins','Reminder calls']) assert.equal(sample.find(c=>c.label===label).state,'stalled');
  assert.doesNotMatch(JSON.stringify(sample),/Hidden task|06:41/);
});
