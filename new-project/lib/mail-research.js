import { createHmac, randomUUID } from 'node:crypto';
import { QueueClient } from '@vercel/queue';
import { change, matches } from './private.js';
import { smsScope } from './projects.js';
import { gmailTextPermission } from './mail-alerts.js';
import { smsSearch } from './mail.js';
import { gmailViewName } from './mail-search.js';
import { safeRow, secretTopic } from './office.js';
import { inspectPage, validateAddress } from './mail-inspection.js';
import { candidateList } from './mail-candidates.js';
import { reviewTask, modelUsage } from './assistant.js';
import { supported } from './sms-task.js';
import { trace, failureKind } from './mail-diagnostics.js';

const key = 'gmail_research';
const maxPages = 20, batch = 5, lifetime = 1800;
const running = item => item?.status === 'running' && item.expires > Date.now();
const proof = (config,id,tick) => createHmac('sha256',config.signing)
  .update('gmail-research|' + id + '|' + tick).digest('hex');

async function enqueue(config, item, queue, delaySeconds) {
  const {id,tick} = item;
  const signature = proof(config,id,tick);
  await (queue || new QueueClient()).send('aegis-wake',{kind:'gmail-research',id,tick,proof:signature},
    {delaySeconds,retentionSeconds:lifetime,idempotencyKey:signature});
}

function update(store, item, next, ttl = lifetime) {
  return change(store,key,old => old?.id === item.id && old.tick === item.tick && old.status === item.status && next,ttl);
}

function summary(item, status) {
  const {id, tick, pages, checked, missing, skipped, view, expires} = item;
  return {id,tick,pages,checked,missing,skipped,view,expires,status};
}

export async function researchStatus(store) {
  const {data} = await store.get(key);
  if (!data) return {status:'idle'};
  const {status,view,pages,checked,missing,skipped,delivery} = data;
  return {status:status === 'running' && !running(data) ? 'expired' : status,view,pages,checked,missing,skipped,delivery};
}

export async function controlResearch(store, action) {
  if (action === 'cancel' || action === 'forget') {
    const stopped = await change(store,key,old => old && (action === 'forget' ? {status:'idle'} :
      running(old) && summary(old,'canceled')),900);
    if (stopped) {
      await trace(store,'search','canceled');
      return 'Canceled the background Gmail search.';
    }
  }
  const item = await researchStatus(store);
  if (item.status === 'idle') return 'There’s no recent background Gmail search.';
  return 'Gmail · ' + gmailViewName(item.view) + ' · ' + item.status + '. ' +
    item.checked + ' checked, ' + item.missing + ' unavailable, ' + item.skipped + ' protected.' +
    (item.delivery ? ' Result text ' + item.delivery + '.' : '');
}

export async function startResearch(config, store, request, queue) {
  const {spec,scope,enrollment,mailbox,cursor,road,auto} = request;
  const permission = await gmailTextPermission(config,store);
  if (permission.link !== mailbox || permission.enrollment !== enrollment) return 'Gmail or texting changed. Please start a new search.';
  const item = {id:randomUUID(), ...permission, scope, spec, road, cursor, view:spec.gmailView,
    status:'running', tick:0, pages:0, checked:request.checked || 0, missing:request.missing || 0,
    shortened:!!request.shortened, skipped:0, retries:0, seen:request.seen || [], best:request.best || [],
    expires:Date.now()+lifetime*1000};
  if (!await change(store,key,old => !running(old) && old?.status !== 'sending' && item,lifetime)) {
    if (auto) return;
    return 'A Gmail search is already in progress. I kept that search running. You can ask for its status or cancel it.';
  }
  try {
    await enqueue(config,item,queue,4);
  } catch {
    await update(store,item,summary(item,'failed'),900);
    await trace(store,'queue','failed');
    if (auto) return;
    return 'I couldn’t queue the Gmail search. No results verified.';
  }
  // Preserve the interactive cursor on queue rejection. A more recent
  // lookup replaces this slot and takes priority over background results.
  try {
    await change(store,'office_inbox',() => ({research:item.id,enrollment,scope,link:mailbox,
      at:Date.now(),rows:[],search:spec,folder:spec.folder,next:{}}),900);
  } catch { await trace(store,'lookup','failed'); }
  await trace(store,'queue','queued',{view:item.view,senders:spec.senders?.length || 0,attachments:!!spec.files});
  return 'I’m checking ' + gmailViewName(item.view) + (cursor ? ' from the next page' : '') +
    ' in the background. I’ll text you the result. Up to 100 messages or 30 minutes.';
}

