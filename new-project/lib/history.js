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

export async function callIndex(store, config, limit) {
  try {
    const items = await index(store).list({ order: 'desc', limit });
    return items.filter(item => validId.test(item.key)).map(({ key, data }) => {
      const tag = data?.value ? unseal(config, 'index/' + key, data).tag : null;
      return { id: key, tag };
    });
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
  return saved.flatMap(({ key, data }) => {
    const entry = unseal(config, id + '/' + key, data);
    return entry.turns || [entry];
  });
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
      const tag = config.projectTag;
      const map = await maps.create({ uniqueName: store.name(id), ...(tag ? {} : { ttl }) });
      try {
        const item = tag ? { data: seal(config, 'index/' + id, { tag }) } : { data: { version: 1 }, itemTtl: ttl };
        await index(store).create({ key: id, ...item });
      } catch (error) {
        await maps(map.sid).remove();
        throw error;
      }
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

// Store each follow-up and reply as one atomic item in the existing expiring map.
// Its key sorts after the numbered voice turns. Concurrent replies to the same
// transcript cannot overwrite one another.
export async function followUp(store, config, body, generate) {
  const { id, message, count } = body;
  if (typeof id !== 'string' || !validId.test(id) || typeof message !== 'string' ||
      !message.trim() || message.length > 1200) throw new RangeError('Check your question and try again.');
  const turns = await readCall(store, config, id);
  if (!turns.length || turns.length !== count) throw new RangeError('Reopen this chat to load the latest turns.');
  const history = [];
  let length = 0;
  for (const turn of turns.slice().reverse()) {
    length += turn.text.length;
    if (length > 30000) break;
    history.unshift({ role: turn.role === 'You' ? 'user' : 'assistant', content: turn.text });
  }
  const text = await generate(message.trim(), history);
  const pair = [{ role: 'You', text: message.trim() }, { role: 'AEGIS', text }];
  if (!text?.trim() || Buffer.byteLength(JSON.stringify(pair)) > 11000) {
    throw new RangeError('Reply unavailable or too long. Try a shorter question.');
  }
  const key = 'text_' + String(count).padStart(8, '0');
  await store.service.syncMaps(store.name(id)).syncMapItems.create({
    key, data: seal(config, id + '/' + key, { turns: pair })
  });
  return { turns: [...turns, ...pair] };
}
