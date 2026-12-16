import { Queue } from '@vercel/queue';
import { change, matches, checkSettings, storage } from '../lib/private.js';
import { listCalls, prepareHistory, readCall } from '../lib/history.js';
import { arm, mornings } from '../lib/wake.js';
import { rawBody } from '../lib/voice.js';

function summary(alarm) {
  if (!alarm) return null;
  const { starts, status, attempt, start } = alarm;
  return { starts, status, attempt, start };
}

export async function manage(body, config, store, queue, now = Date.now()) {
  switch (body.action) {
    case 'status': {
      const [morning, test, consent] = await Promise.all(
        ['morning', 'test', 'consent'].map(key => store.get(key)));
      return {
        suffix: config.owner.slice(-4), morning: summary(morning.data), test: summary(test.data),
        saving: !!consent.data?.enabled
      };
    }
    case 'preview':
      return { starts: mornings(body.time, body.series === true, now) };
    case 'test':
    case 'morning': {
      const test = body.action === 'test';
      const starts = test ? [now + 60000] : mornings(body.time, body.series === true, now);
      if (body.confirm !== config.owner.slice(-4) ||
          (!test && JSON.stringify(starts) !== JSON.stringify(body.starts))) {
        throw new RangeError('Review the dates and destination again.');
      }
      return summary(await arm(queue, config, store, body.action, starts, now));
    }
    case 'stop':
      if (!['test', 'morning'].includes(body.kind)) break;
      await change(store, body.kind, current => current && { ...current, status: 'off' });
      return {};
    case 'consent':
      if (typeof body.enabled !== 'boolean') break;
      if (body.enabled) await prepareHistory(store);
      await change(store, 'consent', () => ({ enabled: body.enabled, at: now }));
      return {};
    case 'list':
      return { calls: await listCalls(store) };
    case 'open':
    case 'delete':
      return { turns: await readCall(store, config, body.id, body.action === 'delete') };
  }
  throw new RangeError('Invalid request.');
}

export default async function desk(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  const send = (code, body) => res.writeHead(code).end(JSON.stringify(body));
  if (req.method !== 'POST') return send(405, {});
  const { config, error } = checkSettings();
  if (!config) return send(503, { error });
  if (!matches(req.headers.authorization, 'Bearer ' + config.key)) {
    return send(401, { error: 'Check your AEGIS access key.' });
  }
  const raw = await rawBody(req);
  if (!raw || raw.length > 2048) return send(400, {});
  try {
    const data = await manage(JSON.parse(raw), config, storage(config), new Queue());
    return send(200, data);
  } catch (error) {
    if (error instanceof RangeError) return send(400, { error: error.message });
    if (error.code === 20003) {
      return send(502, { error: 'Twilio rejected the credentials. Check that TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN belong to the same live account.' });
    }
    return send(502, { error: 'Could not confirm that action. Refresh to check the current status.' });
  }
}
