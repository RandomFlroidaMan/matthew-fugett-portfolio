import { ModelError } from './assistant.js';
import { change } from './private.js';
import { contactPhone, emailAddress, searchIphoneContacts } from './iphone-contacts.js';
import { gmailViewName, requestedView, searchRequest, searchTerms, moreResults, mailQuestion, refinement } from './mail-search.js';
import { MailError, smsSearch, fileSmsMessage, folders, officeConnection, smsInbox, smsMessage, trashInboxMessage, verifySmsMail } from './mail.js';

const defaults = { mail: [], calendar: 'calendar-google', zone: 'America/New_York', minutes: 30 };
const calendars = ['calendar-google', 'calendar-microsoft'];
const mailboxes = ['gmail', 'microsoft'];
const names = {
  gmail: 'Gmail', microsoft: 'Microsoft 365',
  'calendar-google': 'Google Calendar', 'calendar-microsoft': 'Outlook Calendar'
};
const minute = 60000;
const day = 24 * 60 * minute;
const referenceTTL = 15 * 60;
const clean = (value, max) => String(value || '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const calendarAPI = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const graph = 'https://graph.microsoft.com/v1.0/me';
export const secretTopic = /\b(?:verification code|one[- ]time (?:code|password)|security code|reset (?:your )?password|sign[- ]in (?:code|link)|passcode|authenticate|magic link)\b/i;

function validatedSettings(body) {
  const { mail, calendar, zone, minutes } = body;
  if (!Array.isArray(mail) || mail.some(name => !mailboxes.includes(name)) || mail.length > 2 ||
      !calendars.includes(calendar) || typeof zone !== 'string' || zone.length > 85 ||
      !Number.isInteger(minutes) || minutes < 5 || minutes > 240) {
    throw new RangeError('Choose valid accounts, a time zone, and a meeting length between 5 and 240 minutes.');
  }
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); }
  catch { throw new RangeError('Use an IANA time zone such as America/New_York.'); }
  return { mail: [...new Set(mail)], calendar, zone, minutes };
}

// Pause previously selected Microsoft mail until the owner explicitly opts
// back in. Never grant Gmail implicitly or change calendar/contact permissions.
function activeSettings(saved) {
  const settings = { ...defaults, ...saved };
  if (saved?.microsoftTextOptIn !== true) {
    settings.mail = settings.mail.filter(name => name !== 'microsoft');
  }
  return settings;
}

export async function officeSettings(body, store) {
  if (body.action === 'office-read') return activeSettings((await store.get('office_settings')).data);
  const settings = validatedSettings(body);
  return change(store, 'office_settings', () => ({
    ...settings, microsoftTextOptIn: settings.mail.includes('microsoft')
  }));
}

