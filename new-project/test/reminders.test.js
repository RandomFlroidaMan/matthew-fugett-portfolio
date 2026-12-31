import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { directReminder, reminderRequest, smsReminder } from '../lib/reminders.js';
import { handleOwnerTools } from '../lib/voice-tools.js';
import { manage } from '../api/desk.js';
import { deliver } from '../lib/wake.js';
const config = {signing:'test',owner:'+12025550100',from:'+12025550101'};
const task = 'get a toothbrush for Quinn';
const input = {operation:'schedule',note:task,delayMinutes:15,localTime:'',city:'Tampa'};
const base = Date.parse('2026-12-26T21:32:00Z');
function fixture() {
  const docs = new Map(), jobs = [], calls = [];
  const store = {
    async get(k) { return structuredClone(docs.get(k) || {data:null}); },
    async put(k,data,revision) {
      if (docs.get(k)?.revision !== revision) throw Object.assign(new Error('conflict'),{status:412});
      docs.set(k,{data:structuredClone(data),revision:(revision||0)+1});
    },
    client:{calls:{async create(body){ calls.push(body); }}}
  };
  const queue = {async send(topic,job,opts){assert.equal(topic,'aegis-wake'); jobs.push({job,opts});}};
  const run = (request,opts) => reminderRequest(request,config,store,{queue,clock:()=>base,...opts});
  return {store,queue,run,jobs,calls};
}

test('the toothbrush request creates exactly one owner call, no wake prompt, no text in queued data',async()=>{
  const {store,run,jobs,calls}=fixture();
  const text='Can you call me in 15 minutes and remind me to get a toothbrush for Quinn?';
  assert.deepEqual(directReminder(text),input);
  assert.match(await run(input),/4:47 PM EST.*toothbrush/);
  assert.match(await run(input),/Already scheduled/);
  assert.equal(jobs.length,1);
  const [{job,opts}]=jobs;
  assert.equal(opts.delaySeconds,900);
  assert.doesNotMatch(JSON.stringify(jobs),/Quinn|202555/);
  await deliver(config,store,{...job,due:base},base);
  await deliver(config,store,{...job,proof:'forged'},job.due);
  await assert.rejects(deliver(config,store,job,base),/Early/);
  assert.equal(calls.length,0);
  await Promise.all([deliver(config,store,job,job.due),deliver(config,store,job,job.due)]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].to,config.owner);
  assert.equal(calls[0].from,config.from);
  assert.equal(calls[0].record,false);
  assert.match(calls[0].twiml,/Say.*get a toothbrush for Quinn.*Hangup/);
  assert.doesNotMatch(calls[0].twiml,/Gather|Record|Play|awake/);
  assert.equal((await store.get('morning')).data,null);
  assert.match(await run({operation:'list'}),/No pending/);
});

test('voice completion schedules, reports the verified result and allows a text cancellation',async()=>{
  const {store,queue,jobs,calls}=fixture();
  const control=Object.assign(new EventEmitter(),{socket:new EventEmitter(),send(event){this.emit('sent',event);}});
  const closed=handleOwnerTools(control,config,async()=>store,queue);
  const call = {status:'completed',type:'function_call',call_id:'c1',name:'reminder_call',arguments:JSON.stringify(input)};
  const turn=status=>control.emit('response.done',{response:{status,output:[call]}});
  turn('cancelled');
  assert.equal(jobs.length,0);
  const next=once(control,'sent');
  turn('completed'); turn('completed');
  const [event]=await next;
  assert.equal(event.item.type,'function_call_output');
  assert.equal(event.item.call_id,'c1');
  assert.match(event.item.output,/scheduled.*Quinn/);
  control.socket.emit('close');
  await closed;
  assert.equal(jobs.length,1);
  const cancel=smsReminder({operation:'cancel',note:'toothbrush'},'Cancel the toothbrush reminder');
  assert.match(await reminderRequest(cancel,config,store),/Canceled/);
  await deliver(config,store,jobs[0].job,jobs[0].job.due);
  assert.equal(calls.length,0);
});

test('only verified activations can dial, no activation after revoked enrollment or queue error',async()=>{
  const {run,queue,store,jobs,calls}=fixture();
  let checks=0;
  assert.equal(await run(input,{enrolled:async()=>++checks===1}),undefined);
  await deliver(config,store,jobs[0].job,jobs[0].job.due);
  assert.equal(calls.length,0);
  queue.send=async()=>{throw new Error('private');};
  assert.match(await run(input),/No reminder was added/);
  assert.equal((await store.get('reminders')).data,null);
});

