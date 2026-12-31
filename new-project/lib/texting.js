import { directAppointment, appointmentRequest } from './appointments.js';
import { checkinReply } from './checkins.js';
import { directWake } from './alarm-text.js';
import { saveSharedText } from './profile.js';
import { controlResearch } from './mail-research.js';
import { trace, failureKind } from './mail-diagnostics.js';
import { directAlert, alertRequest } from './mail-alerts.js';
import { directReminder, reminderRequest } from './reminders.js';
import { inOrder } from './text-memory.js';
import { createHmac } from 'node:crypto';
import { projectReply } from './projects.js';
import { fetchPhoto } from './photo.js';
import { conversation } from './sms-agent.js';
import { modelUsage, ModelError, textModel, assistant, answerProject, interpretOffice, summarizeOfficeMail } from './assistant.js';
import { officeIntent, officeReply, recentMailAccount } from './office.js';
import { change } from './private.js';

const confirmation = 'You are subscribed to AEGIS messages. Message frequency varies. Message and data rates may apply. Reply HELP for help or STOP to unsubscribe.';

// Check the actual sender pool. Campaign approval alone cannot establish
// whether this particular phone number is linked or receives inbound texts.
export async function inspectLine(client, config) {
  const [line] = await client.incomingPhoneNumbers.list({ phoneNumber: config.from, limit: 1 });
  if (!line || line.phoneNumber !== config.from || !(line.capabilities?.sms ?? line.capabilities?.SMS)) {
    return { message: 'Check that TWILIO_NUMBER is an SMS-capable number on this Twilio account.' };
  }
  const services = await client.messaging.v1.services.list();
  for (const service of services) {
    const context = client.messaging.v1.services(service.sid);
    try {
      const linked = await context.phoneNumbers(line.sid).fetch();
      if (linked.phoneNumber !== config.from) continue;
    } catch (error) {
      if (error.status === 404) continue;
      throw error;
    }
    const campaigns = await context.usAppToPerson.list();
    const approved = campaigns.some(c => !c.mock &&
      ['VERIFIED', 'APPROVED', 'REGISTERED'].includes(c.campaignStatus?.toUpperCase()));
    if (!approved) return { message: 'Number linked. Twilio has not returned a verified live campaign on its Messaging Service yet.' };

    const webhook = config.origin + '/api/sms';
    const perNumber = service.useInboundWebhookOnNumber === true;
    const url = perNumber ? line.smsUrl : service.inboundRequestUrl;
    const method = perNumber ? line.smsMethod : service.inboundMethod;
    if (perNumber && line.smsApplicationSid) {
      return { message: 'Campaign verified. A TwiML application already controls this number’s messaging. No routing changes made.' };
    }
    if (url === webhook && method === 'POST') {
      return { message: 'Campaign verified. Your number is linked and routes texts to AEGIS.', service: service.sid, ready: true };
    }
    if (perNumber && (!url || /^https?:\/\/demo\.twilio\.com\/welcome\/sms\/?$/.test(url))) {
      return { message: 'Campaign verified. Your number is linked. Connect incoming SMS to AEGIS to continue.',
        connect: true, line: line.sid };
    }
    const where = perNumber ? 'phone number' : 'Messaging Service';
    return { message: 'Campaign verified. Review the ' + where + ' incoming SMS settings in Twilio. AEGIS needs POST to ' + webhook + '. No routing changes made.' };
  }
  return { message: 'Your number is not in a Messaging Service sender pool. Add it to the service in the approval email.' };
}

