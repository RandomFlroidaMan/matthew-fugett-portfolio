import twilio from 'twilio';
import { rawBody } from '../lib/voice.js';
import { change, privateSettings, storage } from '../lib/private.js';
import { finish, heardAwake, wakePrompt } from '../lib/wake.js';

export async function answer(config, store, url, fields) {
  const kind = url.searchParams.get('alarm');
  const id = url.searchParams.get('id');
  const attempt = Number(url.searchParams.get('attempt'));
  const first = url.searchParams.get('round') === '1';
  if (!['test', 'morning'].includes(kind) || fields.To !== config.owner || fields.From !== config.from ||
      fields.AccountSid !== config.sid || !/^CA[a-f0-9]{32}$/i.test(fields.CallSid)) return null;
  const valid = alarm => alarm?.id === id && alarm.attempt === attempt &&
    alarm.sid === fields.CallSid && alarm.status === 'requested';
  if (!heardAwake(fields)) {
    const { data } = await store.get(kind);
    if (!valid(data)) return null;
    const more = data.attempt < data.count;
    if (fields.Digits === '2') return finish(config, 'The pillow wins this round. ' +
      (more ? 'I’ll try again in about five minutes.' : 'That was the last call. Time to get up.'));
    if (first) return wakePrompt(config, kind, id, attempt, true);
    return finish(config, 'I didn’t catch a confirmation. Goodbye.');
  }
  const updated = await change(store, kind, alarm => valid(alarm) && { ...alarm, status: 'awake' });
  if (!updated) return null;
  return finish(config, kind === 'test' ? 'I heard you. Your wake-up test worked.' :
    'Got it. You’re up. I’ve stopped this morning’s calls. Have a great day.');
}

export default async function awake(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const config = privateSettings();
  if (!config || req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
    return res.writeHead(403).end();
  }
  const raw = await rawBody(req);
  if (raw === null) return res.writeHead(413).end();
  const params = new URLSearchParams(raw);
  const fields = Object.fromEntries(params);
  const url = new URL(req.url, config.origin);
  if (url.origin !== config.origin || url.pathname !== '/api/awake' ||
      params.size !== Object.keys(fields).length ||
      !twilio.validateRequest(config.token, req.headers['x-twilio-signature'], url.href, fields)) {
    return res.writeHead(403).end();
  }
  try {
    const xml = await answer(config, await storage(config), url, fields);
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
    res.end(xml || '<Response><Hangup/></Response>');
  } catch {
    res.writeHead(503).end();
  }
}
