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

// Sync, Messaging and Programmable Voice accept form-encoded requests.
// Use the server runtime's HTTPS transport and never forward credentials.
const transport = {
  async request({ uri, method, headers, params, data, username, password }) {
    const url = new URL(uri);
    if (!['https://sync.twilio.com', 'https://api.twilio.com', 'https://messaging.twilio.com'].includes(url.origin)) {
      throw new Error('Unsupported Twilio origin');
    }
    for (const [name, value] of Object.entries(params || {})) url.searchParams.set(name, value);
    const auth = Buffer.from(username + ':' + password).toString('base64');
    const response = await fetch(url, {
      method, headers: { ...headers, Authorization: 'Basic ' + auth },
      body: data ? new URLSearchParams(data) : undefined,
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4500)
    });
    return { statusCode: response.status, body: await response.text(), headers: Object.fromEntries(response.headers) };
  }
};

// Reuse the original default service by its real SID. If the account has no
// default, only an authenticated dashboard login can initialize AEGIS storage.
export async function storage(config, initialize = false) {
  const client = twilio(config.sid, config.token, { httpClient: transport });
  const services = client.sync.v1.services;
  const label = 'AEGIS private ' + config.namespace;
  const available = await services.list();
  let selected = available.find(s => s.friendlyName === label && s.aclEnabled) ||
    available.find(s => s.uniqueName === 'default');
  if (!selected && initialize) {
    selected = await services.create({ friendlyName: label, aclEnabled: true });
  }
  if (!/^IS[0-9a-f]{32}$/i.test(selected?.sid || '')) throw new Error('Sync unavailable');
  const service = services(selected.sid);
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
    async put(key, data, revision, ttl) {
      const encrypted = seal(config, key, data);
      if (revision == null) return docs.create({ uniqueName: name(key), data: encrypted, ttl });
      return docs(name(key)).update({ data: encrypted, ifMatch: revision, ttl });
    },
    async remove(key) {
      try { await docs(name(key)).remove(); }
      catch (error) { if (error.status !== 404) throw error; }
    }
  };
}

// Sync's conditional updates serialize overlapping queue deliveries and owner actions.
export async function change(store, key, update, ttl) {
  for (let tries = 0; tries < 4; tries++) {
    const { data, revision } = await store.get(key);
    const next = update(data);
    if (!next) return null;
    try {
      await store.put(key, next, revision, ttl);
      return next;
    } catch (error) {
      if (![409, 412].includes(error.status)) throw error;
    }
  }
  throw new Error('Concurrent update');
}
