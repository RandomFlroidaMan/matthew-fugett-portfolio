import { createHmac, randomUUID } from 'node:crypto';
import { QueueClient } from '@vercel/queue';
import { change, matches } from './private.js';
import { verifySmsMail } from './mail.js';
import { inspectLine } from './texting.js';

const key = 'watchdog', minute = 60000, interval = 5 * minute;
const signature = (config,id,tick) => createHmac('sha256',config.signing)
  .update(JSON.stringify(['watchdog',id,tick])).digest('hex');
const enrolled = (texts,config) => texts?.enabled && texts.owner === config.owner && texts.service && Number.isFinite(texts.at);
const bound = (texts,config,state) => enrolled(texts,config) && texts.at === state.enrollment && texts.service === state.service;
const stale = (state,now) => !!state?.enabled && now - (state.checked || state.started) > 12 * minute;
const issue = result => ['failed','overdue','unverified','stalled','unconfirmed','late'].includes(result);
const names = { alarm:'Wake-up call', reminders:'Reminder calls', checkins:'Private check-ins', searches:'Gmail search', watches:'Gmail alerts',
  texts:'Text enrollment', replies:'SMS replies', routing:'Twilio inbound routing', gmail:'Gmail access',
  ai:'OpenAI access', worker:'Watchdog' };
const format = checks => Object.entries(checks).map(([id,state]) => ({label:names[id],state,issue:issue(state)}));

async function publish(config, queue, id, tick, delaySeconds) {
  const proof = signature(config,id,tick);
  await (queue || new QueueClient()).send('aegis-health',{kind:'watchdog',id,tick,proof},
    {delaySeconds,retentionSeconds:3600,idempotencyKey:proof});
}

async function modelAccess() {
  const token = process.env.OPENAI_API_KEY?.trim();
  if (!token) return 'unverified';
  const project = process.env.OPENAI_PROJECT_ID?.trim();
  const response = await fetch('https://api.openai.com/v1/models',{
    redirect:'error',cache:'no-store',signal:AbortSignal.timeout(6500),
    headers:{Authorization:'Bearer ' + token,...(project && {'OpenAI-Project':project})}
  });
  if (!response.ok) return 'unverified';
  const {data} = await response.json();
  const pinned = process.env.OPENAI_TEXT_MODEL?.trim();
  return Array.isArray(data) && data.some(m=>pinned ? m.id === pinned : m.id?.startsWith('gpt-')) ? 'ready' : 'unverified';
}

async function probe(fn) {
  try { return await fn(); } catch { return 'unverified'; }
}

async function wakeState(store,alarm,now) {
  if (!alarm || alarm.status === 'off') return 'off';
  const recent = alarm.starts?.filter(start=>start<=now && start>now-60*minute).at(-1);
  if (!recent) return alarm.starts?.some(start=>start>now) ? 'scheduled' : 'off';
  if (alarm.start === recent && alarm.status === 'awake') return 'awake';
  if (alarm.start !== recent || alarm.status === 'scheduled') return now-recent>2*minute ? 'overdue' : 'due';
  if (['failed','missed'].includes(alarm.status)) return 'failed';
  if (alarm.status === 'dialing' && now-alarm.claimedAt>2*minute) return 'stalled';
  if (now > recent + ((alarm.count-1)*alarm.spacing+2)*minute) return 'unconfirmed';
  if (now > recent + (alarm.attempt*alarm.spacing+2)*minute) return 'overdue';
  if (alarm.status === 'requested' && alarm.sid) {
    const call = await store.client.calls(alarm.sid).fetch();
    if (['failed','canceled'].includes(call.status)) return 'failed';
  }
  return 'in progress';
}

