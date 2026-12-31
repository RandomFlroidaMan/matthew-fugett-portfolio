import { createHmac, randomUUID } from 'node:crypto';
import { QueueClient } from '@vercel/queue';
import { change, matches } from './private.js';
import { dueTime } from './reminders.js';

const key='owner_checkins', minute=60000;
const owner=(data,c)=>data?.enabled && data.owner===c.owner && !!data.service && Number.isFinite(data.at);
const bound=(data,c,item)=>owner(data,c) && item.service===data.service && item.at===data.at;
const enabled=async(store,c,item)=>bound((await store.get('texts')).data,c,item);
const sign=(c,id,due,stage)=>createHmac('sha256',c.signing).update(JSON.stringify(['checkin',id,due,stage])).digest('hex');

function nextTime(item,now) {
  const timeZone=item.city==='Pensacola'?'America/Chicago':'America/New_York';
  const today=new Date(now).toLocaleDateString('sv-SE',{timeZone});
  for(let n=0;n<=2;n++) {
    const date=new Date(Date.parse(today)+n*86400000).toISOString().slice(0,10);
    const ms=dueTime({...item,localTime:date+'T'+item.time,delayMinutes:0},now);
    if (!ms && item.daily) continue;
    if (!ms) throw new RangeError('That time changes with daylight saving. Choose a different clock time.');
    if (ms>now) return ms;
  }
  throw new RangeError('Check the reminder time.');
}

async function enqueue(c,queue,item,due,now) {
  const client=queue || new QueueClient();
  await Promise.all(['text','call'].map(stage=>{
    const proof=sign(c,item.id,due,stage);
    const delaySeconds=Math.ceil((due-now)/1000)+(stage==='call'?item.wait*60:0);
    return client.send('aegis-wake',{kind:'checkin',stage,id:item.id,due,proof},
      {idempotencyKey:proof,delaySeconds,retentionSeconds:delaySeconds+1800});
  }));
}

const items=data=>data?.items || [];
function view(data,c,texts,now) {
  return {enrolled:!!owner(texts,c), suffix:c.owner.slice(-4), items:items(data).map(item=>{
    const {id,time,city,wait,next,last,daily}=item;
    const active=bound(texts,c,item);
    const status=!active?'Text enrollment changed. Remove and add again.':
      next && now>next+2*minute?'Text check overdue. Check the schedule.':
      last?.reply?'Acknowledged. No dose recorded.':
      last?.call==='accepted'?'Backup call requested.':
      last?.call?'Backup call unconfirmed.':
      last?.sms==='late'?'Late check skipped.':
      last && now>last.due+(wait+2)*minute?'No response. Backup call unverified.':
      last?.sms==='accepted'?'Text requested. Waiting for your reply.':
      last?'Text unconfirmed. Backup call pending.':'Scheduled';
    return {id,time,city,wait,next,daily,status,lastDue:last?.due,
      pending:!!(active && last && !last.reply && !last.call && last.sms!=='late' && now<=last.due+(wait+2)*minute)};
  })};
}

export async function checkinPanel(body,c,store,queue,now=Date.now()) {
  const texts=(await store.get('texts')).data;
  const read=async()=>view((await store.get(key)).data,c,texts,now);
  if (body.action==='checkin-list') return read();
  if (body.action==='checkin-remove') {
    if (typeof body.id!=='string') throw new RangeError('Choose a check-in.');
    await change(store,key,d=>items(d).some(i=>i.id===body.id) && {items:items(d).filter(i=>i.id!==body.id)});
    return read();
  }
  if (body.action==='checkin-ack') {
    if (typeof body.id!=='string' || !Number.isSafeInteger(body.due) || !await acknowledge(store,c,texts,now,body.id,body.due)) throw new RangeError('That check-in is no longer pending. Refresh its status.');
    return read();
  }
  if (body.action!=='checkin-add' || !owner(texts,c)) throw new RangeError('Enable owner texting before scheduling check-ins.');
  if (body.confirm!==c.owner.slice(-4) || ![5,10,15,30].includes(body.wait) ||
      !['Tampa','Pensacola'].includes(body.city) || typeof body.time!=='string' ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time) || typeof body.daily!=='boolean') {
    throw new RangeError('Choose a time, city and call delay and confirm the enrolled phone.');
  }
  const item={id:randomUUID(),time:body.time,city:body.city,wait:body.wait,daily:body.daily,at:texts.at,service:texts.service};
  item.next=nextTime(item,now);
  if (item.next-now<minute) throw new RangeError('Choose a time at least one minute ahead.');
  const {data,revision}=await store.get(key);
  const keep=items(data).filter(i=>i.next || i.last?.due>now-(i.wait+2)*minute);
  if (keep.length>=6) throw new RangeError('Remove a check-in first. Six are supported.');
  // Keep the reply windows for daily reminders separate, also across midnight.
  for(const i of keep) {
    const diff=Math.abs((i.next || i.last.due)-item.next)%86400000;
    if (Math.min(diff,86400000-diff)<(Math.max(i.wait,item.wait)+3)*minute) {
      throw new RangeError('This overlaps another check-in. Leave room for the backup call.');
    }
  }
  try { await enqueue(c,queue,item,item.next,now); }
  catch { throw new RangeError('Could not queue both alerts. No check-in added.'); }
  if (!await enabled(store,c,item)) throw new RangeError('Text enrollment changed. Nothing added.');
  await store.put(key,{items:[...keep,item]},revision);
  const result=await read();
  if (!result.items.some(i=>i.id===item.id)) throw new RangeError('Couldn’t verify the check-in. Refresh before retrying.');
  return result;
}

