import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import twilio from 'twilio';

export function privateSettings(env = process.env) {
  const key = env.AEGIS_ACCESS_KEY?.trim();
  const sid = env.TWILIO_ACCOUNT_SID?.trim();
  const token = env.TWILIO_AUTH_TOKEN?.trim();
  const from = env.TWILIO_NUMBER?.trim();
  const owner = env.AEGIS_CALLERS?.split(',')[0].trim();
  const host = env.VERCEL_PROJECT_PRODUCTION_URL;
  if (env.VERCEL_ENV !== 'production' || !/^[a-z0-9.-]+$/i.test(host || '') ||
      !/^[!-~]{24,128}$/.test(key || '') || !/^AC[a-f0-9]{32}$/i.test(sid) || !token ||
      !/^\+1\d{10}$/.test(owner) || !/^\+1\d{10}$/.test(from) || owner === from) return null;
  const derive = label => createHmac('sha256', key).update([label, owner, from, sid].join('|')).digest();
  return {
    key, sid, token, owner, from, origin: 'https://' + host,
    namespace: 'aegis_' + derive('name').toString('hex').slice(0, 24),
    encryption: derive('storage'), signing: derive('alarm')
  };
}

export function matches(actual, expected) {
  const a = Buffer.from(actual || '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Bind ciphertext to its object so it cannot be copied to another call or setting.
export function seal(config, name, data) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.encryption, iv);
  cipher.setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
  return { value: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64') };
}

export function unseal(config, name, data) {
  const bytes = Buffer.from(data.value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', config.encryption, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
}

export function storage(config) {
  const client = twilio(config.sid, config.token, { timeout: 4500, autoRetry: false });
  const service = client.sync.v1.services('default');
  const name = key => config.namespace + '_' + key;
  const docs = service.documents;
  return {
    client, service, name,
    async get(key) {
      try {
        const doc = await docs(name(key)).fetch();
        return { revision: doc.revision, data: unseal(config, key, doc.data) };
      } catch (error) {
        if (error.status === 404) return { data: null };
        throw error;
      }
    },
    async put(key, data, revision) {
      const encrypted = seal(config, key, data);
      if (revision == null) return docs.create({ uniqueName: name(key), data: encrypted });
      return docs(name(key)).update({ data: encrypted, ifMatch: revision });
    }
  };
}

// Sync's conditional updates serialize overlapping queue deliveries and owner actions.
export async function change(store, key, update) {
  for (let tries = 0; tries < 4; tries++) {
    const { data, revision } = await store.get(key);
    const next = update(data);
    if (!next) return null;
    try {
      await store.put(key, next, revision);
      return next;
    } catch (error) {
      if (![409, 412].includes(error.status)) throw error;
    }
  }
  throw new Error('Concurrent update');
}