export async function texting(body, config, store) {
  if (body.action === 'sms-off') {
    await change(store, 'texts', old => old && { ...old, enabled: false, stopped: Date.now() });
    return { message: 'AEGIS replies are off.' };
  }
  const line = await inspectLine(store.client, config);
  if (body.action === 'sms-connect' && line.connect && body.confirm === config.from.slice(-4)) {
    await store.client.incomingPhoneNumbers(line.line).update({
      smsUrl: config.origin + '/api/sms', smsMethod: 'POST'
    });
    return { message: 'Incoming SMS settings saved. Check texting again to verify.' };
  }
  if (!line.ready) return { message: line.message, connect: !!line.connect, suffix: config.from.slice(-4) };
  const { data: consent, revision } = await store.get('texts');
  const enabled = consent?.enabled && consent.service === line.service;
  if (body.action === 'sms-enable' && body.verbalYes === true &&
      body.confirm === config.owner.slice(-4) && !enabled) {
    // Commit consent before sending. A concurrent or repeated request cannot
    // send another confirmation for the same enrollment.
    const record = { enabled: true, owner: config.owner, service: line.service,
      method: 'verbal', at: Date.now() };
    await store.put('texts', record, revision);
    try {
      await store.client.messages.create({ messagingServiceSid: line.service,
        from: config.from, to: config.owner, body: confirmation });
    } catch {
      await change(store, 'texts', current => current?.at === record.at && { ...current, enabled: false });
      return { message: 'Twilio did not confirm the subscription text. Replies are off. Check Twilio message logs.' };
    }
    return { enabled: true, message: 'Twilio accepted the confirmation request. When it arrives, text PING back.' };
  }
  return { enabled: !!enabled, ready: true, message: line.message +
    (enabled ? ' Replies are enabled. Text PING to test.' : ' Replies are off.') };
}

