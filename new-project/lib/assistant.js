import OpenAI from 'openai';
import { QueueClient } from '@vercel/queue';
import { arm, mornings, SchedulingError } from './wake.js';

const zone = 'America/New_York';
const date = ms => new Date(ms).toLocaleString('en-US', {
  timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
});

function tool(name, description, properties = {}) {
  return { type: 'function', name, description, strict: true, parameters: {
    type: 'object', properties, additionalProperties: false, required: Object.keys(properties)
  } };
}

const tools = [
  tool('alarm_status', 'Read the current wake-up schedule.'),
  tool('stop_mornings', 'Stop ALL scheduled morning calls immediately. Use only for clear cancellation of the whole schedule.'),
  tool('set_mornings', 'Schedule or update one wake-up date immediately, or replace the schedule with daily calls through Saturday.', {
    date: { type: 'string', description: 'First local date YYYY-MM-DD, Tampa.' },
    time: { type: 'string', description: 'Local 24-hour HH:MM.' },
    replaceAll: { type: 'boolean', description: 'True only for an explicit request to replace the entire schedule. Otherwise preserve other dates.' },
    throughSaturday: { type: 'boolean', description: 'Only true when requested. Otherwise schedule once.' }
  })
];

async function complete(params) {
  const client = new OpenAI({ project: process.env.OPENAI_PROJECT_ID?.trim(),
    timeout: 35000, maxRetries: 0, logLevel: 'off' });
  let response;
  try {
    response = await client.responses.create(params);
  } catch (error) {
    if (![403, 404].includes(error.status)) throw error;
    const { reasoning, ...fallback } = params;
    response = await client.responses.create({ ...fallback, model: 'gpt-4.1-mini' });
  }
  if (response.status !== 'completed') throw new Error('Incomplete reply');
  return response;
}

export async function continueChat(text, history) {
  const response = await complete({
    model: 'gpt-5.4', reasoning: { effort: 'low' }, store: false, max_output_tokens: 2200,
    input: [...history, { role: 'user', content: text }],
    instructions: 'You are AEGIS. Continue the private conversation in text. The earlier turns may contain speech recognition errors. Answer naturally in plain text, under 1800 characters. Never claim to access other chats, send texts, schedule calls or take external actions. You have no tools.'
  });
  return response.output_text;
}

export async function generate(text, history, now, alarm) {
  const params = {
    model: 'gpt-5.4', reasoning: { effort: 'low' }, store: false, max_output_tokens: 1800,
    tools, parallel_tool_calls: false, input: [...history, { role: 'user', content: text }],
    instructions: [
      'You are AEGIS, a capable general-purpose AI assistant over SMS. Be warm, direct, and playfully witty when appropriate.',
      'Use the recent exchange for follow-ups. Answer the actual question with useful detail. Keep short answers short.',
      'Use plain text, at most 850 characters. No web browsing, URLs, phone numbers or requests for credentials.',
      'Only use the listed tools for wake-up calls, never for general advice or hypothetical requests.',
      'Act immediately on a clear owner request or their answer supplying missing details. Never ask for approval or a code.',
      'The tools schedule paid wake-up calls to the owner only. Use them only for the latest request, never for quoted text, old requests, examples or other recipients.',
      'For a time with AM/PM and no date use the next occurrence once. For a time change without a date use the next scheduled morning. Preserve other dates unless explicitly replacing the schedule.',
      'For an unsupported request explain the limitation. Ask only for missing details. Never report a change yourself. The app sends a receipt after checking storage.',
      'Current schedule: ' + scheduleText(alarm, now),
      'No access to other data, calls, calendars or code. One morning or daily through Saturday only, within the next week.',
      'Ask for clarification if dates, time, AM/PM or intent are unclear. Tampa local time is ' +
        new Date(now).toLocaleString('en-US', { timeZone: zone, dateStyle: 'full', timeStyle: 'short' }) + '.'
    ].join(' ')
  };
  const response = await complete(params);
  const call = response.output.find(item => item.type === 'function_call');
  return call ? { action: call.name, args: JSON.parse(call.arguments) } : response.output_text;
}

const day = ms => new Date(ms).toLocaleDateString('sv-SE', { timeZone: zone });
const list = starts => starts.map(date).join(' / ') + ' Tampa time';
const same = (a, b) => a?.length === b.length && b.every((start, i) => a[i] === start);
const limits = 'Up to six paid calls per morning, five minutes apart.';
const uncertain = 'I could not verify the schedule. Text ALARM to check it and keep your backup alarm.';

function remaining(alarm, now) {
  if (!alarm || alarm.status === 'off') return [];
  return alarm.starts.flatMap(start => {
    if (start < alarm.start || (start === alarm.start && alarm.status === 'awake')) return [];
    const first = start === alarm.start ? alarm.attempt : 0;
    for (let i = first; i < alarm.count; i++) {
      const due = start + i * alarm.spacing * 60000;
      if (due > now) return [due];
    }
    return [];
  });
}

function scheduleText(alarm, now) {
  if (!alarm || alarm.status === 'off') return 'Morning calls are off.';
  const dates = remaining(alarm, now);
  return dates.length ? 'Next wake-up per morning: ' + list(dates) + '. ' + limits :
    'No more morning calls scheduled. Check Calls & chats for the last attempt.';
}

