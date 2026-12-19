import { setTimeout as delay } from 'node:timers/promises';
import { change } from './private.js';

export const daySeconds = 86400;
export const lifetime = library => library?.longer ? 30 * daySeconds : daySeconds;

export function recent(data, enrollment, now, ttl = daySeconds) {
  return enrollment && data?.enrollment === enrollment && now - data.at < ttl * 1000
    ? data.turns || [] : [];
}

export function append(turns, question, reply) {
  const next = [...turns, { role: 'user', content: question }, { role: 'assistant', content: reply }].slice(-40);
  // Sync documents have a 16 KiB limit including encryption and base64.
  while (Buffer.byteLength(JSON.stringify(next)) > 10000) next.splice(0, 2);
  return next;
}

// Twilio may deliver the next message while the previous model request is
// running on another worker. Only queue opaque delivery keys, never SMS bodies.
// The short lease lets waiting workers recover if an earlier invocation dies.
export async function inOrder(store, id, work) {
  const key = 'sms_order';
  const started = Date.now();
  const live = items => (items || []).filter(item => item.until > Date.now());
  const queued = await change(store, key, old => {
    const items = live(old?.items);
    if (items.length >= 12) return;
    return { items: [...items, { id, until: started + 135000 }] };
  }, 150);
  if (!queued) return false;
  try {
    let state = queued;
    while (live(state?.items)[0]?.id !== id) {
      if (Date.now() - started >= 90000 || !state?.items.some(item => item.id === id)) return false;
      await delay(500);
      state = (await store.get(key)).data;
    }
    if (Date.now() - started >= 90000) return false;
    // Renew when this message reaches the front of a long queue.
    if (Date.now() - started > 10000) {
      await change(store, key, old => ({ items: old.items.map(item =>
        item.id === id ? { id, until: Date.now() + 135000 } : item) }), 150);
    }
    await work();
    return true;
  } finally {
    await change(store, key, old => old && { items: live(old.items).filter(item => item.id !== id) }, 150)
      .catch(() => console.warn('SMS delivery lease will expire.'));
  }
}