const trashCommand = /^(?:#trash\s+|(?:trash|delete)\s+(?:email|message)\s+(?:number\s+)?)#?([1-5])[.!?]?$/i;
const filingCommand = /^(?:(?:can|could|would) you )?(?:please )?#?(move|file|label)\s+(?:email\s+|message\s+|the\s+)?(#?[1-5]|first|second|third|fourth|fifth)(?:\s+one)?\s+(?:(?:to|into|as|with)\s+)?(.+?)[.!?]?$/i;
const filingQuestion = /^(?:(?:can|could|would) you )?(?:please )?(?:move|file|label)\b.{0,100}\b(?:emails?|messages?|gmail|inbox|folder)\b/i;
const mailCheck = /^(?:#mail\s+status|(?:can|could|do) you (?:see|read|access|get into) (?:my |the )?(?:(?:personal |work )?(?:gmail|outlook|microsoft(?: 365)?)(?: inbox| mail)?|inbox|email|mailbox|shit|stuff)(?: now)?)[.!?]*$/i;
const mailFollowUp = /^(?:can you see (?:it|them)(?: now)?|can you access (?:it|them)(?: now)?|what about (?:work|outlook|gmail|personal)|show me(?: my email)?)[.!?]*$/i;
const inboxCommand = /^(?:#(?:inbox|mail)(?:\s+(?:gmail|personal|work|outlook|microsoft(?: 365)?))?|(?:check|show|open|list)(?: me)? (?:my |the )?(?:personal |work )?(?:gmail|outlook|microsoft(?: 365)?|email|inbox)(?: inbox)?)[.!?]*$/i;
const tabCommand = /^(?:please )?(?:show|check|search|open|list|read)(?: me)? (?:my |the )?(?:gmail )?(?:primary|promotions|updates|social|forums|all (?:inbox )?tabs|all mail)(?: tab| inbox)?[.!?]*$/i;
const listMail = /^(?:(?:can|could|would) you )?(?:please )?(?:read|show|list|check)(?: me)? (?:my |the )?(?:unread )?(?:(?:gmail|outlook|work|personal|microsoft(?: 365)?) )?(?:emails|inbox|mail)[.!?]*$/i;
// A provider can itself name a message ("read my latest Gmail"). Use the
// same recognizer for routing and execution so these requests bypass chat.
function asksForLatestMail(text) {
  const request = text.toLowerCase().replace(/\s+/g, ' ').trim()
    .replace(/[.!?]+$/, '').replace(/,? please$/, '');
  const match = /^(?:(?:can|could|would|will) you )?(?:please[, ]+)?(?:read|summarize|open|show|check)(?: me)? (?:my |the )?(?:latest|newest|last|most recent) (?:unread )?(.+)$/.exec(request);
  if (!match) return false;
  const target = match[1];
  if (/^(?:gmail|outlook|microsoft 365)$/.test(target)) return true;
  if (/^(?:gmail|personal|work|outlook|microsoft(?: 365)?) (?:e-?mail|mail|message)$/.test(target)) return true;
  return /^(?:e-?mail|mail|message)(?: (?:in|from|on) (?:my )?(?:gmail|work|outlook|microsoft(?: 365)?)(?: inbox)?)?$/.test(target);
}
const mailboxFrom = text => /\b(?:work|outlook|microsoft)\b/i.test(text) ? 'microsoft' :
  /\b(?:gmail|personal)\b/i.test(text) ? 'gmail' : undefined;
const folderNames = new Map([
  ['inbox', 'inbox'], ['should delete', 'review'], ['recommended to delete', 'review'], ['review', 'review'],
  ['check first', 'check'], ['needs attention', 'check'], ['bills management', 'bills'], ['bill management', 'bills'],
  ['bills', 'bills'], ['billing', 'bills'], ['personal','personal'], ['work','work'], ['looks personal','flag']
]);
const folderFrom = text => folderNames.get(clean(text, 120).toLowerCase().replace(/^the | folder$/g, ''));
const folderCommand = /^(?:#folder\s+|(?:show|open|list)(?: me)?\s+(?:my |the )?(?:gmail )?(?:folder )?(?!inbox\b))(.+?)[.!?]?$/i;
const filingHint = 'List your Gmail messages first. Then text “move 1 to Check First” or “label 1 Bills Management”.';

export async function recentMailAccount(text, store, enrollment, now = Date.now()) {
  const { data } = await store.get('office_mail_topic');
  if (!refinement(text) && !mailFollowUp.test(text) && !moreResults.test(text) && !mailQuestion.test(text)) {
    // An unrelated project, chat or alarm must not inherit an email pronoun.
    if (data?.enrollment === enrollment) await change(store, 'office_mail_topic', () => ({}), referenceTTL);
    if (/^#?forget$/i.test(text)) await change(store, 'office_inbox', () => ({}), referenceTTL);
    return;
  }
  return data?.enrollment === enrollment && now - data.at < referenceTTL * 1000 ? data.name : undefined;
}

export function officeIntent(text) {
  if (refinement(text) && !inboxCommand.test(text)) return false;
  if (searchRequest(text) || readNumber(text) || trashCommand.test(text) || filingCommand.test(text) || filingQuestion.test(text) || mailCheck.test(text) ||
      inboxCommand.test(text) || tabCommand.test(text) || listMail.test(text) || asksForLatestMail(text) ||
      folderFrom(folderCommand.exec(text)?.[1]) ||
      /^#(?:inbox|mail|read|trash|move|file|label|folder|calendar|contact)(?:\s|$)/i.test(text)) return true;
  if (/^#/.test(text) || /\b(?:wake[- ]?ups?|alarms?|wake me|morning calls?|call me at)\b/i.test(text)) return false;
  // Route less formulaic mailbox requests before project and general chat.
  if (/\b(?:gmail|outlook|e-?mails?|mailbox)\b/i.test(text) &&
      /\b(?:check|find|look|search|read|see|receive[ds]?|got|sent|from|about|show|list|latest|newest|unread|any|access)\b/i.test(text)) return true;
  if (/^(?:(?:can|could|would|will) you )?(?:please )?(?:read|show|find|search|check|open|summarize|list)\b.*\b(?:gmail|outlook|microsoft 365|e-?mails?)\b/i.test(text)) return true;
  return /^(?:(?:can|could|would) you )?(?:please )?(?:summarize|open|read) (?:email|message|the (?:first|second|third|fourth|fifth) (?:email|message|one))\b/i.test(text) ||
    /\b(?:my (?:inbox|emails?|calendar|agenda)|unread (?:emails?|messages)|inbox|calendar invite|calendar event|address book|contacts?)\b/i.test(text) ||
    /^(?:(?:can|could|would) you )?(?:please )?(?:invite\b|(?:book|schedule|set up) (?:a |the )?(?:meeting|appointment|event|lunch|call)\b)/i.test(text);
}

async function providerRequest(url, access, { body, write = false } = {}) {
  const res = await fetch(url, {
    method: write ? 'POST' : 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(9000),
    headers: { Authorization: 'Bearer ' + access,
      ...(write ? { 'Content-Type': 'application/json' } : { Prefer: 'outlook.timezone="UTC"' }) },
    ...(write && { body: JSON.stringify(body) })
  });
  if (!res.ok) {
    if ([401, 403].includes(res.status)) throw new OfficeError('The provider denied access. Check your calendar and contacts connection in AEGIS.');
    if (res.status === 429) throw new OfficeError('The provider is limiting requests. Try again in a minute.');
    throw new OfficeError('The calendar provider did not confirm the request. Check your calendar before retrying.');
  }
  return res.json();
}

const localClock = zone => new Intl.DateTimeFormat('sv-SE', {
  timeZone: zone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23'
});

export function officeTime(local, zone) {
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(local)) throw new OfficeError('Give a specific date and time with AM or PM.');
  const formatter = localClock(zone);
  const wall = Date.parse(local + ':00Z');
  const offsets = new Set();
  for (const sample of [wall - day, wall, wall + day]) {
    const formatted = formatter.format(sample).replace(' ', 'T');
    offsets.add(Date.parse(formatted + ':00Z') - sample);
  }
  const matches = [...offsets].map(offset => wall - offset)
    .filter(instant => Number.isFinite(instant) && formatter.format(instant).replace(' ', 'T') === local);
  if (matches.length !== 1) throw new OfficeError('That local time is invalid or occurs twice. Pick another time.');
  return matches[0];
}

const display = (instant, zone) => Number.isFinite(instant)
  ? new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit' }).format(instant) : 'Time unavailable';

const contactAccounts = { gmail: 'calendar-google', '365': 'calendar-microsoft' };
const contactNames = { gmail: 'Gmail', '365': 'Microsoft 365', iphone: 'iPhone' };

function contactRow(row, source) {
  const name = clean(row.name, 120);
  const emails = [...new Set(row.emails.filter(email => typeof email === 'string' && emailAddress.test(email)))].slice(0, 12);
  const phones = [...new Set(row.phones.map(contactPhone).filter(Boolean))].slice(0, 12);
  return name && (emails.length || phones.length) ? { name, emails, phones, source } : null;
}

async function onlineContacts(google, access, name) {
  if (google) {
    const endpoint = 'https://people.googleapis.com/v1/people:searchContacts';
    const search = query => endpoint + '?' + new URLSearchParams({ query, readMask: 'names,emailAddresses,phoneNumbers', pageSize: '10' });
    await providerRequest(search(''), access);
    const result = await providerRequest(search(name), access);
    const raw = result.results || [];
    const rows = raw.map(({ person }) => contactRow({
      name: person?.names?.[0]?.displayName, emails: (person?.emailAddresses || []).map(a => a.value),
      phones: (person?.phoneNumbers || []).map(a => a.value)
    }, 'Gmail')).filter(Boolean);
    return { rows, truncated: raw.length >= 10 };
  }
  const result = await providerRequest(graph + '/contacts?' + new URLSearchParams({
    $select: 'displayName,emailAddresses,businessPhones,homePhones,mobilePhone', $top: '10',
    $filter: "startswith(displayName,'" + name.replaceAll("'", "''") + "')"
  }), access);
  const raw = result.value || [];
  const rows = raw.map(person => contactRow({
    name: person.displayName, emails: (person.emailAddresses || []).map(a => a.address),
    phones: [...(person.businessPhones || []), ...(person.homePhones || []), person.mobilePhone]
  }, 'Microsoft 365')).filter(Boolean);
  return { rows, truncated: !!result['@odata.nextLink'] || raw.length >= 10 };
}

export async function findContacts(config, store, search, source = 'all', current) {
  const query = typeof search === 'string' && clean(search, 100);
  if (!query || (source !== 'all' && !Object.hasOwn(contactNames, source))) {
    throw new RangeError('Enter a contact name and choose an address book.');
  }
  const sources = source === 'all' ? Object.keys(contactNames) : [source];
  const jobs = await Promise.allSettled(sources.map(async key => {
    if (key === 'iphone') return searchIphoneContacts(store, query);
    const account = contactAccounts[key];
    const saved = (await store.get('office_' + account)).data;
    if (!saved?.refresh && current?.account !== account) return { configured: false, rows: [] };
    const connection = current?.account === account ? current.connection : await officeConnection(config, store, account);
    return { configured: true, ...await onlineContacts(connection.provider.google, connection.access, query) };
  }));
  const unavailable = [], checked = [], missing = [], rows = [];
  jobs.forEach((result, index) => {
    const name = contactNames[sources[index]];
    if (result.status === 'rejected') unavailable.push(name);
    else if (result.value.configured) {
      checked.push(name);
      rows.push(...result.value.rows);
    } else missing.push(name);
  });
  const exact = row => Number(row.name.toLowerCase() === query.toLowerCase());
  rows.sort((a, b) => exact(b) - exact(a));
  const truncated = jobs.some(result => result.status === 'fulfilled' && result.value.truncated);
  return { rows, checked, missing, unavailable, truncated };
}

async function attendees(config, store, current, requested) {
  const addresses = [];
  for (const raw of requested) {
    const name = clean(raw, 180);
    if (emailAddress.test(name)) { addresses.push(name.toLowerCase()); continue; }
    const result = await findContacts(config, store, name, 'all', current);
    const exact = new Set(result.rows.filter(row => row.name.toLowerCase() === name.toLowerCase())
      .flatMap(row => row.emails.map(email => email.toLowerCase())));
    if (exact.size !== 1 || result.unavailable.length || result.truncated) {
      throw new OfficeError('I need a verified unique email address for ' + (name || 'the attendee') +
        '. Text #contact ' + (name || 'and their name') + ' to check, then resend the invite request.');
    }
    addresses.push([...exact][0]);
  }
  return [...new Set(addresses)];
}

const msDate = value => new Date(value).toISOString();
const graphDate = value => msDate(value).slice(0, -1);
const startTime = value => Date.parse(/(?:Z|[+-]\d\d:\d\d)$/i.test(value || '') ? value : value + 'Z');
async function agenda(google, access, from, to, zone) {
  let rows;
  if (google) {
    const query = new URLSearchParams({
      timeMin: msDate(from), timeMax: msDate(to), maxResults: '6', singleEvents: 'true', orderBy: 'startTime',
      fields: 'items(summary,start,status),nextPageToken'
    });
    const { items = [], nextPageToken } = await providerRequest(calendarAPI + '?' + query, access);
    rows = items.filter(e => e.status !== 'cancelled').map(e => ({
      title: e.summary,
      when: e.start?.date || display(Date.parse(e.start?.dateTime), zone)
    }));
    return { rows, more: !!nextPageToken };
  }
  const query = new URLSearchParams({
    startDateTime: msDate(from), endDateTime: msDate(to), $select: 'subject,start,isAllDay,isCancelled',
    $orderby: 'start/dateTime', $top: '6'
  });
  const result = await providerRequest(graph + '/calendarView?' + query, access);
  rows = (result.value || []).filter(e => !e.isCancelled).map(e => ({
    title: e.subject, when: e.isAllDay ? e.start?.dateTime?.slice(0, 10) : display(startTime(e.start?.dateTime), zone)
  }));
  return { rows, more: !!result['@odata.nextLink'] };
}

const createIntent = /^(?:#calendar\s+)?(?:(?:can|could|would|will) you )?(?:please )?(?:invite|put|add|book|set up|create|schedule|send (?:a |an |the )?(?:calendar |meeting )?(?:invite|invitation))\b/i;
function readNumber(text) {
  text = text.replace(/^(?:(?:can|could|would) you )?(?:please )?/i, '');
  const digit = /^(?:#read\s+|(?:open|read|summarize)\s+(?:(?:email|message)\s+)?(?:number\s+)?)#?([1-5])[.!?]?$/i.exec(text)?.[1];
  if (digit) return Number(digit);
  const ordinal = /^(?:open|read|summarize) the (first|second|third|fourth|fifth) (?:email|message|one)[.!?]?$/i.exec(text)?.[1];
  return ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(ordinal?.toLowerCase()) + 1;
}
class OfficeError extends Error {}
function officeError(error) {
  if (error instanceof MailError || error instanceof OfficeError) return guarded(error.message);
  if (error?.name === 'TimeoutError') return 'The account took too long to respond. Try again.';
  console.warn('Office request failed', error instanceof SyntaxError ? 'invalid response' : 'unavailable');
  return 'I couldn’t verify the request. Check the account before repeating any changes.';
}

export const safeRow = row => ({
  id: row.id, subject: secretTopic.test(row.subject) ? 'Security code email — open in your mail app' : guarded(row.subject).slice(0,90),
  from: guarded(row.from).slice(0,70), unread: row.unread
});
const guarded = text => clean(text, 850).replace(/https?:\/\/[^\s]+/gi, '[link]');

export async function officeReply(text, config, store, enrollment, enrolled, digest, parse, summarize, now = Date.now(), recentAccount) {
  const settings = await officeSettings({ action: 'office-read' }, store);
  const trash = trashCommand.exec(text);
  const file = filingCommand.exec(text);
  if (trash || file || filingQuestion.test(text) || /^#(?:trash|move|file|label)\b/i.test(text)) {
    if (!trash && !file) return /^#trash\b/i.test(text)
      ? 'Text #inbox, then #trash 1 to move the first listed Gmail message to Trash. Gmail permanently deletes it after 30 days.'
      : filingHint;
    const selection = (trash?.[1] || file[2]).replace(/^#/, '').toLowerCase();
    const number = Number(selection) || ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(selection) + 1;
    const { data } = await store.get('office_inbox');
    const row = number && data?.rows?.[number - 1];
    // A synthesized answer may have consulted several messages without ever
    // displaying their numbers. Never apply a write to a hidden result.
    if (data?.listed === false) return 'Which message do you want to change? I can list the matching emails first.';
    if (!row || (row.name || data.name) !== 'gmail' || data.enrollment !== enrollment ||
        now - data.at >= referenceTTL * 1000 || !settings.mail.includes('gmail')) {
      return trash ? 'List your Gmail inbox first so I can tell which message you want to trash.' : filingHint;
    }
    const stillAllowed = async () => await enrolled() &&
      (await officeSettings({ action: 'office-read' }, store)).mail.includes('gmail');
    const title = '“' + (row.subject || '(No subject)') + '”';
    const folder = row.folder || data.folder || 'inbox';
    try {
      if (trash) {
        await trashInboxMessage(config, store, row.link || data.link, row.id, stillAllowed, folder);
        return 'Moved ' + title + ' to Gmail Trash. Restore it from Trash within 30 days.';
      }
      const target = folderFrom(file[3]);
      const mode = file[1].toLowerCase() === 'label' ? 'label' : 'move';
      if (!target) return 'Choose Inbox, Recommended to Delete, Bills, Personal, Work, or Check First.';
      if (target === folder) return 'That message is already in the ' + folders.get(folder) + ' results.';
      const { destination } = await fileSmsMessage(config, store, row.link || data.link, row.id, folder, target, mode, stillAllowed);
      return (mode === 'move' ? 'Moved ' + title + ' to ' : 'Labeled ' + title + ' ') + destination + '. Verified in Gmail.';
    } catch (error) { return officeError(error); }
  }
  const account = mailboxFrom(text) || (settings.mail.includes(recentAccount) ? recentAccount : undefined);
  const gmailView = requestedView(text) || 'primary';
  const gmailFolder = gmailView === 'all' ? 'all' : 'inbox';
  const saveList = async (name, folder, link, messages) => {
    const rows = messages.map(safeRow);
    await change(store, 'office_inbox', () => ({ enrollment, at: now, name, folder, link, rows }), referenceTTL);
    return rows;
  };
  const topic = name => change(store, 'office_mail_topic', () => ({ name, enrollment, at: now }), referenceTTL);
  async function readSelected(name, link, row, folder, question, addressSearch) {
    if (!row) return 'No matching messages in your ' + names[name] + ' inbox.';
    if (secretTopic.test(row.subject)) return 'This looks like a sign-in or security email. Open it in your mail app.';
    if (!await enrolled()) return;
    const { text: message } = await smsMessage(config, store, name, link, row.id, folder);
    if (secretTopic.test(message)) return 'This email mentions sign-in or security details. Open it in your mail app.';
    if (!await enrolled()) return;
    let summary;
    try {
      const excerpt = message.slice(0, 10000);
      if (addressSearch) {
        const prompt = 'Find the requested street address for ' + addressSearch.query +
          '. Return only a single verbatim address from this message, including city and state. ' +
          'Exclude unrelated footers, home addresses and payment addresses. Return NONE if ambiguous or absent.';
        const quote = guarded(await summarize(row, excerpt, prompt));
        // Never invent an address. Require a literal passage and the requested
        // road number when a numbered highway was specified.
        const road = /\bon\s+(?:(?:us|hwy|highway|route)[ -]*)?(\d+)\b/i.exec(addressSearch.query)?.[1];
        if (quote.length < 10 || quote.length > 200 || !/\d/.test(quote) ||
            !clean(excerpt, 10000).includes(quote) || (road && !quote.split(/\D+/).includes(road))) {
          return 'I couldn’t verify the requested street address in the available email text.';
        }
        return 'Address in the email — ' + quote;
      }
      summary = guarded(await summarize(row, excerpt, question));
    } catch (error) {
      if (error instanceof ModelError) return 'I opened this email. ' + error.message;
      return 'I opened this email, but the summary service is unavailable. Your message is unchanged.';
    }
    return summary ? (row.subject || '(No subject)') + '\n' + summary : 'I could not summarize this email. Open it in your mail app.';
  }
  const request = searchRequest(text);
  const refine = recentAccount && refinement(text);
  const followUp = !request && !asksForLatestMail(text) && !createIntent.test(text) && !/\b(?:calendar|contacts?|agenda)\b/i.test(text) &&
    mailQuestion.test(text) && !mailCheck.test(text) && !mailFollowUp.test(text);
  const more = moreResults.test(text);
  const previous = more || refine || followUp ? (await store.get('office_inbox')).data : null;
  const fresh = previous?.enrollment === enrollment && now - previous.at < referenceTTL * 1000;
  async function lookup(request, more = false) {
    if (more && (!fresh || !previous.search)) return 'Which emails should I search for?';
    const spec = more ? previous.search : {
      gmailView: request.gmailView || gmailView, terms: searchTerms(request.query), query: request.query, account: request.account,
      folder: request.folder, unread: request.unread, address: request.address === true
    };
    const selected = more ? Object.keys(previous.next || {}).filter(name => settings.mail.includes(name)) :
      request.account ? [request.account] : settings.mail;
    if (more && !selected.length) return 'That was the last page of email results.';
    // Invalidate old numbers before a fresh lookup, including failed searches.
    await saveList(null, null, null, []);
    if (!spec.terms) return 'Give me a shorter sender name or a few keywords to search for.';
    if (!selected.length || selected.some(name => !settings.mail.includes(name))) {
      return 'Enable ' + (names[request?.account] || 'the mailbox') + ' for texting under Calendar, contacts & inbox texts.';
    }
    if (!await enrolled()) return;
    await topic(selected[0]);
    const pages = await Promise.all(selected.map(async (name, i) => {
      try {
        const limit = selected.length === 1 ? 5 : i ? 2 : 3;
        const folder = name === 'gmail' ? (spec.gmailView === 'all' ? 'all' : 'inbox') : spec.folder;
        const result = await smsSearch(config, store, name, { ...spec, folder }, limit, more ? previous?.next?.[name] : undefined);
        return { name, folder, ...result };
      } catch (error) { return { name, error: officeError(error) }; }
    }));
    if (!await enrolled()) return;
    const rows = [], lines = [], next = {};
    for (const page of pages.sort((a,b) => Number(!!a.broad) - Number(!!b.broad))) {
      const { name, link, messages, broad, error } = page;
      const label = name === 'gmail' && spec.gmailView !== 'all' ?
        'Gmail · ' + gmailViewName(spec.gmailView || 'primary') : names[name] + (name !== 'gmail' && spec.folder === 'inbox' ? ' inbox' : '');
      if (error) { lines.push(label + ' search failed. ' + error); continue; }
      if (page.next) next[name] = page.next;
      if (page.missingHeaders) {
        lines.push(label + ' found ' + (broad ? 'broader ' : '') + 'matches. I couldn’t read ' +
          page.missingHeaders + (page.missingHeaders === 1 ? ' message header.' : ' message headers.'));
        if (!messages.length) continue;
      }
      if (!messages.length) {
        lines.push(label + (page.next ? ' has no eligible results on this page.' : ' found no matches.'));
        continue;
      }
      lines.push(label + (broad ? ' · Broader matches only. Couldn’t verify ' +
        spec.terms.extra.join(' / ') + '.' : ' matches'));
      for (const message of messages) {
        const row = { ...safeRow(message), name, link, folder:page.folder };
        rows.push(row);
        lines.push(rows.length + '. ' + (row.subject || '(No subject)') + (row.from ? ' · ' + row.from : ''));
      }
    }
    await change(store, 'office_inbox', () => ({
      enrollment, at: now, folder: rows[0]?.folder || spec.folder, rows, search: spec, next
    }), referenceTTL);
    if (spec.address && rows.length === 1) {
      const [row] = rows;
      try {
        const answer = await readSelected(row.name, row.link, row, row.folder, undefined, spec);
        if (answer) lines.push(answer);
      } catch (error) { lines.push('I found a match but couldn’t open it. ' + officeError(error)); }
    } else if (spec.address && rows.length) {
      lines.push('Which one should I check for the address?');
    }
    if (Object.keys(next).length) lines.push('There are more matches.');
    return lines.join('\n');
  }
  if (request || more) return lookup(request, more);
  if (refine && fresh && previous.search?.query) {
    const prior = previous.search;
    return lookup({ ...prior, account: refine.account || prior.account,
      query: refine.filter ? prior.query + ' with ' + refine.filter : prior.query });
  }
  if (refine?.filter) return 'Which email search should I narrow down?';
  if (followUp && fresh && previous.rows?.length) {
    const index = previous.selected ?? (previous.rows.length === 1 ? 0 : undefined);
    if (index == null) return 'Which email did you mean?';
    const row = previous.rows[index];
    const name = row.name || previous.name;
    if (!settings.mail.includes(name)) return 'That mailbox is no longer enabled for texts.';
    try { return await readSelected(name, row.link || previous.link, row, row.folder || previous.folder, text); }
    catch (error) { return officeError(error); }
  }
  if (asksForLatestMail(text)) {
    const name = account || settings.mail[0];
    if (!await enrolled()) return;
    try {
      await saveList(null, null, null, []);
      if (!settings.mail.includes(name)) return 'Enable ' + (names[name] || 'an inbox') + ' for texting under Calendar, contacts & inbox texts.';
      await topic(name);
      const folder = name === 'gmail' ? gmailFolder : 'inbox';
      const { messages, link } = await smsInbox(config, store, name, { folder, gmailView, unread: /\bunread\b/i.test(text) });
      const rows = await saveList(name, folder, link, messages.slice(0, 1));
      if (!rows.length && name === 'gmail') return 'No matching messages in ' + gmailViewName(gmailView) + '.';
      return await readSelected(name, link, rows[0], folder);
    } catch (error) { return officeError(error); }
  }
  if (followUp && recentAccount) return 'I don’t have a recent match. What should I search for?';
  if (mailCheck.test(text) || (recentAccount && !/^show me\b/i.test(text))) {
    const namesToCheck = account ? [account] : settings.mail.length ? settings.mail : ['gmail'];
    if (!await enrolled()) return;
    await topic(namesToCheck[0]);
    const results = await Promise.all(namesToCheck.map(async name => {
      if (!settings.mail.includes(name)) return names[name] + ' replies are off. Enable them in Calendar, contacts & inbox texts.';
      try {
        const { filing, empty } = await verifySmsMail(config, store, name);
        if (empty) return names[name] + ' inbox is empty. I could not test opening a message.';
        return 'I can read your ' + names[name] + ' inbox.' + (filing ? ' Filing is enabled.' : '');
      } catch (error) { return names[name] + ' access could not be verified. ' + officeError(error); }
    }));
    return results.join('\n');
  }
  if (/^#calendar\s+settings[.!?]?$/i.test(text)) {
    return names[settings.calendar] + ' · ' + settings.zone + ' · ' + settings.minutes +
      ' minutes by default. Change these in AEGIS under Calendar & contacts.';
  }
  const preference = /^#calendar settings (duration|timezone|default) ([A-Za-z0-9_+/-]+)$/i.exec(text);
  if (preference) {
    const [, key, value] = preference;
    const field = { duration: 'minutes', timezone: 'zone', default: 'calendar' }[key.toLowerCase()];
    const setting = field === 'minutes' ? Number(value) : field === 'calendar' ? 'calendar-' + value.toLowerCase() : value;
    if (!await enrolled()) return;
    try {
      const next = await change(store, 'office_settings', old => ({
        ...validatedSettings({ ...activeSettings(old), [field]: setting }),
        microsoftTextOptIn: old?.microsoftTextOptIn === true
      }));
      return 'Saved calendar defaults. ' + names[next.calendar] + ' · ' + next.zone + ' · ' + next.minutes + ' minutes.';
    } catch (error) {
      return error instanceof RangeError ? guarded(error.message) : officeError(error);
    }
  }
  const number = readNumber(text);
  const contact = /^#contact\s+(?:(iphone|gmail|365)\s+)?(.+)$/i.exec(text);
  const folder = folderFrom(folderCommand.exec(text)?.[1]);
  let plan;
  if (number) plan = { action: 'read', number };
  else if (contact) plan = { action: 'contact', source: contact[1]?.toLowerCase(), query: contact[2] };
  else if (folder) plan = { action: 'inbox', account: 'gmail', folder };
  else if (/^#folder\b/i.test(text)) return 'Choose Inbox, Recommended to Delete, Bills, Personal, Work, or Check First.';
  else if (inboxCommand.test(text) || tabCommand.test(text) || listMail.test(text) || recentAccount) {
    plan = { action: 'inbox', account: tabCommand.test(text) ? 'gmail' : account, unread: /\bunread\b/i.test(text) };
  }
  else if (/^#calendar$/i.test(text)) {
    const today = localClock(settings.zone).format(now).slice(0, 10);
    plan = { action: 'agenda', start: today + 'T00:00', end: new Date(Date.parse(today) + day).toISOString().slice(0, 10) + 'T00:00' };
  } else {
    try { plan = await parse(text, settings, now); }
    catch (error) { if (error instanceof ModelError) return error.message; return 'Do you mean your inbox, calendar or contacts?'; }
  }
  if (!await enrolled()) return;
  try {
    if (plan?.action === 'search') {
      if (typeof plan.query !== 'string' || !plan.query.trim()) return 'Who or what should I look for in your email?';
      return await lookup({ account: mailboxes.includes(plan.account) ? plan.account : undefined,
        query: plan.query, folder: 'all', unread: plan.unread === true });
    }
    if (plan.action === 'inbox') {
      const name = plan.account === 'default' || !plan.account ? settings.mail[0] : plan.account;
      await saveList(null, null, null, []);
      await topic(name || 'gmail');
      if (!settings.mail.includes(name)) return 'Enable ' + (names[name] || 'an inbox') + ' for texting under Calendar, contacts & inbox texts in the AEGIS dashboard.';
      const folder = plan.folder || (name === 'gmail' ? gmailFolder : 'inbox');
      const { link, messages, trash: canTrash, folderName } = await smsInbox(config, store, name,
        { query: clean(plan.query, 100), unread: plan.unread === true, folder, gmailView });
      const rows = await saveList(name, folder, link, messages.slice(0, 5));
      const label = name !== 'gmail' ? names[name] + ' inbox' : folderName ? 'Gmail · ' + folderName :
        (folder === 'all' ? 'Gmail · All Mail' : 'Gmail inbox · ' + gmailViewName(gmailView));
      return rows.length ? label + '\n' + rows.map((row, i) => (i + 1) + '. ' +
        (row.unread ? 'Unread · ' : '') + (row.subject || '(No subject)') + ' · ' + row.from).join('\n') +
        (canTrash && text.startsWith('#') ? '\n#trash 1 moves that email to Trash. Gmail deletes it after 30 days.' : '') :
        'No matching messages in ' + label + '.';
    }
    if (plan.action === 'read') {
      const { data } = await store.get('office_inbox');
      const row = data?.rows?.[plan.number - 1];
      const name = row?.name || data?.name;
      if (!row || data.enrollment !== enrollment || now - data.at >= referenceTTL * 1000 || !settings.mail.includes(name)) {
        return 'List the inbox first so I can tell which message you mean.';
      }
      await topic(name);
      const answer = await readSelected(name, row.link || data.link, row, row.folder || data.folder, undefined,
        data.search?.address && !/summari[sz]e/i.test(text) ? data.search : undefined);
      await change(store, 'office_inbox', old => old?.at === data.at && old.enrollment === enrollment &&
        { ...old, selected: plan.number - 1 }, referenceTTL);
      return answer;
    }
    if (!['contact', 'agenda', 'create'].includes(plan.action)) return guarded(plan.reply) ||
      'What would you like me to check in your inbox, calendar or contacts?';
    const calendar = calendars.includes(plan.account) ? plan.account : settings.calendar;

    // Planning uses only the owner's current SMS. Results from contacts,
    // calendars and inboxes cannot initiate calendar writes.
    if (plan.action === 'create' && (!createIntent.test(text) || /\b(?:don['’]?t|do not|never)\b|\n\S.*\n/i.test(text))) {
      return 'To create an event, text Schedule followed by its title, date, time and optional attendees.';
    }
    if (plan.action === 'contact') {
      const source = plan.source || (plan.account === 'calendar-google' ? 'gmail' : plan.account === 'calendar-microsoft' ? '365' : 'all');
      const result = await findContacts(config, store, plan.query, source);
      const list = result.rows.slice(0, 5).map(row =>
        [row.name + ' (' + row.source + ')', row.emails[0], row.phones[0]].filter(Boolean).join(' · ')).join('\n');
      return (list || (result.checked.length
        ? 'No matching contacts in ' + result.checked.join(', ') + '.'
        : 'Connect a contact source in Calendar, contacts & inbox texts.')) +
        (result.unavailable.length ? '\nCould not reach ' + result.unavailable.join(', ') + '.' : '');
    }
    if (plan.action === 'agenda') return await readAgenda(plan, settings, config, store);
    const connection = await officeConnection(config, store, calendar);
    const { provider: { google }, access } = connection;
    const zone = settings.zone;
    const start = officeTime(plan.start, zone);
    const title = clean(plan.title, 120);
    const end = plan.end ? officeTime(plan.end, zone) : start + settings.minutes * minute;
    if (!title || !Array.isArray(plan.people) || plan.people.length > 5 || start <= now ||
        end <= start || end - start > day || !/^[0-9a-f]{64}$/.test(digest)) {
      return 'Give a title, a future start time, a duration up to one day, and up to five attendees.';
    }
    const requestText = clean(text, 1600).toLowerCase();
    if (plan.people.some(person => !clean(person, 180) || !requestText.includes(clean(person, 180).toLowerCase()))) {
      return 'Include each attendee’s full name or email address in the invite request.';
    }
    if (/\b(?:invite|invitation|with)\b/i.test(text) && !plan.people.length) return 'Who should be invited? Resend the event with the attendee name or email address.';
    const emails = await attendees(config, store, { account: calendar, connection }, plan.people);
    if (!await enrolled()) return;
    const event = google ? {
      id: 'aegis' + digest, summary: title, start: { dateTime: msDate(start), timeZone: zone },
      end: { dateTime: msDate(end), timeZone: zone }, attendees: emails.map(email => ({ email }))
    } : {
      transactionId: digest, subject: title, start: { dateTime: graphDate(start), timeZone: 'UTC' },
      end: { dateTime: graphDate(end), timeZone: 'UTC' },
      attendees: emails.map(address => ({ type: 'required', emailAddress: { address } }))
    };
    let saved;
    try {
      saved = await providerRequest(google ? calendarAPI + '?sendUpdates=all' : graph + '/calendar/events',
        access, { write: true, body: event });
    } catch {
      return 'I could not verify the event on ' + names[calendar] + '. Check that calendar before retrying.';
    }
    if (!saved.id) return 'I could not verify the event. Check your calendar before retrying.';
    return 'Added ' + title + ' to ' + names[calendar] + ' for ' + display(start, zone) + ' (' + zone + '), ' +
      (end - start) / minute + ' min.' + (emails.length ? ' Invited ' + emails.join(', ') + '.' : '');
  } catch (error) {
    return officeError(error);
  }
}

// This entry point has no event creation or calendar settings operations.
export async function readAgenda(plan, settings, config, store) {
  const calendar = calendars.includes(plan.account) ? plan.account : settings.calendar;
  const connection = await officeConnection(config, store, calendar);
  const { provider: { google }, access } = connection;
  const zone = settings.zone;
  const start = officeTime(plan.start, zone);
  const end = officeTime(plan.end, zone);
  if (end <= start || end - start > 32 * day) return 'Choose a calendar range of up to 31 days.';
  const { rows, more } = await agenda(google, access, start, end, zone);
  return rows.length ? names[calendar] + '\n' + rows.map(e => e.when + ' · ' + clean(e.title || '(No title)', 85)).join('\n') +
    (more ? '\nMore events match. Ask for a shorter date range.' : '') : 'No events found in that range on ' + names[calendar] + '.';
}
