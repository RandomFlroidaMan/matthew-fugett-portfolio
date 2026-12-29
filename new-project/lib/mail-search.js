// Gmail tabs are search constraints inside INBOX. Keep them separate from
// folder names so opening and filing still use the original Gmail label.
export const gmailViews = ['primary', 'promotions', 'social', 'updates', 'forums', 'inbox', 'all'];
export const gmailViewName = view => view === 'all' ? 'All Mail' : view === 'inbox' ? 'all inbox tabs' :
  view[0].toUpperCase() + view.slice(1);
export function gmailCategory(view = 'primary') {
  if (!gmailViews.includes(view)) throw new RangeError('Unknown Gmail view.');
  return ['all', 'inbox'].includes(view) ? '' : 'category:' + view;
}

// Also support explicit scopes when the model is unavailable. A keyword in
// the topic (e.g. "emails about software updates") should not select a tab.
export function requestedView(text, planned) {
  if (/\b(?:in|within|search|check) (?:my |the )?primary\b/i.test(text)) return 'primary';
  const scope = text.toLowerCase().split(/\b(?:for|about|mentioning|containing|regarding)\b/)[0];
  if (/\b(?:primary only|only (?:my )?primary|primary (?:tab|inbox))\b/.test(scope)) return 'primary';
  // A bare "my inbox" or a planner guess is not permission to broaden.
  if (/\b(?:not|never|don['’]t|do not|exclude|skip)\b.{0,24}\b(?:all|other|everywhere|archive|promotions|social|forums|updates)\b/i.test(text)) return 'primary';
  if (planned === 'inbox' && /\b(?:tabs?|categories|whole|entire|full|unfiltered|everything|every|across|outside|beyond)\b/i.test(text)) return planned;
  if (planned === 'all' && /\b(?:all|anywhere|everywhere|everything|every|entire|whole|unfiltered|archive[ds]?|sent|folders?|outside|beyond)\b/i.test(text)) return planned;
  if (gmailViews.includes(planned) && !['primary','inbox','all'].includes(planned) && text.toLowerCase().includes(planned)) return planned;
  if (/\b(?:all (?:my )?(?:gmail |inbox )?(?:tabs|categories)|(?:whole|entire|unfiltered|full) inbox)\b/.test(scope)) return 'inbox';
  if (/\b(?:all (?:of )?(?:my )?(?:gmail |unread )?(?:e-?mails?|mail|messages?|gmail)|(?:all|every) folders?|everywhere|(?:include|including) archived)\b/.test(scope)) return 'all';
  return /\b(?:in |my |the |check |show |search |open |category:)(primary|promotions|social|updates|forums)\b/.exec(scope)?.[1] ||
    /\b(primary|promotions|social|updates|forums) (?:tab|category|inbox)\b/.exec(scope)?.[1] ||
    (planned === 'primary' ? planned : undefined);
}

// Parse the request separately from its topic. A search for "work boots"
// must never switch to the owner's work account.
export function searchRequest(text) {
  const request = text.trim().replace(/\s+/g, ' ').replace(/[.?!]+$/, '')
    .replace(/^(?:(?:can|could|would|will) you |(?:do I have|have I (?:got|received)|are there) )?(?:please )?/i, '');
  const match = /^(?:(?:check|look (?:through|in|for)|search(?: through)?|find|show|list|read|pull up)(?: me)? )?((?:all |any |my |the |of |unread |personal |work |gmail |outlook |primary |promotions |updates |social |forums |microsoft(?: 365)? )*(?:e-?mails?|mail|messages?|inbox|gmail|outlook|microsoft(?: 365)?)) (?:for|from|about|regarding|mentioning|containing|related to|on) (.+)$/i.exec(request);
  if (!match) return;
  const [, scope, topic] = match;
  // A trailing request describes what to extract, not words the sender wrote.
  const detail = /[.,!?;\s]+(?:i (?:need|want)(?: to (?:find|get|see|know))?|(?:can|could|would) you (?:find|get|give me|tell me)|(?:please )?(?:find|give me|tell me)|what(?:'s|’s| is)) (?:me )?(?:the |their |its )?(?:full |exact |street |physical |mailing )*address$/i.exec(topic);
  const query = detail ? topic.slice(0, detail.index) : topic;
  return {
    account: /\b(?:outlook|microsoft|work)\b/i.test(scope) ? 'microsoft' :
      /\b(?:personal|gmail)\b/i.test(scope) ? 'gmail' : undefined,
    unread: /\bunread\b/i.test(scope), folder: /\binbox\b/i.test(scope) ? 'inbox' : 'all',
    query: query.trim(), ...(detail && { address: true })
  };
}

// Only literal search terms reach the providers. Include common joined
// spellings of multi-word names, but keep location/number filters distinct.
export function searchTerms(query) {
  const parts = query.normalize('NFKC').split(/\s+(?:in|on|near|at|with|for|about|from|and)\s+/i);
  const groups = parts.map(part => part.match(/[\p{L}\p{N}]+(?:[.@_-][\p{L}\p{N}]+)*/gu) || []).filter(words => words.length);
  if (!groups.length || query.length > 180 || groups.flat().length > 20) return;
  const [first, ...rest] = groups;
  const variants = [first];
  if (first.length >= 2 && first.length <= 4 && first.every(word => /^\p{L}+$/u.test(word))) {
    variants.push([first.join('')]);
    if (first.length > 2) variants.push([first[0] + first[1], ...first.slice(2)]);
  }
  return { variants, extra: rest.flat() };
}

export function providerQuery({ variants, extra }, google, unread, broad = false) {
  const join = google ? ' ' : ' AND ';
  const term = word => google ? (word.toLowerCase() === 'florida' ? '{"Florida" "FL"}' : '"' + word + '"') : word;
  const group = words => words.length === 1 ? term(words[0]) : '(' + words.map(term).join(join) + ')';
  const names = variants.map(group);
  const subject = names.length === 1 ? names[0] : '(' + names.join(' OR ') + ')';
  return [unread && (google ? 'is:unread' : 'isread:false'), subject,
    ...(broad ? [] : extra.map(term))].filter(Boolean).join(join);
}

export const moreResults = /^(?:show (?:me )?)?(?:more(?: (?:emails?|results|matches))?|next (?:page|results|emails?))[.!?]*$/i;
export const mailQuestion = /^(?:(?:can|could|would) you )?(?:please )?(?:(?:read|open|summari[sz]e|explain)(?: me)? (?:it|that|this|that one|this one|the email)(?: to me)?|what (?:does|did) (?:it|that|the email|that one) say.*|what(?:'s|’s| is) (?:the )?(?:due date|deadline|amount due|address|total|balance|next step)\b.*|(?:is|does|did|when|where|how much|who|which|what|why|can you)\b.*\b(?:it|that one|that email|this email|that message|the email)\b.*)[.!?]*$/i;

// Refinements only apply while the last topic was mail, never in a project.
export function refinement(text) {
  const line = text.trim().replace(/[.?!]+$/, '');
  const account = /^(?:what about|how about|check|try|search|and) (?:my )?(work|outlook|gmail|personal|microsoft(?: 365)?)(?: too| instead)?$/i.exec(line);
  if (account) return { account: /work|outlook|microsoft/i.test(account[1]) ? 'microsoft' : 'gmail' };
  const filter = /^(?:only (?:show )?(?:the )?(?:ones|emails|those) (?:with|about|mentioning|from)|narrow (?:it|that|those) (?:down )?to|filter (?:by|for)) (.+)$/i.exec(line);
  if (filter) return { filter: filter[1] };
}

// These filters are application-owned. Model search terms never become Gmail
// operators. A new time or read filter starts a new cursor, even on "next".
const counts = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve'];
export function mailWindow(text) {
  const match = /\b(?:back|past|last|previous|within|over|for|through)\s+(?:the\s+)?(\d+|[a-z]+)\s*(days?|weeks?|months?|years?)\b|\b(\d+|[a-z]+)\s*(days?|weeks?|months?|years?)\s+(?:back|ago)\b/i.exec(text);
  if (!match) return;
  const raw = (match[1] || match[3]).toLowerCase();
  const n = /^\d+$/.test(raw) ? Number(raw) : counts.indexOf(raw);
  if (n < 1 || n > 3650) return;
  const unit = (match[2] || match[4])[0].toLowerCase();
  return unit === 'w' ? n * 7 + 'd' : n + unit;
}

const emailPattern = /[a-z0-9_+%-]+(?:\.[a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
// Some clipboard apps annotate an address as a URI. Query parameters
// such as cc and bcc never belong in the owner's sender list.
export function cleanAddressLinks(text) {
  return text.replace(/\b(?:mailto|sendto):\s*([a-z0-9_.+%-]+(?:@|%40)[a-z0-9.-]+)(?:\?[^\s<>)]*)?/gi,
    (_,email) => email.replace(/%40/i,'@'));
}

export function onlyAddresses(text) {
  return addresses(text).length > 0 && !text.replace(emailPattern,'').replace(/\band\b|[\s,;.<>()*\[\]•-]/gi,'');
}

const addresses = text => [...new Set((text?.toLowerCase().match(emailPattern) || []))];
const bothStates = /\b(?:read|unread|opened|open|unopened)\s*(?:,?\s*(?:and|or|&|\/|and\/or)\s*)+(?:unread|read|unopened|opened|open)\b/i;
const priorSender = /\b(?:those|that|same|these|previous|earlier|their|this)\s+(?:e-?mail\s+)?(?:address(?:es)?|senders?)\b|\bfrom (?:them|him|her)\b/i;
const timeOnly = /^(?:please\s+)?(?:(?:check|search|look|go|try|extend|how about|what about|and|further|the|past|last|previous|within|over|for|back|through|to|in|my|primary|inbox|gmail)\s+)+\w+\s*(?:days?|weeks?|months?|years?)(?: back| ago)?(?: in (?:my )?(?:primary|inbox|gmail))?[.!?]*$/i;

export function isWindowChange(text) {
  return !!mailWindow(text) && timeOnly.test(text.trim());
}

// A sender edit may use addresses typed by the owner and the saved search
// filter. Never merge addresses from displayed matches or assistant replies.
export function senderEdit(text, plan) {
  const input = text.replace(/\s+/g,' ');
  const supplied = addresses(input);
  const noun = /\b(?:senders?|e-?mails?(?: address(?:es)?)?|address(?:es)?)\b/i;
  const prior = /\b(?:those|these same|same|previous|original|earlier|prior|first)\b.{0,28}\b(?:addresses|senders|e-?mails?)\b|\b(?:addresses|senders|e-?mails?)\s+(?:that |which )?I (?:just )?(?:sent|gave|listed|shared|mentioned|provided)\b/i.test(input);
  const add = supplied.length && (/\b(?:add|include|plus|also (?:use|check|from))\b/i.test(input) ||
    ['add','onlyPreviousPlus'].includes(plan.senderEdit));
  const only = /\b(?:only|solely|exclusively|just use|limit (?:it |this )?to|restrict (?:it |this )?to)\b/i.test(input) &&
    !/\bonly (?:the )?(?:unread|read|unopened|opened|messages with|emails with|with attachments|in primary)\b/i.test(input);
  // 'Only include mail from A and B' supplies a complete list. The
  // unrelated 'include read and unread' must not turn it into an addition.
  if (supplied.length && !prior && (plan.senderEdit === 'onlyThese' ||
      /\bonly (?:include|check|search|show|use|consider)\b[^.!?@]{0,60}\b(?:from|senders?|addresses)\b/i.test(input))) return 'onlyThese';
  if ((prior || add) && only) return 'onlyPrevious';
  if (prior && add) return plan.senderEdit === 'onlyPreviousPlus' ? 'onlyPrevious' : 'add';
  if (only && supplied.length && /\b(?:use|from|senders?|addresses?)\b/i.test(input)) return 'onlyThese';
  if (plan.senderEdit === 'onlyPrevious' && (prior || noun.test(input))) return 'onlyPrevious';
  if (add && (plan.refineMail || plan.senderEdit === 'add' || plan.senderEdit === 'onlyPreviousPlus')) {
    return plan.senderEdit === 'onlyPreviousPlus' ? 'onlyPrevious' : 'add';
  }
}

function editedSearch(text, edit, previous, replacement) {
  const saved = previous?.search;
  const old = edit === 'onlyThese' ? [] : saved?.senders || [];
  const count = /\b(?:the |those |original |previous )?(one|two|three|four|five|six|\d+) (?:e-?mails? )?(?:addresses|senders)\b/i.exec(text)?.[1]?.toLowerCase();
  if (edit !== 'onlyThese' && (!old.length || (count && old.length !== (Number(count) || counts.indexOf(count))))) {
    return {needsList:true,ask:'Which earlier sender addresses should I include? I don’t have a matching saved list.'};
  }
  const senders = [...new Set([...old,...addresses(replacement || text)])];
  if (!senders.length || senders.length > 6) return {needsList:true,ask:'Which one to six sender addresses should I use?'};
  const keepTopic = edit === 'add';
  return {prior:previous, senders, changed:true, edit,
    period:mailWindow(text) || saved?.period, readState:bothStates.test(text) ? 'both' : saved?.readState || 'both',
    query:keepTopic ? saved.query || '' : '', alternative:keepTopic && !!saved.alternative};
}

export function gmailFilters(text, plan, previous) {
  if (plan.replacement) return editedSearch(text,'onlyThese',previous,plan.replacement);
  const edit = senderEdit(text, plan);
  if (edit) return editedSearch(text, edit, previous);
  const last = previous?.search;
  const window = mailWindow(text);
  const dateOnly = isWindowChange(text);
  const refer = !dateOnly && (priorSender.test(text) || plan.senderMode.startsWith('previous'));
  const explicit = addresses(text);
  const from = explicit.length && (refer || /\bfrom\b/i.test(text) || plan.senderMode.startsWith('from'));
  const refine = dateOnly || refer || plan.refineMail || ['next','answer'].includes(plan.action);
  const prior = refine ? previous : undefined;
  const previousSpec = prior?.search;
  const both = bothStates.test(text);
  const state = both ? 'both' : /\b(?:only (?:the )?)?(?:unread|unopened)\b/i.test(text) ? 'unread' :
    /\b(?:already (?:read|opened)|(?:read|opened) only|only (?:the )?(?:read|opened))\b/i.test(text) ? 'read' : undefined;
  const readState = state || previousSpec?.readState || (previousSpec?.unread || plan.unread ? 'unread' : 'both');
  const period = window || previousSpec?.period;
  const changed = !!window || !!state || !!from || refer || (plan.refineMail && plan.action === 'search');
  const keep = dateOnly || (!from && !refer && ['next','answer'].includes(plan.action)) ||
    (!!prior && !from && !refer && !plan.query.trim());
  let senders = previousSpec?.senders || [];
  if (from) senders = explicit;
  else if (refer) {
    if (!senders.length) senders = addresses(last?.query);
    if (!senders.length && previous?.rows?.length) {
      const rows = previous.selected == null ? previous.rows : [previous.rows[previous.selected]];
      const options = addresses(rows.map(row => row?.from).join(' '));
      if (options.length === 1 && rows.every(row => addresses(row?.from).length === 1)) senders = options;
    }
    if (!senders.length) return { ask:'Which sender address should I use? I don’t have a clear match for that sender.' };
  }
  if (senders.length > 6) return { ask:'Which six sender addresses should I check first?' };
  if (dateOnly && !last) return { ask:'What sender or topic should I check for that time period?' };
  const either = senders.length && (/\b(?:and\/or|or)\s+(?:(?:e-?mails?|messages?)\s+)?(?:pertaining to|about|regarding|related to|concerning|mentioning)\b/i.test(text) || plan.senderMode.endsWith('Or'));
  const alternative = keep ? previousSpec?.alternative : !!either;
  let query = keep ? previousSpec?.query : plan.query.trim();
  if (!keep && senders.length) {
    // Keep just the topic even if the planner repeated a sender or the request.
    const topic = /\b(?:and\/or|or|and)\s+(?:e-?mails?\s+|messages?\s+)?(?:pertaining to|about|regarding|related to|concerning|mentioning)\s+([^.!?\n]+)/i.exec(text);
    query = query.replace(emailPattern,' ').trim().replace(/^(?:from|or|and|about)(?:\s+|$)/i,'').trim();
    if (topic && (alternative || !query || /\b(?:addresses|sender|months|unopened|pertaining|and\/or)\b/i.test(query))) query = topic[1].split(/\s+(?:in (?:my )?primary|(?:for|within|over) the (?:last|past)|with (?:an? )?attachments?)\b/i)[0].trim();
    if (alternative && !query) return { ask:'Which topic should I search for alongside the sender?' };
  }
  return { prior, period, senders, alternative, readState, query, changed, dateOnly };
}

export function gmailQuery(spec, broad = false) {
  const { senders = [], terms, readState, unread, period } = spec;
  const topic = terms ? providerQuery(terms, true, false, broad) : '';
  const sender = senders.map(email => {
    if (addresses(email)[0] !== email) throw new RangeError('Invalid sender.');
    return 'from:' + email;
  }).join(' OR ');
  if (period && !/^\d{1,5}[dmy]$/.test(period)) throw new RangeError('Invalid search period.');
  const filters = [gmailCategory(spec.gmailView),
    spec.files === 'without' ? '-has:attachment' : ['prefer','required'].includes(spec.files) && 'has:attachment', period && 'newer_than:' + period,
    readState === 'read' ? 'is:read' : (unread || readState === 'unread') && 'is:unread'];
  if (sender && topic && spec.alternative) filters.push('(' + sender + ' OR (' + topic + '))');
  else filters.push(senders.length > 1 ? '(' + sender + ')' : sender, topic);
  return filters.filter(Boolean).join(' ');
}

// A pending search is a saved Gmail query. "Check those" after an unfinished
// investigation means advance it. A numbered selection or a new filter still
// goes through the planner. Do not reconstruct a cursor's query from a summary.
export function resumeMail(text, plan, previous) {
  if (!previous?.search || !previous.next?.gmail || !['answer','search','next','other','inbox','chat','clarify'].includes(plan.action)) return false;
  const line = text.toLowerCase().trim().replace(/[!?.]+$/, '').replace(/^(?:(?:yes|ok|okay)[, ]+)?(?:(?:can|could|would) you )?(?:please )?/, '');
  if (/^(?:keep (?:looking|digging|going|searching|checking)|continue(?: (?:searching|looking|checking))?|go on|(?:check|search|look through|review|read|try|show)(?: me)? (?:the )?(?:remaining|rest|others|next|more)(?: (?:ones|messages|matches|results|emails))?|more|next(?: page)?)$/.test(line)) return true;
  if ((!previous.listed || previous.next.gmail.withoutFiles) && /^(?:(?:go ahead and )?(?:check|look (?:at|through)|review|try|search through|go through) (?:those|them)(?: too)?|yes(?: please)?)$/.test(line)) return true;
  if (plan.number || mailWindow(text) || requestedView(text) || addresses(text).length ||
      /\b(?:attachments?|attached|unread|unopened|opened|read only|instead|restart|start over|change|filter|only|from|about|including|without)\b/i.test(text)) return false;
  return plan.action === 'next' || plan.continueMail;
}

export function fileFilter(text, plan) {
  if (!/\b(?:attachments?|attached|files?|pdfs?|spreadsheets?|documents?)\b/i.test(text)) return;
  if (/\b(?:prioriti[sz]e|prefer|favor|first check)\b.{0,35}\b(?:attachments?|attached|files?)\b/i.test(text) &&
      !/\bonly (?:emails? |messages? )?with attachments?\b/i.test(text)) return 'prefer';
  if (/\b(?:regardless|with or without|ignore|forget|don't require|do not require)\b/i.test(text)) return 'clear';
  if (plan.mailFiles !== 'none') return plan.mailFiles;
  if (/\b(?:attachments?|attached)\b/i.test(text)) return /\b(?:think|might|maybe|probably|possibly|may have|not sure)\b/i.test(text) ? 'prefer' : 'required';
}
