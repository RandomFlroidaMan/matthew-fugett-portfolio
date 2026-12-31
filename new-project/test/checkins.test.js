import test from 'node:test';
import assert from 'node:assert/strict';
import { checkinPanel, deliverCheckin, checkinReply } from '../lib/checkins.js';

const now=Date.parse('2026-12-31T16:30:00Z'),minute=60000;
const config={signing:'test',owner:'+12025550101',from:'+12025550102'};
const enrolled={owner:config.owner,enabled:true,at:12,service:'test-line'};
function setup() {
  const docs=new Map([['texts',{data:enrolled,revision:1}]]), jobs=[],calls=[],texts=[];
  const store={
    async get(key){return structuredClone(docs.get(key)||{data:null});},
    async put(key,data,revision){
      if(docs.get(key)?.revision!==revision) throw Object.assign(Error('stale'),{status:412});
      docs.set(key,{data:structuredClone(data),revision:(revision||0)+1});
    },
    client:{messages:{create:async msg=>{texts.push(msg);return {sid:'SM'};}},
      calls:{create:async body=>{calls.push(body);return {sid:'CA'};}}}
  };
  const queue={send:async(topic,job,opts)=>{assert.equal(topic,'aegis-wake');jobs.push({job,opts});}};
  const panel=(action,input={},clock=now)=>checkinPanel({action,...input},config,store,queue,clock);
  const add=(args={},base=now)=>panel('checkin-add',{time:'12:00',city:'Tampa',wait:10,confirm:'0101',daily:true,...args},base);
  const run=(n,delay=0)=>deliverCheckin(config,async()=>store,jobs[n].job,now+jobs[n].opts.delaySeconds*1000+delay,queue);
  return {store,queue,add,run,panel,jobs,calls,texts};
}

test('private text precedes at most one unrecorded owner call, repeated daily without duplicate sends',async()=>{
  const {add,run,jobs,calls,texts}=setup();
  await add();
  assert.equal(jobs.length,2);
  assert.doesNotMatch(JSON.stringify(jobs),/202555|medication/);
  await run(0);
  await run(0);
  assert.equal(texts.length,1);
  assert.equal(calls.length,0);
  assert.equal(jobs.length,4);
  assert.equal(jobs[1].opts.delaySeconds-jobs[0].opts.delaySeconds,600);
  assert.equal(jobs[2].job.due-jobs[0].job.due,86400000);
  await Promise.all([run(1),run(1)]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].to,config.owner);
  assert.equal(calls[0].record,false);
  assert.doesNotMatch(calls[0].twiml+texts[0].body,/medication|dose|take your/i);
});

test('owner acknowledgment stops only the matching backup, never claims a dose or cancels future days',async()=>{
  const {store,add,run,jobs,calls,panel}=setup();
  const {items:[item]}=await add();
  await run(0);
  const due=jobs[0].job.due;
  await assert.rejects(panel('checkin-ack',{id:item.id,due:due-1},due+1));
  assert.equal(await checkinReply('what is the weather?',store,config,enrolled,due+1),undefined);
  assert.match(await checkinReply('Got it!',store,config,enrolled,due+1),/No dose was recorded/);
  await run(1);
  assert.equal(calls.length,0);
  await run(2,30*minute);
  await run(3,30*minute);
  assert.equal(calls.length,1);
});

test('failed activation, forged jobs, cancellation and revoked enrollment leave pending checks inert',async()=>{
  const {store,add,panel,run,queue,jobs,texts,calls}=setup();
  await assert.rejects(add({confirm:'0000'}));
  const {items:[item]}=await add();
  await assert.rejects(add(),/overlap/);
  await deliverCheckin(config,assert.fail,{...jobs[0].job,due:now});
  await panel('checkin-remove',{id:item.id});
  await run(0);
  await run(1);
  await add({daily:false});
  await run(2);
  await store.put('texts',{...enrolled,at:77},1);
  await run(3);
  assert.equal(calls.length,0);
  assert.equal(texts.length,1);
  queue.send=async()=>{throw Error('network');};
  await assert.rejects(add({time:'14:00'}),/No check-in/);
  assert.equal((await panel('checkin-list')).items.length,1);
});

test('late text gets its full grace period, and dashboard acknowledgment stops the deferred call',async()=>{
  const {run,panel,jobs,calls,add}=setup();
  const {items:[item]}=await add({daily:false});
  await run(0,minute);
  await run(1);
  assert.equal(jobs[2].opts.delaySeconds,60);
  const due=jobs[0].job.due;
  await panel('checkin-ack',{id:item.id,due},due+10*minute+100);
  await run(2,40*minute);
  assert.deepEqual(calls,[]);
});
