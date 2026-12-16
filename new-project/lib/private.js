import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import twilio from 'twilio';

// Normalize only the purchased US line. Keep the caller allowlist strict.
function usLine(value) {
  const digits = value?.replace(/[ ().-]/g, '') || '';
  if (/^\d{10}$/.test(digits)) return '+1' + digits;
  if (/^1\d{10}$/.test(digits)) return '+' + digits;
  return digits;
}

// Only return fixed guidance to the browser. Never echo deployment values.
export function checkSettings(env = process.env) {
  const key = env.AEGIS_ACCESS_KEY?.trim();
  const sid = env.TWILIO_ACCOUNT_SID?.trim();
  const token = env.TWILIO_AUTH_TOKEN?.trim();
  const from = usLine(env.TWILIO_NUMBER);
  const owner = env.AEGIS_CALLERS?.split(',')[0].trim();
  const host = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const issues = [];
  if (env.VERCEL_ENV !== 'production') {
    issues.push(env.VERCEL_ENV ? 'Open the Production domain.' :
      'Enable automatic exposure of Vercel System Environment Variables.');
  } else if (!/^[a-z0-9.-]+$/i.test(host || '')) {
    issues.push('VERCEL_PROJECT_PRODUCTION_URL is unavailable. Check the Vercel Production domain and system variables.');
  }
  const missing = Object.entries({
    AEGIS_ACCESS_KEY: key, TWILIO_ACCOUNT_SID: sid, TWILIO_NUMBER: from,
    AEGIS_CALLERS: owner, TWILIO_AUTH_TOKEN: token
  }).filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) issues.push('Missing in this deployment — ' + missing.join(', ') + '.');
  if (key && !/^[!-~]{24,128}$/.test(key)) {
    issues.push('AEGIS_ACCESS_KEY needs 24–128 printable ASCII characters without spaces.');
  }
  if (sid && !/^AC[a-fA-F0-9]{32}$/.test(sid)) {
    issues.push('TWILIO_ACCOUNT_SID should be the Account SID beginning with AC from Twilio Home.');
  }
  if (owner && !/^\+1\d{10}$/.test(owner)) {
    issues.push('AEGIS_CALLERS must start with your personal cell in +1 followed by 10 digits.');
  }
  if (from && !/^\+1\d{10}$/.test(from)) {
    issues.push('TWILIO_NUMBER should be the purchased Twilio phone number, including +1.');
  } else if (from && owner === from) {
    issues.push('TWILIO_NUMBER must be your Twilio line and AEGIS_CALLERS must start with your separate personal cell.');
  }
  if (issues.length) return { config: null, error: issues.join(' ') + ' Check Vercel Production and redeploy after edits.' };
  const derive = label => createHmac('sha256', key).update([label, owner, from, sid].join('|')).digest();
  const config = {
    key, sid, token, owner, from, origin: 'https://' + host,
    namespace: 'aegis_' + derive('name').toString('hex').slice(0, 24),
    encryption: derive('storage'), signing: derive('alarm')
  };
  return { config };
}

export function privateSettings(env) {
  return checkSettings(env).config;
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
