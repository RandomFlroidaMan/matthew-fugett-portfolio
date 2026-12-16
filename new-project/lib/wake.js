import { createHmac, randomUUID } from 'node:crypto';
import twilio from 'twilio';
import { change, matches } from './private.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const zone = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23'
});

// Convert Tampa's calendar time independently for each date, including DST.
// Use the first occurrence of a repeated hour. Reject nonexistent local times.
function tampa(dayUTC, time) {
  const date = new Date(dayUTC).toISOString().slice(0, 10);
  const local = date + ' ' + time;
  for (const offset of ['-04:00', '-05:00']) {
    const instant = Date.parse(date + 'T' + time + ':00' + offset);
    if (Number.isFinite(instant) && zone.format(instant) === local) return instant;
  }
  throw new RangeError('Choose a valid Tampa time.');
}

export function mornings(time, throughSaturday, now = Date.now()) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError('Choose a valid time.');
  const date = zone.format(now).slice(0, 10);
  let start = Date.parse(date + 'T00:00:00Z');
  if (time <= zone.format(now).slice(-5) || tampa(start, time) <= now + minute) start += day;
  const count = throughSaturday ? 7 - new Date(start).getUTCDay() : 1;
  const starts = Array.from({ length: count }, (_, i) => tampa(start + i * day, time));
  if (starts.at(-1) - now > 7 * day - 90 * minute) {
    throw new RangeError('Choose one morning or schedule closer to the first call.');
  }
  return starts;
}

export function heardAwake(fields) {
  if (fields.Digits) return fields.Digits === '1';
  if (fields.Confidence && !(Number(fields.Confidence) >= 0.72)) return false;
  const phrase = (fields.SpeechResult || '').toLowerCase().replace(/['’]/g, '')
    .replace(/[^a-z]+/g, ' ').trim();
  return /^(?:(?:yes|yeah|okay|hey|aegis) )*(?:im|i am) (?:up|awake)(?: now)?(?: aegis)?$/.test(phrase);
}

const jokes = [
  'Your pillow has had custody long enough.',
  'Your blanket has filed an appeal. Denied.',
  'I checked the forecast. High chance of getting vertical.',
  'Gravity is showing off again. Don’t let it win.',
  'At this point, I should be paying rent on your nightstand.',
  'Last call. Your bed and I have agreed to see other people.'
];

const voice = 'Google.en-US-Neural2-F';
export function wakePrompt(config, kind, id, attempt, second = false) {
  const xml = new twilio.twiml.VoiceResponse();
  const action = config.origin + '/api/awake?alarm=' + kind + '&id=' + id +
    '&attempt=' + attempt + '&round=' + (second ? 2 : 1);
  const gather = xml.gather({
    input: 'dtmf speech', numDigits: 1, language: 'en-US', action, method: 'POST', timeout: 9,
    speechTimeout: '2', actionOnEmptyResult: true
  });
  const intro = kind === 'test' ? 'This is your wake-up test.' : 'Good morning. Time to get up.';
  gather.say({ voice }, second ? 'I missed that. Say I am up, or press one for awake. Press two if the pillow is winning.' :
    'Hey, it’s Aegis, your AI assistant. ' + intro + ' ' + jokes[attempt - 1] + ' Tell me when you’re awake.');
  xml.hangup();
  return xml.toString();
}

export function finish(message) {
  const xml = new twilio.twiml.VoiceResponse();
  xml.say({ voice }, message);
  xml.hangup();
  return xml.toString();
}

function sign(config, kind, id, start, attempt) {
  return createHmac('sha256', config.signing)
    .update(JSON.stringify([kind, id, start, attempt])).digest('hex');
}

async function schedule(queue, config, kind, alarm, now) {
  const { id, count, spacing } = alarm;
  const messages = alarm.starts.flatMap(start => Array.from({ length: count }, (_, i) => {
    const attempt = i + 1;
    const due = start + i * spacing * minute;
    const proof = sign(config, kind, id, start, attempt);
    const delaySeconds = Math.max(0, Math.ceil((due - now) / 1000));
    return {
      payload: { kind, id, start, attempt, proof }, idempotencyKey: proof,
      delaySeconds, retentionSeconds: delaySeconds + 3600
    };
  }));
  const results = await queue.sendBatch('aegis-wake', messages);
  if (results.length !== messages.length || results.some(r => r.status === 'failed')) {
    throw new Error('Schedule incomplete');
  }
}

export async function arm(queue, config, store, kind, starts, now = Date.now()) {
  const alarm = {
    id: randomUUID(), starts, start: starts[0], count: kind === 'test' ? 1 : 6,
    spacing: 5, status: 'scheduled', attempt: 0
  };
  // Commit only after every attempt is accepted. Orphan messages cannot dial.
  const { revision } = await store.get(kind);
  await schedule(queue, config, kind, alarm, now);
  await store.put(kind, alarm, revision);
  return alarm;
}

export async function deliver(config, store, job, now = Date.now()) {
  const { kind, id, start, attempt, proof } = job || {};
  if (!['test', 'morning'].includes(kind) || typeof proof !== 'string' ||
      !matches(proof, sign(config, kind, id, start, attempt))) return;
  if (typeof store === 'function') store = await store();
  const { data: alarm } = await store.get(kind);
  if (alarm?.id !== id || alarm.status === 'off' || attempt > alarm.count ||
      (start < alarm.start || !alarm.starts.includes(start))) return;
  const due = start + (attempt - 1) * alarm.spacing * minute;
  if (now < due) throw new Error('Early delivery');

  const claimed = await change(store, kind, current => {
    if (current?.id !== id || current.status === 'off') return;
    if (current.start < start && current.starts.includes(start)) {
      current = { ...current, start, attempt: 0, status: 'scheduled' };
    }
    if (current.start !== start || current.status === 'awake' || current.attempt >= attempt) return;
    return { ...current, attempt, sid: null,
      status: now > due + minute ? 'missed' : 'dialing' };
  });
  if (claimed?.status !== 'dialing') return;
  const stillCurrent = current => current?.id === id && current.start === start &&
    current.status === 'dialing' && current.attempt === attempt;
  if (!stillCurrent((await store.get(kind)).data)) return;
  // Claim before creating the paid call. Never blindly retry a network timeout
  // that may have placed a call. The next distinct attempt remains scheduled.
  let sid;
  try {
    const call = await store.client.calls.create({
      from: config.from, to: config.owner, timeout: 30, timeLimit: 75,
      twiml: wakePrompt(config, kind, id, attempt)
    });
    sid = call.sid;
  } catch {
    console.warn('Wake-up call request failed or timed out.');
  }
  await change(store, kind, current => stillCurrent(current) &&
    { ...current, sid: sid || null, status: sid ? 'requested' : 'failed' });
}