test('Tampa and Pensacola clocks, limits, task ambiguity, dashboard and cancelled jobs',async()=>{
  const {run,store,jobs,calls}=fixture();
  const when = {...input,delayMinutes:0,localTime:'2026-12-26T17:00'};
  assert.match(await run(when),/5:00 PM EST/);
  assert.match(await run({...when,city:'Pensacola'}),/5:00 PM CST/);
  assert.equal(jobs[1].job.due-jobs[0].job.due,3600000);
  assert.match(await run({...input,delayMinutes:3000000}),/No call scheduled/);
  assert.match(await run({...when,localTime:'2026-12-26T16:00'}),/No call scheduled/);
  assert.match(await run({operation:'cancel',note:'toothbrush'}),/Which/);
  const list=await manage({action:'reminder-list'},config,store,null,base);
  assert.equal(list.items.length,2);
  const result=await manage({action:'reminder-cancel',id:list.items[1].id},config,store,null,base);
  assert.equal(result.items.length,1);
  await deliver(config,store,jobs[1].job,jobs[1].job.due);
  await deliver(config,store,jobs[0].job,jobs[0].job.due+121000);
  assert.equal(calls.length,0);
});

test('reminder speech escapes markup and an uncertain Twilio response never triggers a retry', async t=>{
  const {store,run,jobs,calls}=fixture();
  t.mock.method(console,'warn',()=>{});
  store.client.calls.create=async body=>{ calls.push(body); throw new Error('timeout'); };
  await run({...input,note:'milk & <Dial>another number</Dial>'});
  const [{job}]=jobs;
  await deliver(config,store,job,job.due);
  await deliver(config,store,job,job.due);
  assert.equal(calls.length,1);
  assert.doesNotMatch(calls[0].twiml,/<Dial>/);
  assert.match(calls[0].twiml,/&lt;Dial&gt;/);
  assert.equal(smsReminder(input,'Read my email'),undefined);
  assert.equal(smsReminder(input,'Remind me to go to the dentist'),undefined);
  assert.equal(smsReminder(input,'Do not call me to get a toothbrush for Quinn'),undefined);
});

test('an appointment years away uses bounded signed checkpoints and one final call', async()=>{
  const {store,queue,run,jobs,calls}=fixture();
  const due=Date.parse('2030-07-03T17:00Z');
  const request={...input,localTime:'2030-07-03T13:00',delayMinutes:0};
  assert.match(await run(request),/2030.*1:00 PM EDT/);
  assert.match(await run(request),/Already scheduled/);
  assert.equal(jobs.length,1);
  await deliver(config,store,{...jobs[0].job,checkpoint:1},base,queue);
  assert.equal(jobs.length,1);
  let clock=base;
  for(let index=0;index<jobs.length;index++) {
    const {job,opts}=jobs[index];
    assert.ok(index<300);
    assert.ok(opts.retentionSeconds<=604800 && opts.delaySeconds<=6*86400);
    clock+=opts.delaySeconds*1000;
    assert.equal(calls.length,0);
    assert.equal(clock,job.checkpoint??due);
    assert.doesNotMatch(JSON.stringify(job),/toothbrush|Quinn/);
    await deliver(config,store,job,clock,queue);
    await deliver(config,store,job,clock,queue);
  }
  assert.equal(clock,due);
  assert.equal(calls.length,1);
  assert.deepEqual((await store.get('future_calls')).data.items,[]);
});

test('long and short calls coexist and cancellation during a checkpoint stops remaining work',async()=>{
  const {store,queue,run,jobs,calls}=fixture();
  await run({...input,delayMinutes:10080});
  await run({...input,note:'short reminder'});
  const list=await manage({action:'reminder-list'},config,store,null,base);
  assert.equal(list.items.length,2);
  await deliver(config,store,jobs[1].job,jobs[1].job.due);
  const checkpoint=jobs[0].job;
  await deliver(config,store,checkpoint,checkpoint.checkpoint,queue);
  assert.equal(jobs.length,3);
  await manage({action:'reminder-cancel',id:checkpoint.id},config,store,null,checkpoint.checkpoint);
  await deliver(config,store,jobs[2].job,checkpoint.due);
  assert.equal(calls.length,1);
});

test('Apple Calendar export has a private 3:30 PM event and 1 PM display alert, with no calls or invitations',async()=>{
  const {store,queue,jobs,calls}=fixture();
  const {file}=await manage({action:'appointment-file',city:'Tampa',call:'2027-01-07T13:00',event:'2027-01-07T15:30'},config,store,queue,base);
  assert.match(file,/DTSTART:20270107T203000Z\r\nDTEND:20270107T210000Z/);
  assert.match(file,/TRIGGER:-PT150M/);
  assert.match(file,/CLASS:PRIVATE/);
  assert.doesNotMatch(file,/ATTENDEE|ORGANIZER/);
  assert.deepEqual([...jobs,...calls],[]);
});
