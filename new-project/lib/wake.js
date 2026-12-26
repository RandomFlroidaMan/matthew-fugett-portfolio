import { deliverReminder } from './reminders.js';
import { tampa, zone } from './tampa.js';
import { createHmac, randomUUID } from 'node:crypto';
import { earlierWake, morningBrief, trafficMornings } from './commute.js';
import { speak } from './wake-audio.js';
import twilio from 'twilio';
import { change, matches } from './private.js';

const minute = 60_000;
const day = 24 * 60 * minute;
export function mornings(time, throughSaturday, now = Date.now(), firstDate) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError('Choose a valid time.');
  const date = zone.format(now).slice(0, 10);
  let start = Date.parse(date + 'T00:00:00Z');
  if (firstDate !== undefined) {
    start = Date.parse(firstDate + 'T00:00:00Z');
    if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== firstDate ||
        tampa(start, time) <= now + minute) throw new RangeError('Choose a future Tampa date and time.');
  } else if (time <= zone.format(now).slice(-5) || tampa(start, time) <= now + minute) start += day;
  const count = throughSaturday ? 7 - new Date(start).getUTCDay() : 1;
  const starts = Array.from({ length: count }, (_, i) => tampa(start + i * day, time));
  if (starts.at(-1) - now > 13 * day) {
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

export async function wakePrompt(config, kind, id, attempt, second = false, brief = '') {
  const xml = new twilio.twiml.VoiceResponse();
  const action = config.origin + '/api/awake?alarm=' + kind + '&id=' + id +
    '&attempt=' + attempt + '&round=' + (second ? 2 : 1);
  const gather = xml.gather({
    input: 'dtmf speech', numDigits: 1, language: 'en-US', action, method: 'POST', timeout: 9,
    speechTimeout: '2', actionOnEmptyResult: true
  });
  const intro = kind === 'test' ? 'This is your wake-up test.' : 'Good morning. Time to get up.';
  const instructions = kind === 'test' ? 'Say I’m up, or press one to confirm.' : 'Tell me when you’re awake.';
  const includeBrief = brief && kind === 'morning' && attempt === 1 && !second;
  await speak(gather, config, second ? 'I missed that. Say I am up, or press one for awake. Press two if the pillow is winning.' :
    'Hey, it’s Aegis, your AI assistant. ' + intro + ' ' + jokes[attempt - 1] + (includeBrief ? '' : ' ' + instructions), second ? 3500 : 7000);
  if (includeBrief) {
    gather.say({ voice: 'Google.en-US-Neural2-F' }, brief + ' ' + instructions);
  }
  xml.hangup();
  return xml.toString();
}

export async function finish(config, message) {
  const xml = new twilio.twiml.VoiceResponse();
  await speak(xml, config, message);
  xml.hangup();
  return xml.toString();
}

function sign(config, kind, id, start, attempt) {
  return createHmac('sha256', config.signing)
    .update(JSON.stringify([kind, id, start, attempt])).digest('hex');
}

// Queue errors may contain authentication or request data. Only surface known causes.
export class SchedulingError extends Error {
  constructor(error) {
    const messages = new Map([
      ['UnauthorizedError', 'Vercel Queues could not authenticate the deployment.'],
      ['ForbiddenError', 'Vercel denied queue access for this deployment.'],
      ['BadRequestError', 'Vercel Queues rejected a scheduling request.'],
      ['ConsumerDiscoveryError', 'Vercel could not find the wake-up worker.'],
      ['ConsumerRegistryNotConfiguredError', 'Vercel has no queue worker registry configured.'],
      ['TooManyRequestsError', 'Vercel Queues is busy. Try again in a minute.'],
      ['InternalServerError', 'Vercel Queues is temporarily unavailable.']
    ]);
    let reason = messages.get(error.name);
    if (error.message?.startsWith('Failed to get OIDC token')) reason = 'Vercel did not supply a queue sign-in token (OIDC).';
    if (error.message?.startsWith('No deployment ID')) reason = 'Vercel did not supply the deployment ID.';
    super((reason || 'Could not reach Vercel Queues.') + ' Schedule unchanged. You can still use Call me now.');
  }
}

async function schedule(queue, config, kind, alarm, now) {
  const { id, count, spacing } = alarm;
  const maxRetention = 7 * day / 1000;
  function message(start, attempt, delaySeconds) {
    const proof = sign(config, kind, id, start, attempt);
    return {
      payload: { kind, id, start, attempt, proof }, idempotencyKey: proof,
      delaySeconds, retentionSeconds: Math.min(maxRetention, delaySeconds + 3600)
    };
  }
  const checks = [];
  const messages = alarm.starts.flatMap(start => {
    const delay = Math.max(0, Math.ceil((start - now) / 1000));
    // Allow at least five minutes of retention after the final retry. For
    // more distant dates a signed, non-dialing job queues that day's calls
    // halfway through the 13-day horizon, within Vercel's seven-day limit.
    if (delay + (count - 1) * spacing * 60 + 300 > maxRetention) {
      return [message(start, 0, 6.5 * day / 1000)];
    }
    if (alarm.trafficStarts?.includes(start)) {
      checks.push(message(start, -1, Math.max(30, delay - 65 * 60)));
    }
    return Array.from({ length: count }, (_, i) => message(start, i + 1, delay + i * spacing * 60));
  });
  // Publish individual delayed messages. Limit concurrent requests and keep
  // jobs inactive until the entire schedule has been accepted.
  try {
    for (let i = 0; i < messages.length; i += 4) {
      await Promise.all(messages.slice(i, i + 4).map(({ payload, ...options }) =>
        queue.send('aegis-wake', payload, options)));
    }
  } catch (error) {
    throw new SchedulingError(error);
  }
  // Optional forecasts must never invalidate a successfully queued alarm.
  await Promise.all(checks.map(async ({ payload, ...options }) => {
    try { await queue.send('aegis-wake', payload, options); }
    catch {
      alarm.trafficStarts = alarm.trafficStarts.filter(ms => ms !== payload.start);
      console.warn('Traffic check unavailable. Keeping the original wake-up.');
    }
  }));
}

function checkTest(current, now) {
  if (current?.status === 'scheduled' && current.start + minute >= now) {
    throw new RangeError('A test is scheduled. Cancel it first or wait for the call.');
  }
  if (current?.attempt && now < (current.claimedAt ?? current.start) + 2 * minute) {
    throw new RangeError('A test was just requested. Wait two minutes between tests, then refresh.');
  }
}

export async function callNow(config, store, now = Date.now()) {
  // The one-off path needs no queue. Claim the same test slot as delayed tests.
  const claimed = await change(store, 'test', current => {
    checkTest(current, now);
    return { id: randomUUID(), starts: [now], start: now, count: 1, spacing: 5,
      attempt: 1, claimedAt: now, status: 'dialing', sid: null };
  });
  return requestCall(config, store, 'test', claimed);
}

export async function arm(queue, config, store, kind, starts, now = Date.now(), expected, stillEnrolled) {
  const alarm = {
    id: randomUUID(), starts, start: starts[0], count: kind === 'test' ? 1 : 6,
    spacing: 5, status: 'scheduled', attempt: 0
  };
  // Commit only after every attempt is accepted. Orphan messages cannot dial.
  const { revision, data } = await store.get(kind);
  if (expected && expected.revision !== revision) throw new RangeError('Schedule changed. Review it again.');
  if (kind === 'test' && data?.status !== 'awake') checkTest(data, now);
  if (kind === 'morning') {
    // Adding another day by text preserves earlier adjustments on retained dates.
    const retained = starts.filter(ms => data?.status !== 'off' && data?.advanced?.[ms]);
    if (retained.length) alarm.advanced = Object.fromEntries(retained.map(ms => [ms, data.advanced[ms]]));
    const checks = await trafficMornings(store, starts.filter(ms => !retained.includes(ms)), now).catch(() => []);
    if (checks.length) alarm.trafficStarts = checks;
  }
  await schedule(queue, config, kind, alarm, now);
  if (stillEnrolled && !await stillEnrolled()) return;
  await store.put(kind, alarm, revision);
  return alarm;
}

export async function deliver(config, store, job, now = Date.now(), queue) {
  if (job?.kind === 'reminder') return deliverReminder(config, store, job, now);
  const { kind, id, start, attempt, proof } = job || {};
  if (!['test', 'morning'].includes(kind) || typeof proof !== 'string' ||
      !matches(proof, sign(config, kind, id, start, attempt))) return;
  if (typeof store === 'function') store = await store();
  const { data: alarm } = await store.get(kind);
  if (alarm?.id !== id || alarm.status === 'off' || attempt > alarm.count ||
      (start < alarm.start || !alarm.starts.includes(start))) return;
  if (attempt === -1) {
    if (kind !== 'morning' || !alarm.trafficStarts?.includes(start) || start <= now + 2 * minute ||
        (alarm.start === start && alarm.status !== 'scheduled')) return;
    if (start - now > 65 * minute) throw new Error('Early forecast delivery');
    const shift = await earlierWake(store, start, now).catch(() => null);
    if (!shift) return;
    const { next, revision } = shift;
    const previous = alarm.starts[alarm.starts.indexOf(start) - 1];
    if (previous && next < previous + alarm.count * alarm.spacing * minute) return;
    // All six replacement jobs must exist before the saved time changes.
    // Until then even partially published jobs cannot pass the starts check.
    try {
      await schedule(queue, config, kind, { ...alarm, starts:[next], trafficStarts:[] }, now);
    } catch { return; }
    if ((await store.get('commute')).revision !== revision) return;
    return change(store, kind, current => {
      if (current?.id !== id || current.status === 'off' || !current.starts.includes(start) ||
          current.start > start || (current.start === start && current.status !== 'scheduled')) return;
      return { ...current, starts:current.starts.map(ms => ms === start ? next : ms),
        start:current.start === start ? next : current.start,
        trafficStarts:current.trafficStarts.filter(ms => ms !== start),
        advanced:{ ...current.advanced, [next]:(start - next) / minute } };
    });
  }
  if (attempt === 0) {
    if (kind !== 'morning' || start <= now || (alarm.start === start && alarm.status === 'awake')) return;
    if (start - now > 6.5 * day) throw new Error('Early scheduling delivery');
    // Re-publishing on a retry uses the same signed idempotency keys.
    return schedule(queue, config, kind, { ...alarm, starts: [start] }, now);
  }
  const due = start + (attempt - 1) * alarm.spacing * minute;
  if (now < due) throw new Error('Early delivery');

  const claimed = await change(store, kind, current => {
    if (current?.id !== id || current.status === 'off') return;
    if (current.start < start && current.starts.includes(start)) {
      current = { ...current, start, attempt: 0, status: 'scheduled' };
    }
    if (current.start !== start || current.status === 'awake' || current.attempt >= attempt) return;
    return { ...current, attempt, claimedAt: now, sid: null, failureCode: null,
      status: now > due + minute ? 'missed' : 'dialing' };
  });
  if (claimed?.status !== 'dialing') return;
  return requestCall(config, store, kind, claimed);
}

async function requestCall(config, store, kind, { id, start, attempt, advanced }) {
  const stillCurrent = current => current?.id === id && current.start === start &&
    current.status === 'dialing' && current.attempt === attempt;
  const early = advanced?.[start];
  const reason = early ? 'I moved your call up by ' + early + (early === 1 ? ' minute' : ' minutes') + ' for traffic. ' : '';
  const brief = kind === 'morning' && attempt === 1 ? reason + await morningBrief(store, Date.now()) : '';
  const twiml = await wakePrompt(config, kind, id, attempt, false, brief);
  const voice = twiml.includes('<Play>') ? 'Marin' : 'Backup voice';
  if (!stillCurrent((await store.get(kind)).data)) return;
  // Claim before creating the paid call. Never blindly retry a network timeout
  // that may have placed a call. The next distinct attempt remains scheduled.
  let sid, failureCode = null;
  try {
    const call = await store.client.calls.create({
      from: config.from, to: config.owner, timeout: 30, timeLimit: 75,
      twiml, record: false
    });
    sid = call.sid;
  } catch (error) {
    if (/^\d{5}$/.test(String(error.code))) failureCode = Number(error.code);
    console.warn('Wake-up call request failed or timed out.', failureCode);
  }
  return change(store, kind, current => stillCurrent(current) &&
    { ...current, sid: sid || null, voice, failureCode, status: sid ? 'requested' : 'failed' });
}
