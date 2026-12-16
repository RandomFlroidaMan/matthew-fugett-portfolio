import twilio from 'twilio';
import { configuration, rawBody, ticket } from '../lib/voice.js';

export default async function voice(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const config = configuration();
  if (req.method === 'GET') {
    res.writeHead(config ? 200 : 503, { 'Content-Type': 'text/plain' });
    return res.end(config ? 'Voice settings present' : 'Voice setup incomplete');
  }
  if (req.method !== 'POST') return res.writeHead(405).end();
  if (!config) return res.writeHead(503).end();
  if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
    return res.writeHead(415).end();
  }
  const body = await rawBody(req);
  if (body === null) return res.writeHead(413).end();
  const params = new URLSearchParams(body);
  const fields = Object.fromEntries(params);
  const host = req.headers.host;
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host) || params.size !== Object.keys(fields).length ||
      !twilio.validateRequest(config.token, req.headers['x-twilio-signature'],
        'https://' + host + '/api/voice', fields)) {
    return res.writeHead(403).end();
  }

  const response = new twilio.twiml.VoiceResponse();
  if (fields.Direction !== 'inbound' || !/^CA[a-fA-F0-9]{32}$/.test(fields.CallSid) ||
      !config.callers.includes(fields.From)) {
    response.reject({ reason: 'rejected' });
  } else {
    // OpenAI's automatic turn detection starts with the caller's first turn.
    response.say('Connecting to Aegis, your AI assistant. After the ringing stops, say hello.');
    const sip = 'sip:' + config.project + '@sip.api.openai.com;transport=tls' +
      '?X-Aegis=' + ticket(config, fields.CallSid);
    response.dial({ timeLimit: 300, timeout: 20 }).sip(sip);
    response.hangup();
  }
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(response.toString());
}