async function patch(store,id,update) {
  return change(store,key,d=>{
    const item=items(d).find(i=>i.id===id);
    const next=item && update(item);
    if (next) return {items:items(d).map(i=>i===item?next:i)};
  });
}

async function acknowledge(store,c,texts,now,id,due) {
  return change(store,key,d=>{
    const open=items(d).filter(i=>bound(texts,c,i) && i.last && !i.last.reply && !i.last.call &&
      i.last.sms!=='late' && i.last.due<=now && now<=i.last.due+(i.wait+2)*minute &&
      (id===undefined || (i.id===id && i.last.due===due)));
    if (open.length!==1) return;
    return {items:items(d).map(i=>i===open[0]?{...i,last:{...i.last,reply:now}}:i)};
  });
}

// Keep short check-in replies out of the model, project memory and the slow
// conversation queue. Only the acknowledgment time is saved.
export async function checkinReply(text,store,c,texts,now) {
  if (!/^(?:ok(?:ay)?|got it|received|acknowledged|checked in|done|(?:i )?(?:took (?:it|them|my meds)|already took it)|taken|skip(?:ped)?|unsure|not sure|i['’]?m not sure)[.! ]*$/i.test(text)) return;
  if (await acknowledge(store,c,texts,now)) return 'Check-in received. Backup call stopped. No dose was recorded.';
}

export async function deliverCheckin(c,open,job,now=Date.now(),queue) {
  const {id,due,stage,proof}=job;
  if (job.kind!=='checkin'||typeof id!=='string'||!Number.isSafeInteger(due)||!['text','call'].includes(stage)||
      typeof proof!=='string'||!matches(proof,sign(c,id,due,stage))) return;
  const store=await open();
  const read=async()=>items((await store.get(key)).data).find(i=>i.id===id);
  const item=await read();
  if (!item || !await enabled(store,c,item)) return;
  if (stage==='text') {
    if (item.next!==due) return;
    if (now<due) throw new Error('Early check-in');
    const late=now>due+2*minute;
    const claim=await patch(store,id,i=>i.next===due && i.last?.due!==due &&
      {...i,last:{due,attempted:now,sms:late?'late':'unconfirmed'}});
    if (claim && !late && (await read())?.last?.due===due && await enabled(store,c,item)) {
      try {
        const msg=await store.client.messages.create({from:c.from,to:c.owner,messagingServiceSid:item.service,
          body:'Time for your private check-in. Reply OK or Got it within '+item.wait+' minutes to stop one backup call. Check your own record before taking any action.'});
        if(msg.sid && !['undelivered','failed','canceled'].includes(msg.status)) {
          await patch(store,id,i=>i.last?.due===due && {...i,last:{...i.last,sms:'accepted'}});
        }
      } catch { /* One attempt only, even on an ambiguous provider timeout. */ }
    }
    // A retry can repair tomorrow's queue without sending today's SMS again.
    const next=item.daily?nextTime(item,Math.max(now,due)+minute):null;
    if(next) await enqueue(c,queue,item,next,now);
    await patch(store,id,i=>i.next===due && {...i,next});
    return;
  }
  const when=due+item.wait*minute;
  if(now<when) throw new Error('Early backup call');
  if(now>when+2*minute) return;
  if(item.last?.due!==due || item.last.reply || item.last.call || item.last.sms==='late') return;
  // Give a late text its full response window, even with a pre-queued call.
  const remaining=item.last.attempted+item.wait*minute-now;
  if (remaining>0) {
    const delaySeconds=Math.ceil(remaining/1000);
    await (queue || new QueueClient()).send('aegis-wake',job,
      {delaySeconds,retentionSeconds:delaySeconds+600,idempotencyKey:proof+'-grace'});
    return;
  }
  const claimed=await patch(store,id,i=>i.last?.due===due && i.last.sms!=='late' && !i.last.reply && !i.last.call &&
    {...i,last:{...i.last,call:'unconfirmed'}});
  if(!claimed || (await read())?.last?.due!==due || !await enabled(store,c,item)) return;
  let call;
  try {
    call=await store.client.calls.create({from:c.from,to:c.owner,record:false,timeout:25,timeLimit:45,
      twiml:'<Response><Say voice="Google.en-US-Neural2-F">This is Aegis. Your scheduled check-in is still open. Please check your own record. This is a reminder only.</Say><Hangup/></Response>'});
  } catch { return; }
  if(call.sid) await patch(store,id,i=>i.last?.due===due && {...i,last:{...i.last,call:'accepted'}});
}
