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
