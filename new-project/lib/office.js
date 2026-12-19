import { change } from './private.js';
import { officeConnection, smsInbox, smsMessage, trashInboxMessage } from './mail.js';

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
const secretTopic = /\b(?:verification code|one[- ]time (?:code|password)|security code|reset (?:your )?password|sign[- ]in (?:code|link)|passcode|authenticate|magic link)\b/i;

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

export async function officeSettings(body, store) {
  if (body.action === 'office-read') return { ...defaults, ...(await store.get('office_settings')).data };
  return change(store, 'office_settings', () => validatedSettings(body));
}

const trashCommand = /^(?:#trash\s+|(?:trash|delete)\s+(?:email|message)\s+(?:number\s+)?)#?([1-5])[.!?]?$/i;

export function officeIntent(text) {
  if (trashCommand.test(text) || /^#(?:inbox|mail|read|trash|calendar|contact)(?:\s|$)/i.test(text)) return true;
  if (/^#/.test(text) || /\b(?:wake[- ]?ups?|alarms?|wake me|morning calls?|call me at)\b/i.test(text)) return false;
  return /^(?:summarize|open|read) (?:email|message|the (?:first|second|third|fourth|fifth) (?:email|message|one))\b/i.test(text) ||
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
    if ([401, 403].includes(res.status)) throw new Error('The provider denied access. Check your calendar and contacts connection in AEGIS.');
    if (res.status === 429) throw new Error('The provider is limiting requests. Try again in a minute.');
    throw new Error('The calendar provider did not confirm the request. Check your calendar before retrying.');
  }
  return res.json();
}

const localClock = zone => new Intl.DateTimeFormat('sv-SE', {
  timeZone: zone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23'
});

export function officeTime(local, zone) {
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(local)) throw new Error('Give a specific date and time with AM or PM.');
  const formatter = localClock(zone);
  const wall = Date.parse(local + ':00Z');
  const offsets = new Set();
  for (const sample of [wall - day, wall, wall + day]) {
    const formatted = formatter.format(sample).replace(' ', 'T');
    offsets.add(Date.parse(formatted + ':00Z') - sample);
  }
  const matches = [...offsets].map(offset => wall - offset)
    .filter(instant => Number.isFinite(instant) && formatter.format(instant).replace(' ', 'T') === local);
  if (matches.length !== 1) throw new Error('That local time is invalid or occurs twice. Pick another time.');
  return matches[0];
}

const display = (instant, zone) => Number.isFinite(instant)
  ? new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit' }).format(instant) : 'Time unavailable';

const emailPattern = /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

async function lookup(google, access, name) {
  let rows;
  if (google) {
    const endpoint = 'https://people.googleapis.com/v1/people:searchContacts';
    const search = query => endpoint + '?' + new URLSearchParams({ query, readMask: 'names,emailAddresses', pageSize: '10' });
    await providerRequest(search(''), access);
    const result = await providerRequest(search(name), access);
    rows = (result.results || []).map(({ person }) => ({
      name: person?.names?.[0]?.displayName, addresses: (person?.emailAddresses || []).map(a => a.value)
    }));
  } else {
    const result = await providerRequest(graph + '/contacts?' + new URLSearchParams({
      $select: 'displayName,emailAddresses', $top: '10', $filter: "startswith(displayName,'" + name.replaceAll("'", "''") + "')"
    }), access);
    rows = (result.value || []).map(person => ({
      name: person.displayName, addresses: (person.emailAddresses || []).map(a => a.address)
    }));
  }
  return rows.flatMap(row => row.addresses.filter(a => emailPattern.test(a)).map(email => ({
    name: clean(row.name, 90), email
  }))).slice(0, 10);
}

async function attendees(google, access, requested) {
  const addresses = [];
  for (const raw of requested) {
    const name = clean(raw, 180);
    if (emailPattern.test(name)) { addresses.push(name.toLowerCase()); continue; }
    const rows = name && await lookup(google, access, name);
    const exact = new Set((rows || []).filter(row => row.name.toLowerCase() === name.toLowerCase())
      .map(row => row.email.toLowerCase()));
    if (exact.size !== 1) {
      throw new Error('I need a unique email address for ' + (name || 'the attendee') +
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
  const digit = /^(?:#read\s+|(?:open|read|summarize)\s+(?:email|message)\s+(?:number\s+)?)#?([1-5])[.!?]?$/i.exec(text)?.[1];
  if (digit) return Number(digit);
  const ordinal = /^(?:open|read|summarize) the (first|second|third|fourth|fifth) (?:email|message|one)[.!?]?$/i.exec(text)?.[1];
  return ['first', 'second', 'third', 'fourth', 'fifth'].indexOf(ordinal?.toLowerCase()) + 1;
}
const guarded = text => clean(text, 850).replace(/https?:\/\/[^\s]+/gi, '[link]');

export async function officeReply(text, config, store, enrollment, enrolled, digest, parse, summarize, now = Date.now()) {
  const settings = await officeSettings({ action: 'office-read' }, store);
  const trash = trashCommand.exec(text);
  if (trash || /^#trash\b/i.test(text)) {
    if (!trash) return 'Text #inbox, then #trash 1 to move the first listed Gmail message to Trash. Gmail permanently deletes it after 30 days.';
    const { data } = await store.get('office_inbox');
    const row = data?.rows?.[Number(trash[1]) - 1];
    if (!row || data.name !== 'gmail' || data.enrollment !== enrollment ||
        now - data.at >= referenceTTL * 1000 || !settings.mail.includes('gmail')) {
      return 'List your Gmail inbox, then text #trash followed by the message number.';
    }
    const stillAllowed = async () => await enrolled() &&
      (await officeSettings({ action: 'office-read' }, store)).mail.includes('gmail');
    try { await trashInboxMessage(config, store, data.link, row.id, stillAllowed); }
    catch (error) { return guarded(error.message); }
    return 'Moved “' + (row.subject || '(No subject)') + '” to Gmail Trash. Restore it from Trash within 30 days.';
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
      const next = await change(store, 'office_settings', old => validatedSettings({ ...defaults, ...old, [field]: setting }));
      return 'Saved calendar defaults. ' + names[next.calendar] + ' · ' + next.zone + ' · ' + next.minutes + ' minutes.';
    } catch (error) {
      return guarded(error.message);
    }
  }
  const number = readNumber(text);
  const contact = /^#contact\s+(.+)$/i.exec(text)?.[1];
  let plan;
  if (number) plan = { action: 'read', number };
  else if (contact) plan = { action: 'contact', query: contact };
  else if (/^#(?:inbox|mail)$/i.test(text)) plan = { action: 'inbox' };
  else if (/^#calendar$/i.test(text)) {
    const today = localClock(settings.zone).format(now).slice(0, 10);
    plan = { action: 'agenda', start: today + 'T00:00', end: new Date(Date.parse(today) + day).toISOString().slice(0, 10) + 'T00:00' };
  } else {
    try { plan = await parse(text, settings, now); }
    catch { return 'I could not interpret that request. Try #inbox, #calendar, or #contact followed by a name.'; }
  }
  if (!await enrolled()) return;
  try {
    if (plan.action === 'inbox') {
      const name = plan.account === 'default' || !plan.account ? settings.mail[0] : plan.account;
      if (!settings.mail.includes(name)) return 'Enable ' + (names[name] || 'an inbox') + ' for texting under Email in the AEGIS dashboard.';
      const { link, messages, trash: canTrash } = await smsInbox(config, store, name,
        { query: clean(plan.query, 100), unread: plan.unread === true });
      const rows = messages.slice(0, 5).map(row => ({
        id: row.id, subject: clean(row.subject, 90), from: clean(row.from, 70), unread: row.unread
      }));
      await change(store, 'office_inbox', () => ({ enrollment, at: now, name, link, rows }), referenceTTL);
      return rows.length ? names[name] + ' inbox\n' + rows.map((row, i) => (i + 1) + '. ' +
        (row.unread ? 'Unread · ' : '') + (row.subject || '(No subject)') + ' · ' + row.from).join('\n') +
        '\nText #read 1 for a summary.' + (canTrash ? ' #trash 1 moves that email to Trash. Gmail deletes it after 30 days.' : '') :
        'No matching messages in your ' + names[name] + ' inbox.';
    }
    if (plan.action === 'read') {
      const { data } = await store.get('office_inbox');
      const row = data?.rows?.[plan.number - 1];
      if (!row || data.enrollment !== enrollment || now - data.at >= referenceTTL * 1000 || !settings.mail.includes(data.name)) {
        return 'List the inbox first, then text #read followed by the message number.';
      }
      if (secretTopic.test(row.subject)) return 'This looks like a sign-in or security email. Open it in your mail app.';
      const { text: message } = await smsMessage(config, store, data.name, data.link, row.id);
      if (secretTopic.test(message)) return 'This email mentions sign-in or security details. Open it in your mail app.';
      if (!await enrolled()) return;
      const summary = guarded(await summarize(row, message.slice(0, 10000)));
      return summary ? row.subject + '\n' + summary : 'I could not summarize this email. Open it in your mail app.';
    }
    if (!['contact', 'agenda', 'create'].includes(plan.action)) return guarded(plan.reply) ||
      'Text #inbox, #read 1, #calendar, or #contact followed by a name.';
    const calendar = calendars.includes(plan.account) ? plan.account : settings.calendar;

    // Planning uses only the owner's current SMS. Results from contacts,
    // calendars and inboxes cannot initiate calendar writes.
    if (plan.action === 'create' && (!createIntent.test(text) || /\b(?:don['’]?t|do not|never)\b|\n\S.*\n/i.test(text))) {
      return 'To create an event, text Schedule followed by its title, date, time and optional attendees.';
    }
    const { provider: { google }, access } = await officeConnection(config, store, calendar);
    const zone = settings.zone;
    if (plan.action === 'contact') {
      const query = clean(plan.query, 100);
      if (!query) return 'Text #contact followed by a name.';
      const rows = await lookup(google, access, query);
      return rows.length ? rows.slice(0, 5).map(row => row.name + ' · ' + row.email).join('\n') : 'No matching contacts in your connected address book.';
    }
    const start = officeTime(plan.start, zone);
    if (plan.action === 'agenda') {
      const end = officeTime(plan.end, zone);
      if (end <= start || end - start > 32 * day) return 'Choose a calendar range of up to 31 days.';
      const { rows, more } = await agenda(google, access, start, end, zone);
      return rows.length ? names[calendar] + '\n' + rows.map(e => e.when + ' · ' + clean(e.title || '(No title)', 85)).join('\n') +
        (more ? '\nMore events match. Ask for a shorter date range.' : '') : 'No events found in that range on ' + names[calendar] + '.';
    }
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
    const emails = await attendees(google, access, plan.people);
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
    return error.name === 'TimeoutError' ? 'The account took too long to respond. Try again.' : guarded(error.message);
  }
}
