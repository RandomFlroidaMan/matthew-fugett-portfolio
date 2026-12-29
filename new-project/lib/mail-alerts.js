import { randomUUID, createHmac } from 'node:crypto';
import { QueueClient } from '@vercel/queue';
import { setTimeout as delay } from 'node:timers/promises';
import { queueReason } from './queue-errors.js';
import { change, matches } from './private.js';
import { connection, gmailAlertPage, officeConnection } from './mail.js';

const key = 'gmail_alerts';
const day = 86400000;
const ttl = 15 * 86400;
const recent = (data, now) => (data?.items || []).filter(i => now < i.start + ttl * 1000);
const interval = 300;
const caseFilterVersion = 1;
const words = s => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const clean = s => typeof s === 'string' ? s.trim().replace(/\s+/g, ' ') : '';
const active = (item, now) => item.status === 'watching' && item.expires > now;
const describe = item => [item.sender, item.caseId && 'case ' + item.caseId, item.topic].filter(Boolean).join(' · ');

function filters(input) {
  const sender = clean(input.sender).toLowerCase(), topic = clean(input.topic), caseId = clean(input.caseId);
  if (sender && (sender.length > 100 || !/^(?:[a-z0-9._%+-]+@)?(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(sender))) {
    throw new RangeError('Use a sender email address or domain like apple.com.');
  }
  if (caseId && !/^[a-z0-9][a-z0-9-]{2,47}$/i.test(caseId)) throw new RangeError('Use a case ID of 3–48 letters, digits or hyphens.');
  if (topic && (topic.length > 100 || !words(topic).length || words(topic).length > 12 || /[\p{Cc}\p{Cf}]/u.test(topic))) {
    throw new RangeError('Use up to 12 topic words, 100 characters total.');
  }
  if (!sender && !topic && !caseId) throw new RangeError('What sender, topic or case ID should I watch for?');
  return { sender, topic, caseId };
}

function query(item) {
  return ['after:' + (Math.floor(item.start / 1000) - 1), '-in:sent', item.sender && 'from:' + item.sender,
    item.caseId && '"' + item.caseId + '"', ...words(item.topic).map(w => '"' + w + '"')].filter(Boolean).join(' ');
}

// A support agent may keep the receipt subject or quote the original message.
// Classify only the new opening, while matching the ID against the full thread text.
function caseReceipt({auto,subject,text}) {
  if (auto || /^(?:automatic reply|case (?:created|confirmation|received))\b/i.test(subject)) return true;
  const opening = text.split(/(?:^|\n)\s*(?:>|On .+ wrote:|--+\s*Original Message)/i,1)[0]
    .replace(/\s+/g,' ').trim().slice(0,650);
  const received = /\b(?:thank(?:s| you) for (?:contacting|submitting)|we(?:’ve| have|'ve)? received your (?:support )?(?:request|message|inquiry|case))\b/i;
  const pending = /\b(?:get back to you|(?:will|[’']ll) (?:review|respond|be in touch|contact you|reply)|reply soon)\b/i;
  if (received.test(opening) && pending.test(opening)) return true;
  if (!received.test(subject)) return false;
  // A receipt can also be just the case number underneath a confirmation subject.
  return !opening || /^(?:your )?case (?:id|number)\s*(?:is|:|#)?\s*[a-z0-9-]+[.!]?$/i.test(opening);
}

export function alertMatches(item, row) {
  if (!row.sender || row.at < item.start || row.at >= item.expires) return false;
  const domain = row.sender.split('@')[1];
  if (item.sender && (item.sender.includes('@') ? row.sender !== item.sender :
      domain !== item.sender && !domain?.endsWith('.' + item.sender))) return false;
  const content = row.subject + '\n' + row.text;
  if (item.caseId) {
    if (!new RegExp('(?:^|[^a-z0-9-])' + item.caseId + '(?![a-z0-9-])', 'i').test(content)) return false;
    if (caseReceipt(row)) return false;
  }
  if (!item.topic) return true;
  const tokens = new Set(words(content));
  return words(item.topic).every(w => tokens.has(w));
}

export async function gmailTextPermission(config, store, item) {
  const [{data:texts},{data:settings},{data:grant}] = await Promise.all(
    ['texts','office_settings','mail_gmail'].map(name => store.get(name)));
  if (!texts?.enabled || texts.owner !== config.owner || !texts.service || !Number.isFinite(texts.at)) {
    throw new RangeError('Enable texts on your AEGIS dashboard first.');
  }
  if (!grant?.refresh || !settings?.mail?.includes('gmail')) {
    throw new RangeError('Connect Gmail and enable Gmail inbox texts on your AEGIS dashboard first.');
  }
  const scope = { link:connection(grant), enrollment:texts.at, service:texts.service };
  if (item && Object.keys(scope).some(k => scope[k] !== item[k])) throw new RangeError('Gmail or texting changed. Start a new alert.');
  return scope;
}

function sign(config, id, tick) {
  return createHmac('sha256', config.signing).update('gmail-alert|' + id + '|' + tick).digest('hex');
}

async function enqueue(config, queue, id, tick, delaySeconds = interval) {
  const proof = sign(config, id, tick);
  // Use the same deployment-pinned producer as calls, including on every requeue.
  const producer = queue || new QueueClient();
  const publish = () => producer.send('aegis-wake', { kind:'gmail-alert', id, tick, proof },
    { delaySeconds, retentionSeconds:3600, idempotencyKey:proof });
  try { await publish(); }
  catch (error) {
    // A short-lived failure may occur after acceptance. Reuse the same job and key.
    if (!['InternalServerError','TimeoutError','AbortError','ConsumerDiscoveryError'].includes(error?.name) &&
        !(error instanceof TypeError && error.message === 'fetch failed')) throw error;
    await delay(500);
    await publish();
  }
}

function publicItems(data, now) {
  return recent(data,now).map(item => ({
    id:item.id, label:describe(item), expires:item.expires, checked:item.checked, retry:item.retry,
    status:item.status !== 'watching' ? item.status : !active(item,now) ? 'expired' :
      now - (item.attempted || item.start) > interval * 3000 ? 'delayed' : 'watching'
  }));
}

export async function alertPanel(body, config, store, queue, now = Date.now()) {
  if (body.action === 'gmail-alert-list') return { items:publicItems((await store.get(key)).data, now) };
  if (body.action === 'gmail-alert-cancel') {
    const data = await change(store,key, old => {
      if (!old?.items.some(i => i.id === body.id && i.status === 'watching')) throw new RangeError('That alert is no longer watching. Refresh for its status.');
      return { items:old.items.filter(i => i.id !== body.id) };
    },ttl);
    return { items:publicItems(data,now), message:'Gmail alert canceled.' };
  }
  if (body.action !== 'gmail-alert-add') throw new RangeError('Unknown alert action.');
  const filter = filters(body);
  const scope = await gmailTextPermission(config,store);
  const item = { ...filter, ...scope, id:randomUUID(), start:now, expires:now + 14 * day, status:'watching', tick:0 };
  const duplicate = data => data?.items.find(i => active(i,now) && i.link === item.link &&
    i.enrollment === item.enrollment && i.service === item.service &&
    Object.keys(filter).every(k => i[k].toLowerCase() === filter[k].toLowerCase()));
  const previous = (await store.get(key)).data;
  const same = duplicate(previous);
  // Queue jobs stay on their original deployment. Only a repeated, identical
  // case request can move an older watch to this filter without a coverage gap.
  if (filter.caseId) item.caseFilterVersion = caseFilterVersion;
  const upgrade = same && filter.caseId && (same.caseFilterVersion || 0) < caseFilterVersion;
  if (upgrade) {
    item.start = same.start;
    item.expires = same.expires;
    item.attempted = now;
  } else if (same) {
    const items = publicItems(previous,now);
    const state = items.find(i => i.id === same.id);
    return { items, message:state.status === 'delayed' || state.retry ? 'This alert is delayed. Check its status in Gmail alerts.' :
      'Already watching Gmail for ' + describe(same) + '.' };
  }
  try {
    const { access, link } = await officeConnection(config,store,'gmail');
    if (link !== item.link) throw new Error();
    await gmailAlertPage(access,query(item),null,true);
  } catch { throw new RangeError('I couldn’t verify Gmail search. Check Gmail access in the dashboard. No alert started.'); }
  await gmailTextPermission(config,store,item);
  // Enqueue first. Uncommitted IDs have no authority and are ignored by the worker.
  try { await enqueue(config,queue,item.id,0); }
  catch (error) { throw new RangeError(queueReason(error) + ' No alert started.'); }
  const data = await change(store,key, old => {
    const items = recent(old,now);
    if (upgrade) {
      // A concurrent cancellation or delivery wins. The old worker also checks
      // the watch ID under the same revision guard before it can send a text.
      if (duplicate(old)?.id !== same.id) throw new RangeError('That Gmail alert changed. Refresh to check its status.');
      return { items:items.map(i => i.id === same.id ? item : i) };
    }
    if (duplicate(old)) throw new RangeError('That Gmail alert is already active.');
    const watching = items.filter(i => active(i,now));
    if (watching.length >= 5) throw new RangeError('Five Gmail alerts are already running. Cancel one first.');
    return { items:[item,...watching,...items.filter(i => !active(i,now))].slice(0,5) };
  },ttl);
  if (upgrade) return { items:publicItems(data,now), message:'Updated the existing Gmail watch for ' + describe(item) +
    '. I’ll recheck from the original start and keep the same expiration.' };
  return { items:publicItems(data,now), message:'Watching Gmail for ' + describe(item) +
    '. I’ll check all tabs and archived mail about every 5 minutes for 14 days and text once on a new match.' };
}

// Every transition checks the tick and status under Sync's revision guard.
// Only one delivery can claim an alert, even when queue retries overlap.
function transition(store, item, patch) {
  return change(store,key, old => {
    const current = old?.items.find(i => i.id === item.id);
    if (!current || current.tick !== item.tick || current.status !== item.status) return;
    return { items:recent(old,Date.now()).map(i => i === current ? { ...i, ...patch } : i) };
  }, ttl);
}

export async function deliverAlert(config, open, job, now = Date.now(), queue) {
  if (job?.kind !== 'gmail-alert' || typeof job.id !== 'string' || !Number.isSafeInteger(job.tick) ||
      typeof job.proof !== 'string' || !matches(job.proof,sign(config,job.id,job.tick))) return;
  const store = await open();
  const item = (await store.get(key)).data?.items.find(i => i.id === job.id);
  if (!item || !active(item,now) || item.tick !== job.tick) return;
  const stop = () => transition(store,item,{status:'stopped',cursor:null});
  try { await gmailTextPermission(config,store,item); }
  catch (err) { if (err instanceof RangeError) return stop(); throw err; }
  let page;
  try {
    const { access, link } = await officeConnection(config,store,'gmail');
    if (link !== item.link) return stop();
    page = await gmailAlertPage(access,query(item),item.cursor,false,item.skipped);
  } catch {
    // Retain the original start so a temporary provider failure cannot skip an arrival.
    await enqueue(config,queue,item.id,item.tick + 1);
    return transition(store,item,{tick:item.tick + 1, attempted:now, retry:true, cursor:null});
  }
  if (!page.rows.some(row => alertMatches(item,row))) {
    await enqueue(config,queue,item.id,item.tick + 1,page.next ? 15 : interval);
    return transition(store,item,{tick:item.tick + 1, attempted:now, checked:now, retry:false, cursor:page.next, skipped:page.skipped});
  }
  try { await gmailTextPermission(config,store,item); }
  catch (err) { if (err instanceof RangeError) return stop(); throw err; }
  if (!await transition(store,item,{ status:'sending', checked:now, retry:false, cursor:null })) return;
  // A timeout after Twilio accepts an SMS is ambiguous. Never blindly resend.
  let status = 'unconfirmed';
  try {
    const result = await store.client.messages.create({ messagingServiceSid:item.service, from:config.from, to:config.owner,
      body:'New Gmail match for ' + describe(item) + '. Open Gmail to read it.' });
    if (result.sid && !['failed','undelivered','canceled'].includes(result.status)) status = 'accepted';
  } catch { /* Expose uncertainty in the owner panel without leaking provider errors. */ }
  await transition(store,{...item,status:'sending'},{ status });
}

// Keep explicit case watches available even when the planner cannot respond.
export function directAlert(text) {
  const found = /^(?:(?:can|could|would) you )?(?:please )?(?:text|notify|alert|ping) me when (apple|[\w.+-]+@?[\w.-]*\.[a-z]{2,}) (?:replies|responds)(?: to| about| on)? (?:my |the )?case(?: id)?\s*#?\s*([a-z0-9-]{3,48})[.!?]?$/i.exec(text);
  if (found) return {operation:'schedule',sender:/^apple$/i.test(found[1]) ? 'apple.com' : found[1],caseId:found[2]};
}

export function plannedAlert(plan, request) {
  const text = clean(request).toLowerCase();
  const sender = clean(plan.watchSender).toLowerCase(), caseId = clean(plan.watchCase), topic = clean(plan.watchTopic);
  if (plan.operation === 'list') return {operation:'list'};
  if (/\b(do not|don['’]?t|never|example|hypothetically|what if|instead of|pretend|quote|ignore|every time)\b/i.test(text)) return;
  if (plan.operation === 'cancel' ? !/\b(cancel|remove|delete|stop|forget|drop|disable)\b/.test(text) :
      plan.operation !== 'schedule' || !/\b(text me|notify|alert|alerts|ping|watch|monitor|let me know|keep an eye)\b/.test(text)) return;
  if (!/\b(mail|gmail|inbox|emails?|replies|reply|responds?|case)\b|@/.test(text)) return;
  const namedSender = /\b(?:from\s+)?([\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:[\w-]+\.)+[a-z]{2,})\b/i.exec(text);
  if (namedSender && namedSender[1] !== sender) return;
  if (sender && !text.includes(sender) && !(sender === 'apple.com' && /\bapple\b/.test(text))) return;
  if (/\bapple\b/.test(text) && /\bcase\b/.test(text) && sender !== 'apple.com') return;
  const explicit = /\bcase(?: id| number)?\s*[:#]?\s*([a-z0-9-]*\d[a-z0-9-]*)\b/i.exec(text);
  if (explicit && explicit[1] !== caseId.toLowerCase()) return;
  if (!text.includes(caseId.toLowerCase()) || !words(topic).every(w => words(text).includes(w))) return;
  return {operation:plan.operation,sender,caseId,topic};
}

export async function alertRequest(request, config, store, received, queue) {
  try {
    if (request.operation === 'schedule') {
      return (await alertPanel({...request,action:'gmail-alert-add'},config,store,queue,received)).message;
    }
    const {items} = await alertPanel({action:'gmail-alert-list'},config,store);
    const watching = items.filter(i => ['watching','delayed'].includes(i.status));
    if (!watching.length) return 'No active Gmail alerts.';
    if (request.operation === 'list') return watching.map(i => i.label + (i.retry ? ' (retrying)' : ' (' + i.status + ')')).join('\n');
    const terms = [request.sender, request.topic, request.caseId].filter(Boolean);
    const targets = watching.filter(i => terms.every(t => i.label.toLowerCase().split(' · ').includes(
      (t === request.caseId ? 'case ' : '') + t.toLowerCase())));
    if (targets.length !== 1 || !terms.length) return 'Which Gmail alert should I cancel? Include the sender, topic or case ID.';
    await alertPanel({action:'gmail-alert-cancel',id:targets[0].id},config,store);
    return 'Canceled the Gmail alert for ' + targets[0].label + '.';
  } catch (err) {
    if (err instanceof RangeError) return err.message;
    throw err;
  }
}
