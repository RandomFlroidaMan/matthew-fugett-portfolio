import twilio from 'twilio';
import OpenAI from 'openai';
import { privateSettings, storage } from '../lib/private.js';
import { replyToText } from '../lib/texting.js';
import { rawBody } from '../lib/voice.js';

async function generate(text) {
  const client = new OpenAI({ project: process.env.OPENAI_PROJECT_ID?.trim(),
    timeout: 5500, maxRetries: 0, logLevel: 'off' });
  const response = await client.responses.create({
    model: 'gpt-4.1-mini', store: false, max_output_tokens: 120, input: text,
    instructions: 'You are AEGIS, an AI assistant. Answer the current text in under 300 characters, plain text. You cannot read history, schedule or modify alarms, access accounts, set reminders, send messages or take actions. Never claim to have done so. For alarms refer to Calls & Chats. No links, phone numbers or requests for credentials.'
  });
  return response.output_text;
}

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
      fields.To !== config.from || !/^SM[a-f0-9]{32}$/i.test(fields.MessageSid) ||
      !twilio.validateRequest(config.token, req.headers['x-twilio-signature'], config.origin + '/api/sms', fields)) {
    return res.writeHead(403).end();
  }
  const xml = new twilio.twiml.MessagingResponse();
  if (fields.From === config.owner && fields.NumMedia === '0' && !fields.ConversationSid &&
      !fields.GroupSid && !fields.NumParticipants && !fields.OriginalRepliedMessageSid) {
    try {
      const reply = await replyToText(fields, config, await storage(config), generate);
      if (reply) xml.message(reply);
    } catch {
      return res.writeHead(503).end();
    }
  }
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(xml.toString());
}
