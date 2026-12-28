import { privateSettings, storage } from '../lib/private.js';
import { unlock } from '../lib/projects.js';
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
  const unlocking = req.url === '/api/voice?project=1';
  if (!unlocking && req.url !== '/api/voice') return res.writeHead(403).end();
  if (!host || !/^[a-zA-Z0-9.-]+$/.test(host) || params.size !== Object.keys(fields).length ||
      !twilio.validateRequest(config.token, req.headers['x-twilio-signature'],
        'https://' + host + req.url, fields)) {
    return res.writeHead(403).end();
  }

  const response = new twilio.twiml.VoiceResponse();
  if (fields.Direction !== 'inbound' || !/^CA[a-fA-F0-9]{32}$/.test(fields.CallSid) ||
      !config.callers.includes(fields.From)) {
    response.reject({ reason: 'rejected' });
  } else {
    let save = false, generation, owner = false;
    const settings = privateSettings();
    if (settings && fields.From === settings.owner && fields.To === settings.from &&
        fields.AccountSid === settings.sid) {
      try {
        const store = await storage(settings);
        const { data } = await store.get('consent');
        save = data?.enabled === true;
        if (save && data.library?.enabled) {
          if (!unlocking) {
            const gather = response.gather({ input: 'dtmf', numDigits: 6, timeout: 7,
              action: settings.origin + '/api/voice?project=1', method: 'POST', actionOnEmptyResult: true });
            gather.say('Enter your six digit project PIN, or press pound for a call without history.');
            res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
            return res.end(response.toString());
          }
          save = false;
          if (await unlock(store, settings, data.library, fields.Digits)) {
            generation = data.library.generation;
            save = true;
          } else response.say('Continuing without project memory or transcription.');
        } else if (unlocking) save = false;
        // A skipped or unsuccessful project PIN never grants owner tool access.
        owner = !unlocking || !!generation;
      } catch {
        save = false;
        console.warn('History unavailable. Continuing without saving.');
      }
    }
    const sip = 'sip:' + config.project + '@sip.api.openai.com;transport=tls' +
      '?X-Aegis=' + ticket(config, fields.CallSid, undefined, save, generation, owner);
    response.dial({ answerOnBridge: true, timeLimit: save || owner ? 275 : 300, timeout: 20 }).sip(sip);
    response.hangup();
  }
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(response.toString());
}
