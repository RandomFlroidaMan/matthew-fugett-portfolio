import { mornings } from './wake.js';

export const wakeZone = city => city === 'Pensacola' ? 'America/Chicago' : 'America/New_York';
export const day = (ms,city) => new Date(ms).toLocaleDateString('sv-SE', {timeZone:wakeZone(city)});
const central = /\b(?:pensacola?|pcola|central(?:(?: daylight| standard)? time)?|cdt|cst)\b/i;
const eastern = /\b(?:tampa|eastern(?:(?: daylight| standard)? time)?|edt|est)\b/i;
export function namedCity(text) {
  if (central.test(text)) return eastern.test(text) ? 'mixed' : 'Pensacola';
  if (eastern.test(text)) return 'Tampa';
}
const localClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone:wakeZone('Pensacola'),dateStyle:'short',timeStyle:'short',hourCycle:'h23'
});

// Validate wall time before conversion. At DST boundaries a local minute
// can occur twice or not at all. Never guess between two paid calls.
function startAt(date,time,now,city) {
  if (city !== 'Pensacola') return mornings(time,false,now,date)[0];
  const matches = ['-05:00','-06:00'].map(offset=>Date.parse(date+'T'+time+':00'+offset))
    .filter(ms=>Number.isFinite(ms) && localClock.format(ms)===date+' '+time);
  if (matches.length!==1 || matches[0]<=now+60000 || matches[0]-now>13*86400000) throw new RangeError();
  return matches[0];
}

