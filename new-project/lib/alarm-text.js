import { mornings } from './wake.js';

const zone = 'America/New_York';
export const day = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: zone });
const plus = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const range = /\b(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\s*(?:-|to|through|thru)\s*(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/;
const clock = /\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\b\.?/g;
const normalize = text => text.toLowerCase().replace(/[–—‑]/g, '-').replace(/\s+/g, ' ').trim();

export function nextMonday(now) {
  const today = day(now);
  return plus(today, 7 - (new Date(today).getUTCDay() + 6) % 7);
}

function military([, hour, minute, ampm]) {
  return String(Number(hour) % 12 + (ampm === 'p' ? 12 : 0)).padStart(2, '0') + ':' + (minute || '00');
}

function weekRange(text, now) {
  const match = text.match(range);
  if (!match && !/\bweekdays\b/.test(text)) return [];
  const first = match ? weekdays.indexOf(match[1].slice(0, 3)) : 0;
  const last = match ? weekdays.indexOf(match[2].slice(0, 3)) : 4;
  const monday = nextMonday(now);
  return Array.from({ length: last - first + 1 }, (_, i) => plus(monday, first + i));
}

// Parse only complete, explicit commands. Unrecognized words or partial
// clauses go to the model together, never to a series of independent writes.
export function multiCommand(text, now, alarmContext) {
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
    if (when === 'tomorrow') dates = [plus(day(now), 1)];
    else if (/\bnext week\b/.test(when) &&
        !when.replace('next week', '').replace(range, '').replace('weekdays', '').trim()) {
      dates = weekRange(when, now);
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
export function requestedStarts(args, text, now) {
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
  if (/\btomorrow\b/.test(plain) && !dates.has(plus(day(now), 1))) throw new TypeError();
  if (/\bnext week\b/.test(plain)) {
    const monday = nextMonday(now);
    if (![...dates.keys()].some(d => d >= monday && d < plus(monday, 7))) throw new TypeError();
    for (const date of weekRange(plain, now)) if (!dates.has(date)) throw new TypeError();
  }
  return [...dates].map(([date, time]) => mornings(time, false, now, date)[0]).sort((a, b) => a - b);
}
