import { plannedAlert } from './mail-alerts.js';
import { reminderClock, smsReminder } from './reminders.js';
import { planTurn, publicLookup, modelUsage } from './assistant.js';
import { commuteText } from './commute.js';
import { connection, gmailEvidence, MailError, smsInbox, smsSearch } from './mail.js';
import { runTask, readTools } from './sms-task.js';
import { gmailFilters, isWindowChange, gmailViewName, requestedView, searchRequest, searchTerms } from './mail-search.js';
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

async function lookup(plan, text, previous, ownerTexts, { config, store, enrollment, enrolled, scope, mailbox, deadline, ask }, tools) {
  const permitted = async () => await enrolled() &&
    (await officeSettings({ action:'office-read' }, store)).mail.includes('gmail') && !!mailbox && await sameMailbox(store, mailbox);
  if (!await permitted()) return 'Gmail access by text is off or disconnected. Check Calendar, contacts & inbox texts.';
  const filters = gmailFilters(text, plan, previous);
  if (filters.ask) return ask(filters.ask);
  const { prior, period, senders, alternative, readState } = filters;
  const last = prior?.search;
  const next = plan.action === 'next';
  const requested = requestedView(text, plan.gmailView);
  const gmailView = requested || last?.gmailView || 'primary';
  const changed = filters.changed || (!!prior && !!requested && requested !== last?.gmailView);
  const reuse = plan.action === 'answer' && !changed;
  let cursor = next && !changed ? prior?.next?.gmail : undefined;
  const literal = searchRequest(text);
  if (literal?.account === 'microsoft') return 'Microsoft mail is paused. Should I check Gmail instead?';
  const folder = reuse ? prior?.folder : gmailView === 'all' ? 'all' : 'inbox';
  const query = filters.query ?? (senders.length ? '' : literal?.query || '');
  const browse = !query && !senders.length && (plan.action === 'inbox' || last?.browse);
  const viewName = gmailViewName(gmailView);
  const goal = filters.dateOnly ? last?.question || '' : plan.question || last?.question || '';
  const address = plan.address || !!last?.address || !!literal?.address;
  const spec = { gmailView, browse, query, terms:query && searchTerms(query), address, question:goal, folder,
    unread:readState === 'unread', readState, period, senders, alternative, account:'gmail' };
  const number = next || (changed && prior) ? 0 : plan.number;
  const selected = number ? number - 1 : reuse ? prior?.selected : undefined;
  const list = !goal && !address && !number && !reuse && !tools.size;
  if (reuse && !prior?.rows?.length) return 'Which email should I look for?';
  if (!reuse && !spec.terms && (query || !browse && !senders.length)) return 'What sender or topic should I look for?';
  if (next && prior && !changed && !cursor && (browse || period || senders.length || !plan.query.trim() || plan.query === query)) {
    return 'That was the last page in ' + viewName + '. What else should I search for?';
  }
  if (next && !changed && !cursor && plan.query.trim() && searchTerms(plan.query)) {
    spec.query = plan.query.trim();
    spec.terms = searchTerms(spec.query);
  }
  let seen = changed || reuse ? [] : [...(prior?.seen || []), ...(prior?.rows || []).map(r => r.id)].slice(-24);
  let rows = [], missing = 0, pages = 0, revised = false, truncated = false;
  const question = goal || (address ? 'Find the street address for ' + query :
    list ? 'List matching messages. If no results, consider another search using fewer topic words.' : 'Summarize the selected message.');
  const road = /\b(?:on|us|highway|hwy|route)[ -]+(?:(?:us|hwy|highway|route)[ -]*)?(\d+)\b/i.exec(
    [last?.query, literal?.query, query, goal].join(' '))?.[1];
  const canPage = () => !!cursor && pages < 3 && selected == null && !reuse;
  const canRevise = proposal => {
    if (revised || !spec.terms || reuse || selected != null || pages >= 3 || cursor) return false;
    const words = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const allowed = words(spec.query);
    if (proposal === undefined) return allowed.length > 1;
    const retry = words(proposal);
    return retry.length > 0 && retry.length < allowed.length && retry.every(w => allowed.includes(w)) && !!searchTerms(proposal);
  };
  const mail = {
    list, address, canPage, canRevise,
    validateAddress(value, messages) {
      if (value.length >= 10 && value.length <= 200 && /\d/.test(value) && !/[@/]/.test(value) &&
          (!road || value.split(/\D+/).includes(road)) && messages.some(m => compact(m.text).includes(value))) {
        return 'I found this address in Gmail — ' + value;
      }
    },
    async read(command, argument) {
      if (command === 'revise') {
        if (!canRevise(argument)) return;
        revised = true;
        spec.query = argument.trim();
        spec.terms = searchTerms(spec.query);
      }
      if (command === 'next' && !canPage()) return;
      if (pages) seen = [...seen,...rows.map(r => r.id)].slice(-24);
      pages++;
      if (reuse) {
        rows = prior.rows.map(row => ({ ...row, name:row.name || prior.name, link:row.link || prior.link }));
        cursor = prior.next?.gmail;
      } else {
        if (pages === 1) await change(store, 'office_inbox', () => ({}), ttl);
        const page = browse && !period && readState !== 'read' ? await smsInbox(config, store, 'gmail', spec, cursor) :
          await smsSearch(config, store, 'gmail', spec, 5, cursor);
        if (page.link !== mailbox) throw new MailError('Your Gmail connection changed. Start a new search.');
        if (!await permitted()) return;
        rows = page.messages.filter(r => !seen.includes(r.id)).map(r => ({ ...safeRow(r), name:'gmail', link:page.link }));
        cursor = page.next;
        missing += page.missingHeaders || 0;
        if (page.broad) revised = true;
      }
      const at = Date.now();
      await change(store, 'office_inbox', () => ({
        enrollment, at, scope, rows, folder, selected, listed:reuse ? prior.listed : list, seen:reuse ? prior.seen : seen,
        search:reuse ? last : spec, next:cursor ? { gmail:cursor } : {}
      }), ttl);
      await change(store, 'office_mail_topic', () => ({ name:'gmail', enrollment, at }), ttl);
      const report = { query:spec.query, senders, alternative, period, readState, view:viewName,
        found:rows.length, more:!!cursor, unavailable:missing, revised };
      const messages = [];
      if (list || !rows.length) return { report, messages };
      if (selected != null && !rows[selected]) return {reply:'Which message did you mean?'};
      const targets = selected == null ? rows : [rows[selected]];
      const candidates = targets.filter(r => !secretTopic.test(r.subject));
      if (!candidates.length && selected != null) return {reply:'These look like security messages. Open them directly in Gmail.'};
      if (!await permitted()) return;
      const opened = candidates.length ? await gmailEvidence(config, store, candidates, folder) : [];
      for (const [i, result] of opened.entries()) {
        const body = result.value?.text;
        if (!body || secretTopic.test(body)) continue;
        const {subject, from} = candidates[i];
        truncated ||= body.length > 10000;
        messages.push({subject, from, text:body.slice(0,10000)});
      }
      missing += targets.length - messages.length;
      return { report:{...report, unavailable:missing, shortened:truncated}, messages };
    },
    async finish({ answer, clarification, failed, messages, attempts }) {
      const range = period ? ' · last ' + parseInt(period,10) + ' ' +
        ({d:'day',m:'month',y:'year'})[period.at(-1)] + (parseInt(period,10) === 1 ? '' : 's') : '';
      const limits = (missing ? ' Some matches were unavailable.' : '') +
        (truncated ? ' Long messages were shortened.' : '') + (cursor ? ' There are more matches to check.' : '');
      const broader = revised ? ' I also tried fewer keywords.' : '';
      if (list && rows.length) return 'Gmail · ' + viewName + range + (revised ? ' · broader matches' : '') + '\n' +
        rows.map((r,i) => (i+1) + '. ' + r.subject + (r.from ? ' · ' + r.from : '')).join('\n') + limits;
      if (clarification) return ask(clarification);
      if (answer) return answer + broader + limits;
      let outcome;
      if (failed) outcome = 'I couldn’t verify the Gmail results' + (messages.length ? ' after checking ' + messages.length + (messages.length === 1 ? ' message.' : ' messages.') : '.');
      else if (messages.length) outcome = 'I couldn’t verify that in the ' + messages.length + ' Gmail ' +
        (messages.length === 1 ? 'message' : 'messages') + ' I checked.';
      else if (missing) outcome = 'Gmail found matches but I couldn’t inspect their contents.';
      else if (cursor || !attempts.length) outcome = 'I haven’t finished checking ' + viewName + '.';
      else outcome = (next && !changed ? 'I found no new matches in ' : 'I found no matches in ') + viewName + range + '.';
      if (Date.now() >= deadline || plan.checks.includes('web')) return outcome + broader + limits;
      return fallback({ ...plan, address }, ownerTexts, outcome + broader + limits, permitted);
    }
  };
  return runTask({question, text, tools, permitted, mail, deadline});
}

