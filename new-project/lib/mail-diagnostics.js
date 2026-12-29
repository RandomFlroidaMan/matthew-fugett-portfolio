import { change } from './private.js';
import { verifySmsMail, smsSearch } from './mail.js';
import { gmailViews } from './mail-search.js';

const key = 'mail_diagnostics';
const stages = ['planner','lookup','headers','bodies','review','queue','worker','sms','probe','search'];
const outcomes = ['ready','empty','queued','started','accepted','unconfirmed','failed','incomplete','partial',
  'denied','disconnected','rate-limited','timeout','stalled','unreadable','unavailable','retry','canceled','expired','limit','finished','answered','disabled'];

export function failureKind(error) {
  const message = error?.message || '';
  if (/no readable message/i.test(message)) return 'unreadable';
  if (/no longer available|could not find the resource/i.test(message)) return 'unavailable';
  if (/access denied|denied access|permission|can’t access the configured/i.test(message)) return 'denied';
  if (/reconnect|connect gmail|sign.in|connection changed/i.test(message)) return 'disconnected';
  if (/limit(?:ing|ed) requests|rate limit/i.test(message)) return 'rate-limited';
  if (/incomplete/i.test(message)) return 'incomplete';
  if (/could not advance/i.test(message)) return 'stalled';
  if (['AbortError','TimeoutError'].includes(error?.name)) return 'timeout';
  return 'failed';
}

// Re-apply the same allowlist on export. No arbitrary strings, exception
// messages, query fields, IDs, message content or credentials in this log.
function clean(event) {
  if (!stages.includes(event?.stage) || !outcomes.includes(event.outcome) || !Number.isSafeInteger(event.at)) return;
  const row = { at:event.at, stage:event.stage, outcome:event.outcome };
  if (gmailViews.includes(event.view)) row.view = event.view;
  for (const field of ['page','checked','unavailable','protectedCount','senders']) {
    if (Number.isSafeInteger(event[field]) && event[field] >= 0 && event[field] <= 10000) row[field] = event[field];
  }
  for (const field of ['more','shortened','background','attachments','broader']) {
    if (typeof event[field] === 'boolean') row[field] = event[field];
  }
  return row;
}

function recent(data) {
  return (data?.events || []).map(clean).filter(row => row && row.at > Date.now() - 86400000).slice(-30);
}

export async function trace(store, stage, outcome, details = {}) {
  try {
    const event = clean({...details, stage, outcome, at:Date.now()});
    if (event) await change(store, key, old => ({events:[...recent(old).slice(-29), event]}), 86400);
  } catch { /* Telemetry must never turn a successful operation into a retry. */ }
}

export async function diagnostics(config, store, probe) {
  const [texts, settings, gmail] = await Promise.all(['texts','office_settings','mail_gmail'].map(k => store.get(k).then(r=>r.data)));
  const checks = { enrolled:!!(texts?.enabled && texts.owner === config.owner && texts.service),
    gmailConnected:!!gmail?.refresh, gmailTexts:!!settings?.mail?.includes('gmail') };
  if (probe) {
    try {
      checks.gmailRead = !checks.gmailConnected ? 'disconnected' :
        (await verifySmsMail(config, store, 'gmail')).empty ? 'empty' : 'ready';
    } catch (error) { checks.gmailRead = failureKind(error); }
    await trace(store,'probe',checks.gmailRead);
    if (checks.gmailRead === 'ready' || checks.gmailRead === 'empty') {
      // Listing an inbox can succeed even if the grant disallows searches.
      try {
        const page = await smsSearch(config,store,'gmail',{folder:'inbox',gmailView:'primary'},1);
        checks.primarySearch = page.headerError ? failureKind(page.headerError) :
          page.messages.length ? 'ready' : page.next ? 'partial' : 'empty';
      } catch (error) { checks.primarySearch = failureKind(error); }
      await trace(store,'headers',checks.primarySearch,{view:'primary'});
    }
  }
  return { checks, events:recent((await store.get(key)).data) };
}