// No provider content is retained. Check account connectivity less often than
// the queue. A missing optional integration is not an outage.
async function inspect(config,store,state,now) {
  const [alarm,reminders,search,watches,texts,logs,grant,distant,checkins] = await Promise.all(
    ['morning','reminders','gmail_research','gmail_alerts','texts','mail_diagnostics','mail_gmail','future_calls','owner_checkins'].map(async name=>(await store.get(name)).data));
  const active = watches?.items?.filter(i=>i.status==='watching' && i.expires>now) || [];
  const lastSms = logs?.events?.findLast(e=>e.stage==='sms' && now-e.at<30*minute);
  // A stalled research record can disappear when its TTL runs out.
  // Watch progress while it exists, without copying the query or matches.
  const research = ['running','sending'].includes(search?.status) ?
    {id:search.id,tick:search.tick,since:state?.research?.id===search.id && state?.research?.tick===search.tick ?
      state?.research?.since ?? now : now} : null;
  const current=(checkins?.items || []).filter(i=>enrolled(texts,config) && i.at===texts.at && i.service===texts.service);
  const missed=i=>i.last && !i.last.reply && i.last.due>now-60*minute &&
    (i.last.sms==='late' || (now>i.last.due+(i.wait+2)*minute && i.last.call!=='accepted'));
  const checks = {
    checkins:current.some(i=>i.next && i.next<now-2*minute) ? 'stalled' :
      current.some(missed) ? 'unconfirmed' : current.some(i=>i.next || (i.last && i.last.due+(i.wait+2)*minute>now)) ? 'scheduled' : 'off',
    worker:state?.due && now-state.due>interval ? 'late' : 'ready',
    alarm:await probe(()=>wakeState(store,alarm,now)),
    reminders:distant?.items?.some(i=>i.checkpoint<i.due && i.checkpoint<now-15*minute && i.due>now) ? 'stalled' :
      [reminders,distant].some(d=>d?.items?.some(i=>i.due<now-2*minute && i.due>now-60*minute)) ? 'overdue' :
      distant?.items?.some(i=>i.due>=now) ? 'scheduled' :
      reminders?.items?.some(i=>i.due>=now) ? 'scheduled' : 'off',
    searches:research ? (now>search.expires || now-research.since>=10*minute ? 'stalled' : 'running') :
      search?.status==='failed' ? 'failed' : 'idle',
    watches:!active.length ? 'off' : active.some(i=>now-(i.checked || i.start)>15*minute) ? 'stalled' : 'running',
    texts:enrolled(texts,config) ? 'ready' : 'off',
    replies:!lastSms ? 'idle' : lastSms.outcome==='accepted' ? 'accepted' : 'unconfirmed'
  };
  let providersAt = state?.providersAt;
  if (!providersAt || now-providersAt>=30*minute) {
    const [routing,gmail,ai] = await Promise.all([
      !enrolled(texts,config) ? 'off' : probe(async()=>{
        const line = await inspectLine(store.client,config);
        return line.ready && line.service===texts.service ? 'ready' : 'unverified';
      }),
      !grant?.refresh ? 'off' : probe(async()=>{
        await verifySmsMail(config,store,'gmail');
        return 'ready';
      }),
      probe(modelAccess)
    ]);
    Object.assign(checks,{routing,gmail,ai});
    providersAt = now;
  } else {
    const {routing,gmail,ai} = state.checks;
    Object.assign(checks,{routing:checks.texts==='off'?'off':routing,gmail:grant?.refresh?gmail:'off',ai});
  }
  if (state?.expectedGmail && !grant?.refresh) checks.gmail='unverified';
  if (state?.expectedTexts && !enrolled(texts,config)) checks.texts='unverified';
  return {checks,providersAt,checked:now,research};
}

function view(state,now,texts,config) {
  const enabled = !!state?.enabled;
  return { enabled, stale:stale(state,now), alerts:!!(enabled && state.alerts && bound(texts,config,state)),
    checked:state?.checked, due:state?.due, providersAt:state?.providersAt,
    checks:format(state?.checks || {}), delivery:state?.delivery, alerted:state?.alerted };
}