// Short-lived handoff across tools. Full mail bodies, links to provider
// resources, OAuth state, notes and photos never enter this document.
export async function conversation(text, env) {
  const deadline = Date.now() + 90000;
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
  let mailPending = false, lastMail = false, pending = 0, privateTurn = true, commuteReply = false;
  const waiting = turns.length ? data.pending || 0 : 0;
  const history = { turns, reminderTimes:reminderClock(), pendingClarification:!!waiting || !!(turns.length && data.mailPending), earlierConversation:scope.prior.slice(-12), project:scope.tag, gmailEnabled:enabled, tampaTime:new Date().toLocaleString('en-US', {timeZone:'America/New_York'}),
    matches: previous && { query: previous.search?.query, goal:previous.search?.question, address:previous.search?.address,
      gmailView:previous.search?.gmailView, hasMore: !!previous.next?.gmail, selected:previous.selected == null ? undefined : previous.selected + 1,
      period:previous.search?.period, senders:previous.search?.senders, readState:previous.search?.readState,
      alternative:previous.search?.alternative, subjects:previous.rows.map(r => r.subject) } };
  async function remember(reply) {
    if (!await enrolled()) return;
    if (commuteReply) reply = reply.replace(/https:\/\/www\.google\.com\/maps\/dir\/\?\S+/g, '[directions link]');
    await change(store, key, () => ({ scope:scope.key, enrollment, at:Date.now(), gmail:enabled, mailbox, pending, mailPending, lastMail, privateTurn,
      fallback:modelUsage.getStore()?.fallback, turns:append(turns, text, reply) }), privateTurn ? ttl : daySeconds);
  }
  async function run(explicitWatch) {
    const plan = await planTurn(text, history);
    // Resolve an isolated date correction against the active mail task, even
    // if the planner interpreted it as a standalone chat or clarification.
    if (previous?.search && data?.lastMail && turns.length && isWindowChange(text) &&
        ['other','chat','clarify','inbox'].includes(plan.action)) plan.action = 'next';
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
    const publicQuery = publicTerms(plan.publicQuery, ownerTexts);
    const tools = readTools(plan, text, { ...env, settings }, publicQuery && (() => publicLookup(publicQuery, false)));
    if (plan.action === 'investigate') {
      return { reply:await runTask({question:plan.question || text, text, tools, permitted:enrolled, deadline}) };
    }
    if (['search','next','answer','inbox'].includes(plan.action)) {
      lastMail = true;
      const request = plan.resume && data?.mailPending && ownerTexts.length >= 2 ? ownerTexts.slice(-2).join(' ') : text;
      try {
        const ask = question => { mailPending = true; return question; };
        const reply = await lookup(plan, request, previous, ownerTexts, { ...env, scope:scope.key, mailbox, deadline, ask }, tools);
        return { reply };
      }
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
