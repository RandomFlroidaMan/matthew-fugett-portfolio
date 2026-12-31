import { directWake } from './alarm-text.js';
import { startResearch, controlResearch } from './mail-research.js';
import { trace, failureKind } from './mail-diagnostics.js';
import { inspectPage, validateAddress } from './mail-inspection.js';
import { plannedAlert } from './mail-alerts.js';
import { plannedAppointment } from './appointments.js';
import { reminderClock, smsReminder } from './reminders.js';
import { planTurn, publicLookup, modelUsage } from './assistant.js';
import { commuteText } from './commute.js';
import { connection, gmailLocator, MailError, smsInbox, smsSearch } from './mail.js';
import { runTask, readTools } from './sms-task.js';
import { candidateList } from './mail-candidates.js';
import { cleanAddressLinks, onlyAddresses, senderEdit, resumeMail, fileFilter, gmailFilters, isWindowChange, gmailViewName, requestedView, searchRequest, searchTerms } from './mail-search.js';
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
  if (plan.mailLocator) {
    const index = plan.number ? plan.number - 1 : previous?.selected ?? (previous?.rows?.length === 1 ? 0 : undefined);
    const row = previous?.rows?.[index];
    if (!row) return 'Which Gmail result should I link? I need a number from a recent list.';
    if (secretTopic.test(row.subject) || row.subject === 'Security code email — open in your mail app') {
      return 'Open security messages directly in Gmail.';
    }
    const link = await gmailLocator(config,store,{...row,name:row.name || previous.name,link:row.link || previous.link},previous.folder);
    if (!await permitted()) return;
    return link;
  }
  const resume = !!(plan.continueMail && previous?.next?.gmail);
  const fileMode = resume || (plan.action === 'answer' && plan.number) ? undefined : fileFilter(text, plan);
  const lastSearch = previous?.search;
  const fileClue = fileMode && lastSearch && (plan.refineMail || ['next','answer'].includes(plan.action) ||
    (plan.query && plan.query === lastSearch.query) || /\b(?:it|that one|the same|that email)\b/i.test(text));
  const filters = resume ? {...lastSearch, prior:previous} :
    gmailFilters(text, fileClue ? {...plan,refineMail:true} : plan, previous);
  if (filters.ask) return ask(filters.ask,filters.needsList);
  const { prior, period, senders = [], alternative, readState } = filters;
  const last = prior?.search;
  const next = plan.action === 'next';
  const requested = resume ? undefined : requestedView(text, filters.edit ? undefined : plan.gmailView);
  const gmailView = requested || last?.gmailView || 'primary';
  const inheritedFiles = filters.edit && last?.files === 'without' ? 'prefer' : last?.files;
  const files = fileMode === 'clear' ? undefined : fileMode || inheritedFiles;
  const changed = filters.changed || (!!prior && !!requested && requested !== last?.gmailView) || !!fileMode;
  const reuse = plan.action === 'answer' && !changed;
  let cursor = next && !changed ? prior?.next?.gmail : undefined;
  const literal = searchRequest(text);
  if (literal?.account === 'microsoft') return 'Microsoft mail is paused. Should I check Gmail instead?';
  const folder = reuse ? prior?.folder : gmailView === 'all' ? 'all' : 'inbox';
  const clueOnly = !filters.edit && fileClue && !/\b(?:from|about|pertaining to|regarding|mentioning)\b/i.test(text);
  const query = clueOnly ? last.query : filters.query ?? (senders.length ? '' : literal?.query || '');
  const browse = !query && !senders.length && (!!files || plan.action === 'inbox' || last?.browse);
  const viewName = gmailViewName(gmailView);
  const keepGoal = filters.dateOnly || resume || clueOnly;
  const goal = keepGoal ? last?.question || '' : plan.question || (filters.edit ? '' : last?.question || '');
  const address = !filters.edit && (plan.address || !!last?.address || !!literal?.address);
  const spec = cursor ? {...last} : { gmailView, browse:!!browse, query, terms:query ? searchTerms(query) : undefined, address, question:goal, folder,
    unread:readState === 'unread', readState, period, senders, alternative:clueOnly ? last.alternative : alternative, files, account:'gmail' };
  const verifyTopic = !!(spec.alternative && spec.senders?.length && spec.terms);
  const number = next || (changed && prior) ? 0 : plan.number;
  const selected = number ? number - 1 : reuse ? prior?.selected : undefined;
  const list = !goal && !address && !number && !reuse && !tools.size;
  if (reuse && !prior?.rows?.length) return 'Which email should I look for?';
  if (!reuse && !spec.terms && (query || !browse && !senders.length)) return 'What sender or topic should I look for?';
  if (next && prior && !changed && !cursor && (browse || files || period || senders.length || !plan.query.trim() || plan.query === query)) {
    return 'That was the last page in ' + viewName + '. What else should I search for?';
  }
  if (next && !changed && !cursor && plan.query.trim() && searchTerms(plan.query)) {
    spec.query = plan.query.trim();
    spec.terms = searchTerms(spec.query);
  }
  const continuing = !!cursor;
  const progress = {...((continuing || reuse) && prior?.progress)};
  const seen = new Set(changed || reuse ? [] : [...(prior?.seen || []), ...(prior?.rows || []).map(r => r.id)]);
  const candidates = [];
  let rows = [], missing = 0, pages = 0, revised = false, truncated = false;
  const question = goal || (address ? 'Find the street address for ' + query :
    list ? 'List matching messages. If no results, consider another search using fewer topic words.' : 'Summarize the selected message.');
  const road = /\b(?:on|us|highway|hwy|route)[ -]+(?:(?:us|hwy|highway|route)[ -]*)?(\d+)\b/i.exec(
    [last?.query, literal?.query, query, goal].join(' '))?.[1];
  const background = (auto = false) => startResearch(config,store,{spec,scope,enrollment,mailbox,cursor,road,auto,
    checked:cursor ? progress.checked : 0, missing:auto ? missing : 0, shortened:auto && truncated,
    seen:cursor ? [...seen].slice(-96) : [], best:candidates.slice().sort((a,b)=>b.score-a.score).slice(0,3)
      .map(c=>({...c,files:c.files.slice(0,1).map(f=>f.slice(0,75))}))});
  if (plan.research === 'start' && !reuse && !number && !tools.size) return background();
  const canPage = () => !!cursor && pages < 3 && selected == null && !reuse;
  const canRevise = proposal => {
    if (spec.files || verifyTopic || revised || !spec.terms || reuse || selected != null || pages >= 3 || cursor) return false;
    const words = value => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const allowed = words(spec.query);
    if (proposal === undefined) return allowed.length > 1;
    const retry = words(proposal);
    return retry.length > 0 && retry.length < allowed.length && retry.every(w => allowed.includes(w)) && !!searchTerms(proposal);
  };
  const mail = {
    list, address, canPage, canRevise,
    validateAddress(value, messages) { return validateAddress(value,messages,road); },
    failure(stage,error) { return trace(store,stage,failureKind(error),{view:gmailView,page:pages}); },
    async read(command, argument) {
      if (command === 'revise') {
        if (!canRevise(argument)) return;
        revised = true;
        spec.query = argument.trim();
        spec.terms = searchTerms(spec.query);
      }
      if (command === 'next' && !canPage()) return;
      pages++;
      if (reuse) {
        rows = prior.rows.map(row => ({ ...row, name:row.name || prior.name, link:row.link || prior.link }));
        cursor = prior.next?.gmail;
      } else {
        // A failed continuation must not throw away the last working cursor.
        if (pages === 1 && !continuing) {
          // Invalidate old numbers immediately. Keep the requested filters for
          // follow-ups if the first Gmail request fails.
          await change(store, 'office_inbox', () => ({enrollment, at:Date.now(), scope, folder,
            link:mailbox, rows:[], listed:false, search:spec, next:{}}), ttl);
        }
        const pageCursor = cursor?.withoutFiles ? undefined : cursor;
        if (cursor?.withoutFiles) spec.files = 'without';
        const page = spec.browse && !period && !spec.files && readState !== 'read' ?
          await smsInbox(config, store, 'gmail', spec, pageCursor) : await smsSearch(config, store, 'gmail', spec, 5, pageCursor);
        if (page.link !== mailbox) throw new MailError('Your Gmail connection changed. Start a new search.');
        if (!await permitted()) return;
        rows = [];
        for (const row of page.messages) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          rows.push({ ...safeRow(row), exactSender:row.exactSender, name:'gmail', link:page.link });
        }
        // A tentative attachment clue changes ordering, not eligibility. The
        // second pass is disjoint, with the same sender, date and tab.
        cursor = page.next || (spec.files === 'prefer' ? {link:page.link,withoutFiles:true} : undefined);
        missing += page.missingHeaders || 0;
        if (page.headerError) await trace(store,'headers',failureKind(page.headerError),{page:pages,unavailable:page.missingHeaders});
        if (page.broad) revised = true;
      }
      const messages = [];
      let protectedCount = 0;
      const report = { query:spec.query, senders, alternative:spec.alternative, period, readState, view:viewName,
        files:spec.files, found:rows.length, more:!!cursor, unavailable:missing, revised };
      if (rows.length && (!list || spec.files || verifyTopic)) {
        if (selected != null && !rows[selected]) return {reply:'Which message did you mean?'};
        const targets = selected == null ? rows : [rows[selected]];
        const eligible = targets.filter(r => !secretTopic.test(r.subject));
        if (!eligible.length && selected != null) return {reply:'These look like security messages. Open them directly in Gmail.'};
        if (!await permitted()) return;
        const result = await inspectPage(config,store,spec,targets);
        if (result.bodyError) await trace(store,'bodies',failureKind(result.bodyError),{page:pages,unavailable:result.failed});
        const accepted = result.candidates.map(c => c.row);
        messages.push(...result.messages);
        candidates.push(...result.candidates);
        protectedCount = result.protectedCount;
        truncated ||= result.truncated;
        missing += result.failed + protectedCount;
        if (list || verifyTopic) report.found = messages.length;
        if (verifyTopic && !reuse) rows = accepted;
      }
      if (!await permitted()) return;
      if (!reuse) {
        progress.pages = (progress.pages || 0) + 1;
        progress.checked = (progress.checked || 0) + messages.length;
        progress.found = (progress.found || 0) + rows.length;
      }
      const at = Date.now();
      await change(store, 'office_inbox', () => ({
        enrollment, at, scope, link:mailbox, rows, folder, selected, listed:reuse ? prior.listed : list && !spec.files && !verifyTopic,
        seen:reuse ? prior.seen : [...seen].slice(-96), progress,
        search:reuse ? last : spec, next:cursor ? { gmail:cursor } : {}
      }), ttl);
      await change(store, 'office_mail_topic', () => ({ name:'gmail', enrollment, at }), ttl);
      await trace(store,'lookup',missing ? 'partial' : rows.length || cursor ? 'ready' : 'empty',
        {view:gmailView,page:pages,checked:messages.length,unavailable:missing,protectedCount,more:!!cursor,
          shortened:truncated,senders:senders.length,attachments:!!spec.files,broader:revised});
      return { report:{...report, unavailable:missing, shortened:truncated}, messages };
    },
    async finish({ answer, clarification, failed, messages, attempts }) {
      if (!answer && !clarification && !failed && !list && !reuse && selected == null && cursor && pages === 3 &&
          !plan.checks.length && !/\b(?:quick|first page|only the first|stop after|no background|don['’]?t continue)\b/i.test(text)) {
        const progressText = 'I checked ' + messages.length + ' messages' + (missing ? ', ' + missing + ' unavailable' : '') + '. ';
        try {
          const queued = await background(true);
          if (queued) return progressText + queued;
        }
        catch { await trace(store,'queue','failed'); }
      }
      const range = period ? ' · last ' + parseInt(period,10) + ' ' +
        ({d:'day',m:'month',y:'year'})[period.at(-1)] + (parseInt(period,10) === 1 ? '' : 's') : '';
      const portion = continuing && !list && progress.checked != null ?
        ' I checked ' + messages.length + ' more this time, ' + progress.checked + ' in total.' : '';
      const position = continuing && list && progress.found ? ' · ' + progress.found + ' matches so far' : '';
      const status = (missing ? ' ' + missing + (missing === 1 ? ' match was' : ' matches were') + ' unavailable.' : '') +
        (truncated ? ' I used excerpts for long messages.' : '');
      const remaining = cursor?.withoutFiles ? ' I can also check emails without attachments.' :
        cursor ? ' There are more matches to check.' : continuing ? ' I reached the end of this search.' : '';
      const limits = status + remaining;
      const broader = revised ? ' I also tried fewer keywords.' : '';
      const context = spec.files === 'without' ? ' · without attachments' : spec.files ? ' · with attachments' : '';
      const senderScope = senders.length && !spec.alternative ? ' · ' + senders.length + (senders.length === 1 ? ' sender' : ' senders') + ' only' : '';
      const header = 'Gmail · ' + viewName + range + senderScope + context + position + (revised ? ' · broader matches' : '');
      if (list && !spec.files && !verifyTopic && rows.length) return header + '\n' +
        rows.map((r,i) => (i+1) + '. ' + r.subject + (r.from ? ' · ' + r.from : '')).join('\n') + limits;
      if (answer) return answer + broader + portion + limits;
      // If a fact couldn't be proven, give the owner actual leads. Preserve
      // numbering even when the strongest candidate came from an earlier page.
      if (!reuse && selected == null && !address && candidates.length && (spec.files || !clarification)) {
        const options = candidates.filter(item => spec.files || item.topicMatch || item.score >= 2)
          .sort((a,b) => b.score - a.score).slice(0, list ? 5 : 3);
        if (options.length) {
          const saved = await change(store, 'office_inbox', old => old?.enrollment === enrollment && old.scope === scope &&
            old.rows?.every(r => r.link === mailbox) && {...old, rows:options.map(o=>o.row), listed:list}, ttl);
          if (!saved || !await permitted()) return;
          const count = portion || 'I checked ' + messages.length + (messages.length === 1 ? ' email.' : ' emails.');
          const lead = list ? header : count.trim() + ' Possible matches in ' + viewName + range +
            (spec.files === 'without' && !options.some(item => item.files.length) ? ' · including mail without attachments' : '');
          const note = options.some(item => item.files.length) ? '\nI checked filenames only.' : '';
          return lead + '\n' + candidateList(options) + note + limits;
        }
      }
      if (clarification) return ask(portion ? portion.trim() + ' ' + clarification : clarification);
      let outcome;
      if (failed) outcome = 'I couldn’t verify the Gmail results' + (messages.length && !continuing ? ' after checking ' + messages.length + (messages.length === 1 ? ' message.' : ' messages.') : '.');
      else if (continuing && messages.length) outcome = 'I still couldn’t verify that.';
      else if (messages.length) outcome = 'I couldn’t verify that in the ' + messages.length + ' Gmail ' +
        (messages.length === 1 ? 'message' : 'messages') + ' I checked.';
      else if (missing) outcome = 'Gmail found matches but I couldn’t inspect their contents.';
      else if (cursor || !attempts.length) outcome = 'I haven’t finished checking ' + viewName + '.';
      else outcome = (next && !changed ? 'I found no new matches in ' : 'I found no matches in ') + viewName + range + senderScope + context + '.';
      outcome += broader + portion + limits;
      if (Date.now() >= deadline || plan.checks.includes('web')) return outcome;
      return fallback({ ...plan, address }, ownerTexts, outcome, permitted);
    }
  };
  return runTask({question, text, tools, permitted, mail, deadline});
}