const plus = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const range = /\b(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*(?:-|to|through|thru)\s*(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/;
const clock = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\b\.?/g;
const normalize = text => text.toLowerCase().replace(/[–—‑]/g, '-').replace(/\s+/g, ' ').trim();

export function nextMonday(now,city) {
  const today = day(now,city);
  return plus(today, 7 - (new Date(today).getUTCDay() + 6) % 7);
}

function military([, hour, minute, ampm]) {
  return String(Number(hour) % 12 + (ampm === 'p' ? 12 : 0)).padStart(2, '0') + ':' + (minute || '00');
}

function weekRange(text, now, city) {
  const match = text.match(range);
  if (!match && !/\bweekdays\b/.test(text)) return [];
  const first = match ? weekdays.indexOf(match[1].slice(0, 3)) : 0;
  const last = match ? weekdays.indexOf(match[2].slice(0, 3)) : 4;
  const monday = nextMonday(now,city);
  return Array.from({ length: last - first + 1 }, (_, i) => plus(monday, first + i));
}

// Parse only complete, explicit commands. Unrecognized words or partial
// clauses go to the model together, never to a series of independent writes.
export function multiCommand(text, now, alarmContext, city) {
  const plain = normalize(text);
  const prefix = /^(?:(?:can|could|would) you )?(?:please )?(?:set (?:my |the |an )?alarms?|wake me(?: up)?|call me|schedule (?:my )?wake-?up calls?)(?: for)? /;
  const correction = /^(?:no[, ]+){2,}/;
  if (!prefix.test(plain) && !(alarmContext && correction.test(plain))) return;
  const body = plain.replace(prefix, '').replace(correction, '').replace(/[.!?]$/, '');
  const entries = [];
  const clauses = body.split(/\s*(?:[,;]|\.(?=\s)|\band\b)\s*/).filter(Boolean);
  for (const clause of clauses) {
    const times = [...clause.matchAll(clock)];
    if (times.length !== 1) return;
    const when = clause.replace(clock, '').replace(/\b(?:at|for|in tampa)\b/g, '').replace(/\s+/g, ' ').trim();
    let dates;
    if (when === 'tomorrow') dates = [plus(day(now,city), 1)];
    else if (/\bnext week\b/.test(when) &&
        !when.replace('next week', '').replace(range, '').replace('weekdays', '').trim()) {
      dates = weekRange(when, now, city);
    }
    if (!dates?.length) return;
    for (const date of dates) entries.push({ date, time: military(times[0]) });
  }
  if (entries.length) return { action: 'set_mornings', args: { entries, replaceAll: false } };
}

export function statusQuery(text, alarmContext) {
  const plain = normalize(text);
  const aboutAlarm = /\b(?:alarms?|wake[- ]?ups?|morning calls?)\b/.test(plain);
  if (!aboutAlarm && !(alarmContext && /\b(?:next week|tomorrow|that too|those too)\b/.test(plain))) return false;
  return /\b(?:did you (?:get|save|set|schedule|add)|do (?:i|you) have|is .{0,45}scheduled|what(?:'s| is) scheduled)\b/.test(plain);
}

// Validate all model-generated dates and explicit times before any queue
// writes. Do not accept the first part of a multi-time request as success.
export function requestedStarts(args, text, now, city = namedCity(text)) {
  if (city === 'mixed') throw new TypeError();
  if (!Array.isArray(args?.entries) || !args.entries.length || args.entries.length > 14 ||
      typeof args.replaceAll !== 'boolean') throw new TypeError();
  const dates = new Map();
  for (const entry of args.entries) {
    if (typeof entry?.date !== 'string' || typeof entry.time !== 'string') throw new TypeError();
    if (dates.has(entry.date) && dates.get(entry.date) !== entry.time) throw new TypeError();
    dates.set(entry.date, entry.time);
  }
  const plain = normalize(text);
  // "Change tomorrow from 5 AM to 6 AM" names the old time too.
  const target = plain.replace(/\bfrom\s+\d{1,2}(?::\d{2})?\s*[ap]\.?m\.?\s+to\b/g, 'to');
  const times = new Set([...target.matchAll(clock)].map(military));
  const given = new Set(dates.values());
  for (const time of times) if (!given.has(time)) throw new TypeError();
  if (/\btoday\b/.test(plain) && !dates.has(day(now,city))) throw new TypeError();
  if (/\btomorrow\b/.test(plain) && !dates.has(plus(day(now,city), 1))) throw new TypeError();
  if (/\bnext week\b/.test(plain)) {
    const monday = nextMonday(now,city);
    if (![...dates.keys()].some(d => d >= monday && d < plus(monday, 7))) throw new TypeError();
    for (const date of weekRange(plain, now, city)) if (!dates.has(date)) throw new TypeError();
  }
  return [...dates].map(([date, time]) => startAt(date,time,now,city)).sort((a, b) => a - b);
}

// Keep this grammar narrow. Free-form and multi-part requests still use
// the planner. A city by itself cannot authorize another paid wake-up.
export function directWake(text) {
  const plain = normalize(text).replace(/[.!?]$/, '').replace(/ please$/, '');
  const prefix = /^(?:(?:can|could|would) you )?(?:please )?/;
  const body = plain.replace(prefix,'');
  if (/^snooz(?:e|ing)\b(?! (?:my )?(?:email|inbox|gmail|message|reminder))/.test(body) ||
      /^(?:give me |let me sleep )?(?:five|5|ten|10|fifteen|15) more minutes$/.test(body)) return {kind:'snooze'};
  if (/^(?:cancel|stop) (?:my )?(?:morning |wake[- ]?up )?(?:calls|alarms?) (?:for )?today$/.test(body)) return {kind:'stop_today'};
  if (/^(?:pensacola?|pcola|tampa)(?: time| home)?$/.test(body)) return {kind:'zone'};
  const request = /^(?:wake me(?: up)?|call me|set (?:my |an )?alarm|change (?:my )?(?:(?:wake[- ]?up |morning )?calls?|alarm)) (.+)$/.exec(body);
  if (!request) return;
  const when = request[1].replace(/ for a wake[- ]?up call$/, '')
    .replace(/ (?:in )?(?:pensacola?|pcola|tampa|central|eastern)(?: time)?$/, '');
  const match = /^(?:(today|tomorrow)(?: morning)? )?(?:(?:at|for|to) )?(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?(?: (?:for )?(today|tomorrow))?( (?:daily )?through saturday)?$/.exec(when);
  if (!match || (match[1] && match[5])) return;
  const [,before,hour,minute,ampm,after,series] = match;
  const date = before || after;
  if (!date && body.startsWith('change ')) return;
  return {kind:'set',date,time:military([null,hour,minute,ampm]),series:!!series};
}

export function wakeEntries(request, now, city) {
  const {time,series,date} = request;
  const today = day(now,city);
  const current = new Date(now).toLocaleTimeString('en-GB',{timeZone:wakeZone(city),timeStyle:'short'});
  const first = date==='tomorrow' || (!date && time<=current) ? plus(today,1) : today;
  const count = series ? 7-new Date(first).getUTCDay() : 1;
  const entries = Array.from({length:count},(_,i)=>({date:plus(first,i),time}));
  return {action:'set_mornings',args:{entries,replaceAll:series}};
}