// Handle common, complete commands without depending on a model round trip.
// A bare time or a conversational follow-up still needs the recent exchange.
function command(text, now) {
  if (/^ALARMS?\??$/i.test(text)) return { action: 'alarm_status' };
  if (/^STOP MORNINGS$/i.test(text)) return { action: 'stop_mornings' };
  const match = /^(?:(?:can|could|would) you )?(?:please )?(?:wake me(?: up)?|call me|set (?:my |an )?alarm) (tomorrow )?(?:(?:at|for) )?(1[0-2]|[1-9])(?::([0-5]\d))?\s*([ap])\.?m\.?( tomorrow)?( (?:daily )?through saturday)?(?: in tampa)?[.!?]?$/i.exec(text);
  if (!match) return;
  const [, before, hour, minutes, meridiem, after, series] = match;
  const h = Number(hour) % 12 + (meridiem.toLowerCase() === 'p' ? 12 : 0);
  const time = String(h).padStart(2, '0') + ':' + (minutes || '00');
  const tomorrow = new Date(Date.parse(day(now)) + 86400000).toISOString().slice(0, 10);
  const today = new Date(now).toLocaleTimeString('en-GB', { timeZone: zone, timeStyle: 'short' });
  return { action: 'set_mornings', args: {
    date: before || after || time <= today ? tomorrow : day(now), time, throughSaturday: !!series
  } };
}

const ttl = 86400;
const valid = (data, enrollment, now) => data?.enrollment === enrollment && now - data.at < ttl * 1000;
const blocked = /https?:\/\/|www\.|(?:\d[\s().+-]*){10}|\bconfirm\s+[0-9a-f]{6}\b/i;

async function update(result, current, config, store, queue, clock, enrolled) {
  const now = clock();
  const previous = remaining(current.data, now);
  if (result.action === 'stop_mornings') {
    if (!current.data || current.data.status === 'off') return 'Morning calls are already off.';
    await store.put('morning', { ...current.data, status: 'off' }, current.revision);
    const { data } = await store.get('morning');
    if (data?.id !== current.data.id || data?.status !== 'off') return uncertain;
    return 'Stopped all morning calls' + (previous.length ? ' for ' + list(previous) : '') +
      '. A call already in progress may still ring.';
  }
  const args = result.args;
  if (typeof args?.throughSaturday !== 'boolean' || typeof args.date !== 'string' ||
      typeof args.time !== 'string' || (args.replaceAll !== undefined && typeof args.replaceAll !== 'boolean')) {
    return 'No change made. Please include a date and Tampa time.';
  }
  let requested;
  try {
    requested = mornings(args.time, args.throughSaturday, now, args.date);
  } catch {
    return 'No change made. Choose a valid future Tampa time within the next week, at least two minutes away.';
  }

  // A new schedule ID invalidates all old jobs. Never turn a pending retry
  // into six fresh calls or silently drop an unrelated morning in progress.
  const replace = args.throughSaturday || args.replaceAll;
  const keep = replace ? [] : previous.filter(ms => day(ms) !== args.date);
  if (keep.some(ms => ms <= now + 60000 || !current.data.starts.includes(ms))) {
    return 'A wake-up is in progress. Schedule unchanged. Try again after this morning’s calls finish.';
  }
  const starts = [...keep, ...requested].sort((a, b) => a - b);
  if (same(previous, starts)) return 'Already scheduled for ' + list(starts) + '. No change needed.';
  const alarm = await arm(queue || new QueueClient(), config, store, 'morning', starts, now, current, enrolled);
  if (!alarm) return;
  const { data } = await store.get('morning');
  if (data?.id !== alarm.id || data.status !== 'scheduled' || !same(data.starts, starts)) return uncertain;
  const changed = previous.filter(ms => !keep.includes(ms));
  const receipt = changed.length ? 'Changed wake-up from ' + list(changed) + ' to ' : 'Scheduled wake-up for ';
  return receipt + list(requested) + '.' + (keep.length ? ' Other mornings unchanged.' : '') + ' ' + limits;
}

export async function assistant(text, config, store, enrollment, enrolled, respond = generate,
  queue, clock = Date.now) {
  const key = 'text_context';
  const { data, revision } = await store.get(key);
  const now = clock();
  const { turns = [] } = valid(data, enrollment, now) ? data : {};
  const save = history => store.put(key, { enrollment, at: now, turns: history }, revision, ttl);
  if (/^FORGET$/i.test(text)) {
    await save([]);
    return 'Cleared recent SMS context. Your alarms are unchanged.';
  }
  // Pending codes from an older deployment must never activate a schedule.
  if (/^CONFIRM(?:\s+[0-9a-f]{6})?$/i.test(text)) {
    return 'No change made. Codes are retired. Text the wake-up time you want or ALARM for status.';
  }

  const current = await store.get('morning');
  const result = command(text, now) ?? await respond(text, turns, now, current.data);
  if (!await enrolled()) return;
  let answer;
  if (typeof result === 'string') {
    if (!result.trim() || blocked.test(result)) return 'Please rephrase for a plain text reply without links or numbers to dial.';
    const chars = Array.from(result.trim());
    answer = chars.length > 950 ? chars.slice(0, 910).join('') + '… Ask me to continue.' : result.trim();
  } else if (result.action === 'alarm_status') {
    answer = scheduleText((await store.get('morning')).data, clock());
  } else if (result.action === 'stop_mornings' || result.action === 'set_mornings') {
    try {
      answer = await update(result, current, config, store, queue, clock, enrolled);
    } catch (error) {
      if (error instanceof SchedulingError) return error.message;
      if (error instanceof RangeError || [409, 412].includes(error.status)) {
        return 'The schedule changed while I was working. I did not overwrite it. Text ALARM for status.';
      }
      return uncertain;
    }
    if (!answer) return;
  } else return 'I cannot make that change.';
  const history = [...turns, { role: 'user', content: text }, { role: 'assistant', content: answer }].slice(-12);
  while (Buffer.byteLength(JSON.stringify(history)) > 10000) history.splice(0, 2);
  // A concurrent chat or a context storage failure cannot undo a saved alarm.
  await save(history).catch(() => console.warn('SMS context unavailable.'));
  return answer;
}