async function authorized(config, store, item) {
  try {
    await gmailTextPermission(config,store,item);
    if ((await smsScope(store,config,item.enrollment)).key !== item.scope) return false;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
  const current = (await store.get(key)).data;
  return current?.id === item.id && current.tick === item.tick && current.status === item.status && item.expires > Date.now();
}

function resultText(item, status, answer) {
  const header = gmailViewName(item.view) + ' · ' + item.checked + ' checked' +
    (item.missing ? ' · ' + item.missing + ' unavailable' : '') + (item.skipped ? ' · ' + item.skipped + ' protected' : '');
  const result = answer || (item.best.length ? 'Possible matches\n' + candidateList(item.best) :
    status === 'finished' && !item.missing && !item.skipped && !item.checked ? 'No matches for these filters.' : 'I couldn’t verify a match.');
  return [header, result, status === 'limit' && 'I hit the search limit. More results remain.',
    status === 'failed' && 'The search stopped early. Results are incomplete.',
    item.reviewFailed && 'I couldn’t review every batch.', item.shortened && 'Long emails were excerpted.',
    item.hasFiles && 'I checked filenames only.', item.fallback && 'Reviewed with ' + item.fallback + '.', item.broader && 'I also tried fewer keywords.'].filter(Boolean).join('\n');
}

async function finish(config, store, original, item, status, answer) {
  const claim = await update(store,original,{...summary(item,'sending'),delivery:'unconfirmed'},900);
  if (!claim) return;
  if (!await authorized(config,store,{...item,status:'sending'})) {
    await update(store,claim,summary(item,'canceled'),900);
    return;
  }
  let body = resultText(item,status,answer);
  if (answer || item.best.length || item.cursor) {
    const saved = await change(store,'office_inbox',old => old?.research === item.id && {
      ...old,at:Date.now(),rows:answer ? [] : item.best.map(b=>b.row),listed:!answer,search:item.spec,
      backgroundResult:answer || undefined,
      next:item.cursor ? {gmail:item.cursor} : {},seen:item.seen.slice(-96),
      progress:{pages:item.pages,checked:item.checked,found:item.checked}
    },900).catch(() => null);
    if (!saved) body = body.replace(/^\d+\. /gm,'• ');
  }
  // This is a one-way claim. An ambiguous Twilio timeout must never cause
  // another paid text, even after a duplicate queue delivery.
  let delivery = 'unconfirmed';
  if (await authorized(config,store,{...item,status:'sending'})) {
    try {
      const message = await store.client.messages.create({messagingServiceSid:item.service,from:config.from,to:config.owner,body});
      if (message.sid && !['failed','undelivered','canceled'].includes(message.status)) delivery = 'accepted';
    } catch { /* Report uncertainty without leaking provider data. */ }
  }
  await update(store,claim,{...summary(item,status),delivery},900);
  await trace(store,'search',status,{background:true,view:item.view,checked:item.checked,unavailable:item.missing,more:!!item.cursor});
  await trace(store,'sms',delivery,{background:true});
}

async function review(item, messages) {
  const {spec} = item;
  if (!messages.length || (!spec.question && !spec.address)) return;
  const question = spec.question || 'Find the business street address for ' + spec.query;
  const step = await reviewTask({question,ownerRequest:question,messages,observations:[],remainingChecks:[],
    attempts:[{query:spec.query,period:spec.period,view:item.view,files:spec.files,found:messages.length,more:!!item.cursor}],
    streetAddress:!!spec.address,canPage:!!item.cursor,canRevise:false});
  if (step.action !== 'answer' || !step.answer.trim() || secretTopic.test(step.answer) || !supported(step,messages,[])) return;
  const plain = step.answer.replace(/https?:\/\/\S+/gi,'[link omitted]').replace(/\s+/g,' ').trim();
  return spec.address ? validateAddress(plain,messages,item.road) : plain;
}

export async function deliverResearch(config, open, job, queue) {
  if (job?.kind !== 'gmail-research' || typeof job.id !== 'string' || !Number.isSafeInteger(job.tick) ||
      typeof job.proof !== 'string' || !matches(job.proof,proof(config,job.id,job.tick))) return;
  const store = await open();
  const {data:old} = await store.get(key);
  if (old?.id !== job.id || old.tick !== job.tick || old.status !== 'running') return;
  async function stop() {
    const status = running(old) ? 'canceled' : 'expired';
    if (await update(store,old,summary(old,status),900)) await trace(store,'search',status);
  }
  if (!await authorized(config,store,old)) return stop();
  const item = structuredClone(old);
  const {spec} = item;
  if (item.cursor?.withoutFiles) { spec.files = 'without'; item.cursor = undefined; }
  let stage = 'headers', answer;
  try {
    const page = await smsSearch(config,store,'gmail',spec,batch,item.cursor);
    if (page.link !== item.link || !await authorized(config,store,old)) return stop();
    const seen = new Set(item.seen);
    const rows = [];
    for (const row of page.messages) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push({...safeRow(row),exactSender:row.exactSender,name:'gmail',link:item.link});
    }
    stage = 'bodies';
    const result = await inspectPage(config,store,spec,rows);
    if (page.headerError) await trace(store,'headers',failureKind(page.headerError),{background:true,page:item.pages+1,unavailable:page.missingHeaders});
    if (result.bodyError) await trace(store,'bodies',failureKind(result.bodyError),{background:true,page:item.pages+1,unavailable:result.failed});
    if (!await authorized(config,store,old)) return stop();
    const transient = error => error && ['incomplete','timeout','rate-limited'].includes(failureKind(error));
    if (old.retries < 2 && !result.messages.length && (transient(page.headerError) || transient(result.bodyError))) {
      await trace(store,'worker','retry',{background:true,page:item.pages+1});
      return advance({...old,retries:old.retries+1},10*(old.retries+1));
    }
    item.pages++;
    item.seen = [...seen];
    item.cursor = page.next || (spec.files === 'prefer' ? {withoutFiles:true} : undefined);
    item.broader ||= page.broad;
    item.checked += result.messages.length;
    item.missing += page.missingHeaders + result.failed;
    item.skipped += result.protectedCount;
    item.shortened ||= result.truncated;
    item.hasFiles ||= result.candidates.some(c => c.files.length);
    item.best = [...item.best,...result.candidates.map(c=>({...c,files:c.files.slice(0,1).map(f=>f.slice(0,75))}))]
      .sort((a,b) => Number(b.row.exactSender === true)-Number(a.row.exactSender === true) ||
        Number(b.topicMatch)-Number(a.topicMatch) || b.score-a.score).slice(0,3);
    await trace(store,'worker',page.missingHeaders || result.failed ? 'partial' : 'ready',{
      background:true,view:item.view,page:item.pages,checked:result.messages.length,more:!!item.cursor,
      unavailable:page.missingHeaders+result.failed,protectedCount:result.protectedCount,shortened:result.truncated,broader:!!page.broad});
    stage = 'review';
    const usage = {};
    answer = await modelUsage.run(usage,() => review(item,result.messages));
    item.fallback ||= usage.fallback;
  } catch (error) {
    const reason = failureKind(error);
    await trace(store,stage,reason,{page:old.pages+1,background:true});
    if (old.retries < 2 && !['denied','disconnected','stalled'].includes(reason)) {
      return advance({...old,retries:old.retries+1},10*(old.retries+1));
    }
    if (stage !== 'review') return finish(config,store,old,old,'failed');
    item.reviewFailed = true;
  }
  if (!await authorized(config,store,old)) return stop();
  if (answer) return finish(config,store,old,item,'answered',answer);
  if (!item.cursor) return finish(config,store,old,item,'finished');
  if (item.pages >= maxPages || Buffer.byteLength(JSON.stringify(item)) > 10500) return finish(config,store,old,item,'limit');
  return advance(item,1);

  async function advance(state, delay) {
    const next = await update(store,old,{...state,tick:old.tick+1},
      Math.max(60,Math.ceil((old.expires-Date.now())/1000)));
    if (!next) return;
    try { await enqueue(config,next,queue,delay); }
    catch {
      await trace(store,'queue','failed',{background:true});
      return finish(config,store,next,next,'failed');
    }
  }
}
