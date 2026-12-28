import { plannedAlert } from './mail-alerts.js';
import { reminderClock, smsReminder } from './reminders.js';
import { answerMailTurn, planTurn, publicLookup, modelUsage } from './assistant.js';
import { commuteText } from './commute.js';
import { connection, gmailEvidence, MailError, smsInbox, smsSearch } from './mail.js';
import { gmailViewName, requestedView, searchRequest, searchTerms } from './mail-search.js';
import { officeSettings, safeRow, secretTopic } from './office.js';
import { change } from './private.js';
import { smsScope } from './projects.js';
import { append, recent, daySeconds } from './text-memory.js';

const ttl = 900;
const key = 'agent_dialog';
const compact = str => str.replace(/\s+/g, ' ').trim();
const noLinks = str => str.replace(/https?:\/\/\S+/gi, '[link omitted]').trim();
const fresh = (record, enrollment) => record?.enrollment === enrollment && Date.now() - record.at < ttl * 1000;

// Do not source public keywords from mail headers, model replies or notes.
// A query also has to be safe to expose independently of the conversation.
export function publicTerms(query, ownerTexts) {
  if (ownerTexts.some(t => /\b(?:(?:don['’]?t|do not|never|no|skip|avoid|without)\b.{0,25}\b(?:web|online|google|internet|public)|(?:gmail|email|inbox|mail) only|only (?:check|search|use|look in) (?:my )?(?:gmail|email|inbox|mail))\b/i.test(t))) return;
  const words = str => str.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const terms = words(query);
  if (!terms.length || terms.length > 18 || !/^[\p{L}\p{N} '&-]+$/u.test(query) ||
      /\b(?:otp|password|passcode|code|token|pin|private|personal|account|social security|ssn|login|email|phone|patient|balance|loan|routing)\b/i.test(query) ||
      query.replace(/\D/g, '').length > 5 || terms.some(t => t.length > 35)) return;
  // Permit joined business spellings, e.g. a company typed as two words.
  const available = new Set();
  for (const t of ownerTexts) {
    const list = words(t.replace(/\S*@\S+|https?:\S+|\S+\.[a-z]{2,}\b\S*|\d{6,}/gi, ' '));
    list.forEach((word, i) => {
      available.add(word);
      if (i && /^\p{L}+$/u.test(word + list[i-1])) available.add(list[i-1] + word);
    });
  }
  if (terms.every(term => available.has(term))) return compact(query);
}

async function fallback(plan, ownerTexts, outcome, enrolled) {
  if (outcome && !plan.address) return outcome;
  const query = publicTerms(plan.publicQuery, ownerTexts);
  if (!query) return outcome || 'What public name or location should I look up?';
  if (!await enrolled()) return;
  let answer;
  try { answer = await publicLookup(query, plan.address); }
  catch { /* Preserve the actual Gmail outcome even when web access fails. */ }
  return [outcome, answer ? (outcome ? 'I found this online — ' : '') + answer :
    'I couldn’t verify a public source for that. ' + (plan.address ? 'Which city is the branch in?' : 'What other detail can I use?')].filter(Boolean).join('\n');
}

async function sameMailbox(store, mailbox) {
  const { data } = await store.get('mail_gmail');
  return !!data?.refresh && connection(data) === mailbox;
}

async function lookup(plan, text, previous, ownerTexts, { config, store, enrollment, enrolled, scope, mailbox }) {
  const permitted = async () => await enrolled() &&
    (await officeSettings({ action: 'office-read' }, store)).mail.includes('gmail') && (!mailbox || await sameMailbox(store, mailbox));
  if (!await permitted()) return 'Gmail access by text is off. Enable it in the dashboard under Calendar, contacts & inbox texts.';
  const requested = requestedView(text, plan.gmailView);
  const next = plan.action === 'next';
  const prior = next || plan.action === 'answer' ? previous : undefined;
  const last = prior?.search;
  const gmailView = requested || last?.gmailView || 'primary';
  const changed = !!prior && !!requested && requested !== last?.gmailView;
  const reuse = plan.action === 'answer' && !changed;
  // A continuation token is only valid for the exact original Gmail query.
  const cursor = next && !changed && prior?.next?.gmail;
  const literal = searchRequest(text);
  if (literal?.account === 'microsoft') return 'Microsoft mail is paused. Should I check Gmail instead?';
  const folder = reuse ? prior?.folder : gmailView === 'all' ? 'all' : 'inbox';
  const query = cursor || changed ? last?.query : plan.query.trim() || last?.query || literal?.query;
  const browse = !query && (plan.action === 'inbox' || last?.browse || changed);
  const viewName = gmailViewName(gmailView);
  const goal = plan.question || last?.question || '';
  const address = plan.address || !!last?.address || !!literal?.address;
  const spec = { gmailView, browse, query, terms: query && searchTerms(query), address, question: goal, folder,
    unread: last?.unread ?? (plan.unread || !!literal?.unread), account: 'gmail' };
  const seen = changed ? [] : [...(prior?.seen || []), ...(prior?.rows || []).map(r => r.id)].slice(-24);
  let rows, missing = 0, more;
  if (reuse) {
    if (!prior?.rows?.length) return 'Which email should I look for?';
    rows = prior.rows.map(row => ({ ...row, name: row.name || prior.name, link: row.link || prior.link }));
    more = prior.next?.gmail;
  } else {
    if (!spec.terms && !browse) return 'What sender or topic should I look for?';
    if (next && browse && prior && !changed && !cursor) return 'That was the last page in ' + viewName + '.';
    await change(store, 'office_inbox', () => ({}), ttl);
    const page = browse ? await smsInbox(config, store, 'gmail', spec, cursor || undefined) :
      await smsSearch(config, store, 'gmail', spec, 5, cursor || undefined);
    if (prior?.rows?.some(r => (r.link || prior.link) !== page.link)) return 'Your mailbox changed. What should I look for in this account?';
    rows = page.messages.filter(r => !seen.includes(r.id)).map(r => ({ ...safeRow(r), name:'gmail', link:page.link }));
    more = page.next;
    missing = page.missingHeaders || 0;
  }
  if (!await permitted()) return;
  const number = next ? 0 : plan.number;
  const selected = number ? number - 1 : reuse ? prior.selected : undefined;
  const listOnly = !goal && !address && !number && !reuse;
  const at = Date.now();
  await change(store, 'office_inbox', () => ({
    enrollment, at, scope, rows, folder, selected, listed:reuse ? prior.listed : listOnly, seen: reuse ? prior.seen : seen,
    search: reuse ? last : spec, next: more ? { gmail:more } : {}
  }), ttl);
  await change(store, 'office_mail_topic', () => ({ name:'gmail', enrollment, at }), ttl);
  const finish = outcome => fallback({ ...plan, address }, ownerTexts, outcome + (more ? ' There are more matches to check.' : ''), permitted);
  if (!rows.length) return finish(missing ? 'Gmail found matches but I couldn’t open their headers.' :
    (next && !changed ? 'I found no new matches in ' : 'I found no matches in ') + viewName + '.');
  if (listOnly) {
    return 'Gmail · ' + viewName + '\n' + rows.map((r,i) => (i+1) + '. ' + r.subject + ' · ' + r.from).join('\n') +
      (more ? '\nThere are more matches.' : '') + (missing ? '\nSome headers were unavailable.' : '');
  }
  if (selected != null && !rows[selected]) return 'Which message did you mean?';
  const candidates = (selected == null ? rows : [rows[selected]]).filter(r => !secretTopic.test(r.subject));
  if (!candidates.length) return 'These look like security messages. Open them directly in Gmail.';
  const opened = await gmailEvidence(config, store, candidates, folder);
  const messages = [];
  for (const [i, result] of opened.entries()) {
    const body = result.value?.text;
    if (!body || secretTopic.test(body)) continue;
    const { subject, from } = candidates[i];
    messages.push({ subject, from, text: body.slice(0, 10000) });
  }
  if (!await permitted()) return;
  if (!messages.length) return finish('I found Gmail matches but couldn’t inspect their contents.');
  const question = goal || (address ? 'Find the street address for ' + (last?.query || query) : 'Summarize the selected message.');
  const answer = compact(await answerMailTurn(question, messages, address) || '');
  const partial = missing || messages.length < candidates.length;
  const road = /\b(?:on|us|highway|hwy|route)[ -]+(?:(?:us|hwy|highway|route)[ -]*)?(\d+)\b/i.exec(
    [last?.query, literal?.query, query, goal].join(' '))?.[1];
  if (!await permitted()) return;
  if (answer && !/^NONE\b/i.test(answer) && !secretTopic.test(answer)) {
    if (!address) return noLinks(answer).slice(0, 760) + (partial ? ' Some matches couldn’t be checked.' : '');
    if (answer.length >= 10 && answer.length <= 200 && /\d/.test(answer) && !/[@/]/.test(answer) &&
        (!road || answer.split(/\D+/).includes(road)) && messages.some(m => compact(m.text).includes(answer))) {
      return 'I found this address in Gmail — ' + answer;
    }
  }
  return finish('I couldn’t verify that in the ' + messages.length + ' Gmail ' +
    (messages.length === 1 ? 'message' : 'messages') + ' I checked.' + (partial ? ' Some matches were unavailable.' : ''));
}

// Short-lived handoff across tools. Full mail bodies, links to provider
// resources, OAuth state, notes and photos never enter this document.
export async function conversation(text, env) {
  const { config, store, enrollment, enrolled } = env;
  const [scope, settings, { data }, { data: inbox }, { data: grant }] = await Promise.all([
    smsScope(store, config, enrollment), officeSettings({ action:'office-read' }, store),
    store.get(key), store.get('office_inbox'), store.get('mail_gmail')
  ]);
  const enabled = settings.mail.includes('gmail');
  const mailbox = enabled && grant?.refresh ? connection(grant) : null;
  const turns = data?.scope === scope.key && data.gmail === enabled && data.mailbox === mailbox ?
    recent(data, enrollment, Date.now(), data.privateTurn ? ttl : daySeconds) : [];
  const previous = mailbox && fresh(inbox, enrollment) && (!inbox.scope || inbox.scope === scope.key) &&
    inbox.rows?.every(r => (r.name || inbox.name) === 'gmail' && (r.link || inbox.link) === mailbox) ? inbox : undefined;
  let pending = 0, privateTurn = true, commuteReply = false;
  const waiting = turns.length ? data.pending || 0 : 0;
  const history = { turns, reminderTimes:reminderClock(), pendingClarification:!!waiting, earlierConversation:scope.prior.slice(-12), project:scope.tag, gmailEnabled:enabled, tampaTime:new Date().toLocaleString('en-US', {timeZone:'America/New_York'}),
    matches: previous && { query: previous.search?.query, goal:previous.search?.question, address:previous.search?.address,
      gmailView:previous.search?.gmailView, hasMore: !!previous.next?.gmail, selected:previous.selected == null ? undefined : previous.selected + 1,
      subjects:previous.rows.map(r => r.subject) } };
  async function remember(reply) {
    if (!await enrolled()) return;
    if (commuteReply) reply = reply.replace(/https:\/\/www\.google\.com\/maps\/dir\/\?\S+/g, '[directions link]');
    await change(store, key, () => ({ scope:scope.key, enrollment, at:Date.now(), gmail:enabled, mailbox, pending, privateTurn,
      fallback:modelUsage.getStore()?.fallback, turns:append(turns, text, reply) }), privateTurn ? ttl : daySeconds);
  }
  async function run(explicitWatch) {
    const plan = await planTurn(text, history);
    if (explicitWatch) {
      privateTurn = true;
      return {action:'gmail_alert',watch:explicitWatch};
    }
    if (mailbox && !await sameMailbox(store, mailbox)) return { reply:'Your Gmail connection changed during this request. What should I check now?' };
    if (!await enrolled()) return { reply:undefined };
    // Once mail or other account output enters the exchange, retain the
    // shorter lifetime for the entire thread, even on a later chat reply.
    privateTurn = !!(turns.length && data.privateTurn) || !!previous || !!scope.tag ||
      !['chat','model','web','clarify'].includes(plan.action);
    if (plan.action === 'clarify') pending = plan.resume ? Math.min(waiting + 1, 4) : 1;
    const ownerTexts = [...turns.filter(t => t.role === 'user').map(t => t.content), text];
    if (plan.action === 'clarify' || (plan.action === 'chat' && !scope.tag)) {
      return { reply:noLinks(plan.reply).slice(0, 900) || 'Which part would you like me to check?' };
    }
    if (plan.action === 'commute') {
      commuteReply = true;
      return { reply:await commuteText(plan, store) };
    }
    if (plan.action === 'model') return { reply:'This reply used ' + modelUsage.getStore().actual + ' through the OpenAI API.' };
    if (plan.action === 'web') return { reply:await fallback(plan, ownerTexts, '', enrolled) };
    if (['search','next','answer','inbox'].includes(plan.action)) {
      try { return { reply:await lookup(plan, text, previous, ownerTexts, { ...env, scope:scope.key, mailbox }) }; }
      catch (error) {
        const reason = error instanceof MailError ? error.message : 'I couldn’t verify the results.';
        return { reply:await fallback(plan, ownerTexts, 'Gmail lookup failed. ' + reason, enrolled) };
      }
    }
    // Only owner-written details can supply arguments to action handlers.
    // Never include model replies, web content or provider data in a write.
    const resumed = plan.resume && waiting && ['office','alarm','reminder','gmail_alert'].includes(plan.action) &&
      ownerTexts.length > waiting ? ownerTexts.slice(-waiting - 1).join(' ') : undefined;
    if (plan.action === 'gmail_alert') {
      const watch = plannedAlert(plan,resumed || text);
      return watch ? {action:'gmail_alert',watch} : {reply:'What sender, topic or case ID should I use for a Gmail alert? Nothing changed.'};
    }
    if (plan.action === 'reminder') {
      const reminder = smsReminder(plan,resumed || text);
      return reminder ? { action:'reminder', reminder } : { reply:'Please tell me the reminder and when to call. Nothing changed.' };
    }
    return { action:plan.action, turns, resumed };
  }
  return { remember, run, previousFallback:turns.length ? data.fallback : undefined };
}
