import { randomUUID } from 'node:crypto';
import { seal, unseal } from './private.js';

const ttl = 30 * 86400;
const validId = /^\d{13}_[0-9a-f]{32}$/;

function index(store) {
  return store.service.syncMaps(store.name('history')).syncMapItems;
}

export async function prepareHistory(store) {
  try {
    await store.service.syncMaps.create({ uniqueName: store.name('history') });
  } catch (error) {
    if (error.status !== 409) throw error;
  }
}

export async function listCalls(store) {
  try {
    const items = await index(store).list({ order: 'desc' });
    return items.map(item => item.key).filter(key => validId.test(key));
  } catch (error) {
    if (error.status === 404) return [];
    throw error;
  }
}

export async function readCall(store, config, id, remove = false) {
  if (!validId.test(id)) throw new Error('Invalid call');
  const map = store.service.syncMaps(store.name(id));
  if (remove) {
    try {
      await map.remove();
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    await index(store)(id).remove();
    return [];
  }
  const saved = await map.syncMapItems.list({ order: 'asc' });
  return saved.map(({ key, data }) => unseal(config, id + '/' + key, data));
}

// Save completed utterances incrementally. Transcription may finish after the
// assistant has already spoken, so order by item creation, not arrival time.
export function capture(control, config, store, duration = 285000) {
  const id = Date.now() + '_' + randomUUID().replaceAll('-', '');
  const orders = new Map();
  const seen = new Set();
  const order = item => {
    if (!orders.has(item)) orders.set(item, orders.size);
    return String(orders.get(item)).padStart(6, '0');
  };
  let partial = false;
  const ready = Promise.resolve(store)
    .then(async store => {
      const maps = store.service.syncMaps;
      const map = await maps.create({ uniqueName: store.name(id), ttl });
      await index(store).create({ key: id, data: { version: 1 }, itemTtl: ttl });
      return maps(map.sid).syncMapItems;
    }).catch(() => { partial = true; });
  let pending = Promise.resolve();
  function save(role, event) {
    const text = event.transcript?.trim();
    if (!text || !event.item_id || seen.has(event.item_id)) return;
    seen.add(event.item_id);
    const key = order(event.item_id);
    pending = pending.then(async () => {
      const items = await ready;
      if (!items) return;
      // Each Sync object is limited to 16 KiB after encryption and base64.
      const parts = Array.from(text);
      for (let i = 0; i < parts.length; i += 1800) {
        const part = key + '_' + String(i).padStart(6, '0');
        const data = seal(config, id + '/' + part, { role, text: parts.slice(i, i + 1800).join('') });
        await items.create({ key: part, data });
      }
    }).catch(() => { partial = true; });
  }

  control.on('conversation.item.added', event => order(event.item.id));
  control.on('conversation.item.input_audio_transcription.completed', e => save('You', e));
  control.on('conversation.item.input_audio_transcription.failed', () => { partial = true; });
  control.on('response.output_audio_transcript.done', e => save('AEGIS', e));
  return new Promise(resolve => {
    const timer = setTimeout(() => control.close(), duration);
    control.socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  }).then(async () => {
    await ready;
    await pending;
    if (partial) console.warn('Some transcript data could not be saved.');
  });
}
