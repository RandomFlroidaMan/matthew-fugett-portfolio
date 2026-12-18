import twilio from 'twilio';
import { waitUntil } from '@vercel/functions';
import { privateSettings, storage } from '../lib/private.js';
import { replyToText } from '../lib/texting.js';
import { rawBody } from '../lib/voice.js';

export default async function sms(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const config = privateSettings();
  if (!config || req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) {
    return res.writeHead(403).end();
  }
  const raw = await rawBody(req);
  if (raw === null) return res.writeHead(413).end();
  const params = new URLSearchParams(raw);
  const fields = Object.fromEntries(params);
  if (params.size !== Object.keys(fields).length || fields.AccountSid !== config.sid ||
      fields.To !== config.from || !/^(?:SM|MM)[a-f0-9]{32}$/i.test(fields.MessageSid) ||
      !twilio.validateRequest(config.token, req.headers['x-twilio-signature'], config.origin + '/api/sms', fields)) {
    return res.writeHead(403).end();
  }
  const xml = new twilio.twiml.MessagingResponse();
  if (fields.From === config.owner && (fields.NumMedia === '0' || (/^[1-9]\d?$/.test(fields.NumMedia) && fields.MediaUrl0)) && !fields.ConversationSid &&
      !fields.GroupSid && !fields.NumParticipants && !fields.OriginalRepliedMessageSid) {
    try {
      const reply = await replyToText(fields, config, await storage(config), undefined, waitUntil);
      if (reply) xml.message(reply);
    } catch {
      return res.writeHead(503).end();
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(xml.toString());
}