// Short-lived handoff across tools. Full mail bodies, links to provider
// resources, OAuth state, notes and photos never enter this document.
export async function conversation(text, env) {
  text = cleanAddressLinks(text);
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
    (!inbox.link || inbox.link === mailbox) &&
    inbox.rows?.every(r => (r.name || inbox.name) === 'gmail' && (r.link || inbox.link) === mailbox) ? inbox : undefined;
  let pendingList = null, mailPending = false, lastMail = false, pending = 0, privateTurn = true, commuteReply = false;
  const waiting = turns.length ? data.pending || 0 : 0;
  const history = { turns, reminderTimes:reminderClock(), pendingClarification:!!waiting || !!(turns.length && data.mailPending), earlierConversation:scope.prior.slice(-12), project:scope.tag, gmailEnabled:enabled, tampaTime:new Date().toLocaleString('en-US', {timeZone:'America/New_York'}),
    matches: previous && { backgroundResult:previous.backgroundResult, query: previous.search?.query, goal:previous.search?.question, address:previous.search?.address,
      gmailView:previous.search?.gmailView, hasMore: !!previous.next?.gmail, selected:previous.selected == null ? undefined : previous.selected + 1,
      period:previous.search?.period, senders:previous.search?.senders, readState:previous.search?.readState,
      files:previous.search?.files, progress:previous.progress, listed:previous.listed,
      alternative:previous.search?.alternative, subjects:previous.rows.map(r => r.subject) } };
  async function remember(reply) {
    if (!await enrolled()) return;
    reply = reply.replace(/https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/\S+|rfc822msgid:\S+/gi, '[Gmail reference]');
    if (commuteReply) reply = reply.replace(/https:\/\/www\.google\.com\/maps\/dir\/\?\S+/g, '[directions link]');
    await change(store, key, () => ({ scope:scope.key, enrollment, at:Date.now(), gmail:enabled, mailbox, pending, mailPending, pendingList, lastMail, privateTurn,
      fallback:modelUsage.getStore()?.fallback, turns:append(turns, text, reply) }), privateTurn ? ttl : daySeconds);
  }
  async function run(explicitWatch) {
    const plan = await planTurn(text, history);
    // The model still sees the turn. A complete wake command cannot become
    // a reminder, a chat reply or a replay of an unrelated pending request.
    const wake = directWake(text);
    if (wake && (wake.kind !== 'zone' || plan.action === 'alarm' ||
        turns.at(-1)?.content?.includes('wake-up'))) {
      return {action:'alarm', turns};
    }
    if (plan.research === 'status' || (plan.research === 'cancel' && /\b(cancel|stop|end|abort|quit)\b/i.test(text))) {
      return { reply:await controlResearch(store,plan.research) };
    }
    const active = previous?.search && data?.lastMail && turns.length;
    // A pasted replacement list can arrive on its own after a request
    // for senders. Reuse only the immediately pending owner's constraints.
    const correction = turns.length && data.pendingList && onlyAddresses(text);
    if (correction) {
      Object.assign(plan,{action:'search',senderEdit:'onlyThese',senderMode:'from',resume:true,
        research:data.pendingList,number:0,mailLocator:false,replacement:text});
    }
    const edit = senderEdit(text, plan);
    if (edit && ['answer','search','next','inbox','clarify','chat','other'].includes(plan.action) &&
        (active || plan.action === 'search' || plan.action === 'next')) {
      Object.assign(plan,{action:'search',refineMail:true,checks:[],publicQuery:'',number:0,resume:!!correction});
    }
    if (plan.mailLocator) {
      Object.assign(plan,{action:'answer',checks:[],publicQuery:'',research:'none',resume:false});
    }
    plan.continueMail = !plan.mailLocator && !edit && !!active && resumeMail(text, plan, previous);
    if (plan.continueMail) {
      Object.assign(plan,{action:'next', checks:[], number:0, publicQuery:'', address:!!previous.search.address, resume:false});
    }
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
        const ask = (question, needsList) => {
          mailPending = true;
          if (needsList) pendingList = plan.research;
          return question;
        };
        const reply = await lookup(plan, request, previous, ownerTexts, { ...env, scope:scope.key, mailbox, deadline, ask }, tools);
        return { reply };
      }
      catch (error) {
        await trace(store,'lookup',failureKind(error));
        if (plan.mailLocator) return {reply:'I couldn’t verify a link for that Gmail result. Please refresh the list.'};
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
      if (reminder?.operation==='schedule' && reminder.appointmentTime) {
        const appointment=plannedAppointment(reminder,resumed || text);
        return appointment ? {action:'reminder',appointment} :
          {reply:'What date, call time and appointment time should I use? Nothing changed.'};
      }
      return reminder ? { action:'reminder', reminder } : { reply:'Please tell me the reminder and when to call. Nothing changed.' };
    }
    return { action:plan.action, turns, resumed };
  }
  return { remember, run, previousFallback:turns.length ? data.fallback : undefined };
}