export async function watchPanel(body,config,store,queue,now=Date.now()) {
  const texts = (await store.get('texts')).data;
  const {data:state,revision} = await store.get(key);
  switch (body.action) {
    case 'watch-read': return view(state,now,texts,config);
    case 'watch-check':
      return {...view(state,now,texts,config),sample:format((await inspect(config,store,{...state,providersAt:0,due:0},now)).checks)};
    case 'watch-stop':
      await change(store,key,()=>({enabled:false}));
      return {enabled:false,checks:[],alerts:false};
    case 'watch-token':
      if (!state?.enabled) throw new RangeError('Start monitoring first.');
      return {token:signature(config,state.id,'read')};
    case 'watch-start': {
      if (typeof body.alerts !== 'boolean') throw new RangeError('Choose whether to receive health alerts.');
      if (body.alerts && !enrolled(texts,config)) throw new RangeError('Enable texting first or choose dashboard only.');
      const next = {enabled:true,id:randomUUID(),tick:0,started:now,due:now+15000,alerts:body.alerts,
        expectedGmail:!!(await store.get('mail_gmail')).data?.refresh,expectedTexts:!!enrolled(texts,config),
        ...(body.alerts && {enrollment:texts.at,service:texts.service})};
      try { await publish(config,queue,next.id,0,15); }
      catch { throw new RangeError('Could not schedule monitoring. Previous settings are unchanged.'); }
      await store.put(key,next,revision);
      return view(next,now,texts,config);
    }
    default: throw new RangeError('Unknown monitoring action.');
  }
}

export async function healthCode(config,store,auth,now=Date.now()) {
  const state = (await store.get(key)).data;
  if (!state?.enabled || !matches(auth,'Bearer '+signature(config,state.id,'read'))) return 401;
  return !state.checked || stale(state,now) || Object.values(state.checks).some(issue) ? 503 : 204;
}

export async function deliverWatch(config,open,job,queue,now=Date.now()) {
  if (job?.kind!=='watchdog' || typeof job.id!=='string' || !Number.isSafeInteger(job.tick) ||
      typeof job.proof!=='string' || !matches(job.proof,signature(config,job.id,job.tick))) return;
  const store = await open();
  const current = s=>s?.enabled && s.id===job.id && s.tick===job.tick;
  const state = (await store.get(key)).data;
  if (!current(state)) return;
  const sample = await inspect(config,store,state,now);
  const problems = format(sample.checks).filter(row=>row.issue);
  const newWake = issue(sample.checks.alarm) && (!state.wakeAlert || now-state.wakeAlert>=60*minute);
  const notify = state.alerts && problems.length && (newWake ||
    ((!state.alerted || now-state.alerted>=60*minute) && problems.some(r=>!format(state.checks||{}).some(old=>old.issue && old.label===r.label))));
  const tick = state.tick+1;
  // Publish before committing the cursor. Queue retries use the same key.
  await publish(config,queue,state.id,tick,interval/1000);
  const next = await change(store,key,old=>current(old) && {...old,...sample,tick,due:now+interval,
    ...(notify && {alerted:now,delivery:'unconfirmed'}), ...(notify && newWake && {wakeAlert:now})});
  if (!next || !notify) return;
  const stillCurrent = s=>s?.enabled && s.alerts && s.id===next.id && s.tick===tick;
  if (!stillCurrent((await store.get(key)).data)) return;
  const texts = (await store.get('texts')).data;
  if (!bound(texts,config,state)) return;
  // Claim once. A network timeout may already have resulted in a paid SMS.
  let delivery = 'unconfirmed';
  try {
    const body = 'Health check · '+problems.map(r=>r.label+' '+r.state).join(', ')+'. '+
      (issue(sample.checks.alarm) ? 'Use your backup alarm. ' : '')+'Check the AEGIS dashboard.';
    const response = await store.client.messages.create({from:config.from,to:config.owner,messagingServiceSid:state.service,body});
    if (response.sid && !['failed','undelivered','canceled'].includes(response.status)) delivery='accepted';
  } catch { /* Keep the claim and surface uncertainty to the owner. */ }
  await change(store,key,old=>stillCurrent(old) && {...old,delivery});
}