export async function replyToText(fields, config, store, generate, defer) {
  const received = Date.now();
  const media = Number(fields.NumMedia || 0);
  const keyword = fields.Body?.trim().toUpperCase() || '';
  if (fields.OptOutType === 'STOP' || /^(STOP|STOPALL|CANCEL|END|QUIT|REVOKE|OPTOUT|UNSUBSCRIBE)$/.test(keyword)) {
    await change(store, 'texts', old => old?.enabled && { ...old, enabled: false, stopped: Date.now() });
    return;
  }
  // Twilio handles its reserved commands and Advanced Opt-Out responses.
  if (fields.OptOutType || (!keyword && !media) || /^(START|UNSTOP)$/.test(keyword)) return;
  const { data } = await store.get('texts');
  if (!data?.enabled || fields.From !== config.owner || data.owner !== fields.From ||
      (fields.MessagingServiceSid && data.service !== fields.MessagingServiceSid)) return;
  const digest = createHmac('sha256', config.signing).update(fields.MessageSid).digest('hex');
  try {
    await store.service.documents.create({ uniqueName: store.name('sms_' + digest), data: { seen: true }, ttl: 86400 });
  } catch (error) {
    if (error.status === 409) return;
    throw error;
  }
  if (keyword === 'HELP' || keyword === 'INFO') {
    return 'Ask a question, search mail, set a wake-up or request a reminder call. For example, “Find emails about my flight” or “Wake me at 6 AM.”';
  }
  if (keyword === '#MODEL') return 'Configured text model: ' + textModel() +
    '. Ask which model answered to check the live API.';
  if (keyword === 'PING') return 'Two-way texting works.';
  const enrolled = async () => {
    const current = (await store.get('texts')).data;
    return current?.enabled && current.at === data.at && current.service === data.service &&
      current.owner === config.owner;
  };
  if (!media) {
    const receipt=await checkinReply(fields.Body.trim(),store,config,data,received);
    if (receipt) return await enrolled() ? receipt : undefined;
  }
  const processText = () => modelUsage.run({}, async () => {
    let answer, dialog, route;
    const text = (fields.Body || '').trim().slice(0, 1600);
    const watch = !media && directAlert(text);
    const direct = !media && directReminder(text);
    const appointment = !media && directAppointment(text,received);
    const forget = /^#?forget$/i.test(text);
    try {
      // Explicit controls retain their exact semantics. Everything conversational
      // reaches the same context-aware planner before any legacy intent matcher.
      if (!media && /shared memory|across .*projects/i.test(text)) {
        const saved = await saveSharedText(text,store,enrolled);
        if (saved) return await enrolled() ? saved : undefined;
      }
      if (forget) await controlResearch(store,'forget');
      if (forget || media || /^#/.test(text)) {
        await change(store, 'agent_dialog', () => ({}), 900);
      } else if (!generate && !/^CONFIRM(?:\s+[0-9a-f]{6})?$/i.test(text)) {
        try {
          dialog = await conversation(text, { config, store, enrollment:data.at, enrolled });
          route = await dialog.run(watch);
        } catch (error) {
          await trace(store,'planner',failureKind(error));
          // Keep deterministic operations available during a model outage.
          if (appointment) route = {action:'reminder'};
          else if (directWake(text)) route = {action:'alarm'};
          else if (!watch && !direct && !officeIntent(text) && !/\b(?:wake|alarm|call me|stop mornings|remember)\b/i.test(text)) throw error;
        }
      }
      if (!await enrolled()) return;
      if (!media && !route && directWake(text)) route = {action:'alarm'};
      const action = route?.action;
      const request = route?.resumed || text;
      const legacy = !route || action === 'other';
      const office = !media && (action === 'office' || action === 'status' || (legacy && officeIntent(text)));
      const recentAccount = !direct && legacy && !media && !office ? await recentMailAccount(text, store, data.at) : undefined;
      if (appointment || route?.appointment) {
        answer = await appointmentRequest(appointment || route.appointment,config,store,{enrolled,received});
      } else if (watch || route?.watch) {
        answer = await alertRequest(watch || route.watch,config,store,received);
      } else if (direct || route?.reminder) {
        answer = await reminderRequest(direct || route.reminder,config,store,{ enrolled, received });
        if (!answer) return;
      } else if (route && 'reply' in route) answer = route.reply;
      else if (media > 1) answer = 'Send one photo at a time.';
      else if (office || recentAccount) {
        answer = await officeReply(action === 'status' ? 'Can you access my Gmail?' : request,
          config, store, data.at, enrolled, digest, interpretOffice, summarizeOfficeMail, Date.now(), recentAccount);
        if (answer === undefined) return;
      } else if (action !== 'alarm' && (media || !/^CONFIRM(?:\s+[0-9a-f]{6})?$/i.test(text))) {
        answer = await projectReply(text, config, store, data.at, enrolled,
          (prompt, context, image) => answerProject(prompt, { ...context, recentConversation:route?.turns }, image),
          media ? () => fetchPhoto(config, fields) : null);
      }
      if (answer === undefined && !media && await enrolled()) {
        answer = await assistant(request, config, store, data.at, enrolled, generate);
      }
    } catch (error) {
      answer = error instanceof ModelError ? error.message : media ? 'I could not analyze this image. Try a single JPEG or PNG under 5 MB.' :
        'I could not complete that request. If you asked me to change something, check its current status before retrying.';
    }
    if (answer && await enrolled()) {
      const plain = answer.trim().replace(/^AEGIS:\s*/i, '').replace(/\s*Reply STOP to unsubscribe[.!?]?$/i, '').trim();
      let reply = plain || 'I couldn’t get a usable answer. Try that again.';
      if (dialog) {
        try { await dialog.remember(reply); }
        catch { reply += ' I couldn’t save this exchange for follow-ups.'; }
      }
      const { fallback, actual } = modelUsage.getStore();
      if (fallback && actual && fallback !== dialog?.previousFallback) reply += '\nUsing ' + actual + ' because ' + textModel() + ' is unavailable.';
      return reply;
    }
  });
  if (!defer) return processText();
  // Return empty TwiML promptly. The model may take longer than Twilio's webhook timeout.
  async function send(body) {
    if (!body || !await enrolled()) return;
    let accepted = false;
    try {
      const message = await store.client.messages.create({
        messagingServiceSid: data.service, from: config.from, to: config.owner, body
      });
      accepted = !!message.sid && !['failed','undelivered','canceled'].includes(message.status);
    } finally { await trace(store,'sms',accepted ? 'accepted' : 'unconfirmed',{background:false}); }
  }
  defer(inOrder(store, digest, async () => {
    if (await enrolled()) await send(await processText());
  }).then(done => done || send('Your text timed out waiting for an earlier reply. Please resend.'))
    .catch(() => console.warn('SMS response unavailable.')));
}
