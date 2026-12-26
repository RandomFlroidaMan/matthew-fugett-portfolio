import { createHmac, timingSafeEqual } from 'node:crypto';

export const conversationVoice = { model: 'gpt-realtime', voice: 'marin' };

export function configuration(env = process.env) {
  const callers = (env.AEGIS_CALLERS || '').split(',').map(n => n.trim());
  const project = env.OPENAI_PROJECT_ID?.trim();
  const token = env.TWILIO_AUTH_TOKEN?.trim();
  const webhookSecret = env.OPENAI_WEBHOOK_SECRET?.trim();
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!callers.every(n => /^\+[1-9]\d{7,14}$/.test(n)) ||
      !/^proj_[a-zA-Z0-9_-]+$/.test(project) ||
      !token || !webhookSecret || !apiKey) return null;
  return { callers, project, token, webhookSecret, apiKey };
}

// A signed OpenAI event alone does not prove that the SIP caller came through
// our Twilio number. Pass a short-lived proof in the SIP INVITE, without PII.
export function ticket(config, sid, issued = Math.floor(Date.now() / 1000), save = false, generation, owner = false) {
  const payload = issued + '.' + sid + (owner ? '.owner' : '') + (save ? '.save' : '') + (generation ? '.p' + generation : '');
  const mac = createHmac('sha256', config.token)
    .update('aegis.sip.v1.' + config.project + '.' + payload)
    .digest('base64url');
  return payload + '.' + mac;
}

export function authorizedInvite(config, headers) {
  const proofs = headers.filter(h => h.name?.toLowerCase() === 'x-aegis');
  if (proofs.length !== 1) return false;
  const value = proofs[0].value;
  if (!/^\d{10}\.CA[a-fA-F0-9]{32}(?:\.owner)?(?:\.save(?:\.p[0-9a-f]{24})?)?\.[A-Za-z0-9_-]{43}$/.test(value)) return false;
  const [issued, sid] = value.split('.');
  const generation = value.match(/\.save\.p([0-9a-f]{24})\./)?.[1];
  const age = Math.floor(Date.now() / 1000) - Number(issued);
  return age >= -5 && age <= 60 &&
    timingSafeEqual(Buffer.from(value), Buffer.from(ticket(config, sid, issued, value.includes('.save.'), generation, value.includes('.owner.'))));
}

// Signature verification needs the unmodified bytes before JSON decoding.
export async function rawBody(req, limit = 65536) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
