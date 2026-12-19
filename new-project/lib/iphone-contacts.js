import { randomBytes } from 'node:crypto';

const manifestKey = 'iphone_contacts';
export const contactUploadLimit = 2 * 1024 * 1024;
const maxContacts = 5000;
const chunkLimit = 8500;
export const emailAddress = /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;
export const contactPhone = value => {
  if (typeof value !== 'string') return '';
  const phone = value.replace(/^tel:/i, '').trim();
  return /^(?:\+?[\d(). -]{6,30})(?:\s*(?:x|ext\.?|;ext=)\s*\d{1,8})?$/i.test(phone) &&
    (phone.match(/\d/g) || []).length >= 7 ? phone : '';
};
const clean = (value, max) => value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const unescape = value => value.replace(/\\([nN,;\\])/g, (_, c) => /n/i.test(c) ? ' ' : c);

export function parseIphoneVCard(vcard) {
  if (typeof vcard !== 'string' || Buffer.byteLength(vcard) > contactUploadLimit) {
    throw new RangeError('Choose a Contacts vCard export under 2 MB, with contact photos excluded.');
  }
  const lines = vcard.replace(/^\ufeff/, '').replace(/\r\n?|\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
  let card;
  const rows = [];
  for (const line of lines) {
    if (/^BEGIN:VCARD$/i.test(line)) { card = { emails: [], phones: [] }; continue; }
    if (!card) continue;
    if (/^END:VCARD$/i.test(line)) {
      const name = card.name || card.structured;
      if (name && (card.emails.length || card.phones.length)) {
        rows.push({ name, emails: [...new Set(card.emails)].slice(0, 12), phones: [...new Set(card.phones)].slice(0, 12) });
        if (rows.length > maxContacts) throw new RangeError('Choose an iPhone contact list with up to 5,000 entries.');
      }
      card = undefined;
      continue;
    }
    const match = /^(?:[^.:;]+\.)?(FN|N|EMAIL|TEL)(?:;[^:]*)?:(.*)$/i.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    switch (key.toUpperCase()) {
      case 'FN': card.name = clean(unescape(raw), 120); break;
      case 'N': {
        const [family, given, middle, prefix, suffix] = raw.split(/(?<!\\);/).map(unescape);
        card.structured = clean([prefix, given, middle, family, suffix].filter(Boolean).join(' '), 120);
        break;
      }
      case 'EMAIL': {
        const email = unescape(raw).replace(/^mailto:/i, '').trim().toLowerCase();
        if (email.length <= 253 && emailAddress.test(email)) card.emails.push(email);
        break;
      }
      case 'TEL': {
        const phone = contactPhone(unescape(raw));
        if (phone) card.phones.push(phone);
      }
    }
  }
  if (!rows.length) throw new RangeError('This vCard has no named contacts with an email address or phone number.');
  return rows;
}

function contactChunks(rows) {
  const chunks = [];
  let rowsInChunk = [], bytes = 2;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (rowsInChunk.length && bytes + size > chunkLimit) {
      chunks.push(rowsInChunk);
      rowsInChunk = [];
      bytes = 2;
    }
    rowsInChunk.push(row);
    bytes += size;
  }
  return [...chunks, rowsInChunk];
}
const chunkKey = (generation, index) => manifestKey + '_' + generation + '_' + index;
async function removeChunks(store, manifest) {
  if (!manifest?.generation) return true;
  let ok = true;
  for (let i = 0; i < manifest.chunks; i += 8) {
    const jobs = Array.from({ length: Math.min(8, manifest.chunks - i) }, (_, j) =>
      store.remove(chunkKey(manifest.generation, i + j)));
    if ((await Promise.allSettled(jobs)).some(result => result.status !== 'fulfilled')) ok = false;
  }
  return ok;
}

function retire(data) {
  const old = Array.isArray(data?.retired) ? data.retired : [];
  return data?.generation ? [...old, { generation: data.generation, chunks: data.chunks }] : old;
}

async function clearRetired(store, manifest) {
  if (!manifest.retired.length) return true;
  const remaining = [];
  for (const old of manifest.retired) {
    if (!await removeChunks(store, old)) remaining.push(old);
  }
  const current = await store.get(manifestKey);
  if (current.data?.generation === manifest.generation && current.data?.at === manifest.at) {
    try { await store.put(manifestKey, { ...current.data, retired: remaining }, current.revision); }
    catch (error) { if (![409, 412].includes(error.status)) throw error; }
  }
  return !remaining.length;
}

export async function iphoneContacts(body, store) {
  if (body.action === 'iphone-contacts-status') {
    const { data } = await store.get(manifestKey);
    return { count: data?.count || 0, at: data?.at || null, cleanupPending: Boolean(data?.retired?.length) };
  }
  const rows = body.action === 'iphone-contacts-import' ? parseIphoneVCard(body.vcard) : null;
  const previous = await store.get(manifestKey);
  if (body.action === 'iphone-contacts-remove') {
    // Hide the copy first so lookups cannot use a partially removed import.
    const next = { count: 0, at: Date.now(), retired: retire(previous.data) };
    await store.put(manifestKey, next, previous.revision);
    const cleaned = await clearRetired(store, next);
    return { count: 0, cleanupPending: !cleaned };
  }
  if (!rows) throw new RangeError('Choose a supported iPhone contacts action.');
  const chunks = contactChunks(rows);
  const next = { generation: randomBytes(10).toString('hex'), chunks: chunks.length, count: rows.length,
    at: Date.now(), retired: retire(previous.data) };
  let committing = false;
  try {
    for (let i = 0; i < chunks.length; i += 8) {
      const jobs = await Promise.allSettled(chunks.slice(i, i + 8).map((contacts, j) =>
        store.put(chunkKey(next.generation, i + j), { contacts })));
      if (jobs.some(result => result.status === 'rejected')) throw new Error('Could not save every contact chunk.');
    }
    committing = true;
    await store.put(manifestKey, next, previous.revision);
  } catch (error) {
    if (!committing) {
      await removeChunks(store, next);
      throw error;
    }
    // A lost response can leave a successful manifest write behind.
    // Keep the new chunks if the manifest points at them.
    const check = await store.get(manifestKey);
    if (check.data?.generation !== next.generation) {
      await removeChunks(store, next);
      throw error;
    }
  }
  const cleaned = await clearRetired(store, next);
  return { count: next.count, at: next.at, cleanupPending: !cleaned };
}

export async function searchIphoneContacts(store, query, limit = 10) {
  const { data } = await store.get(manifestKey);
  if (!data?.count) return { configured: false, rows: [] };
  const rows = [];
  const needle = query.trim().toLowerCase();
  const digits = needle.replace(/\D/g, '');
  for (let i = 0; i < data.chunks && rows.length < limit; i += 8) {
    const chunks = await Promise.all(Array.from({ length: Math.min(8, data.chunks - i) }, (_, j) =>
      store.get(chunkKey(data.generation, i + j))));
    for (const chunk of chunks) {
      if (!chunk.data?.contacts) throw new Error('Your iPhone Contacts import changed. Try the search again.');
      for (const row of chunk.data.contacts) {
        if (row.name.toLowerCase().includes(needle) || row.emails.some(email => email.includes(needle)) ||
            (digits.length >= 4 && row.phones.some(phone => phone.replace(/\D/g, '').includes(digits)))) {
          rows.push({ ...row, source: 'iPhone' });
          if (rows.length === limit) return { configured: true, rows, truncated: true };
        }
      }
    }
  }
  return { configured: true, rows };
}
