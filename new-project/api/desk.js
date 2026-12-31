import { appointmentRequest, calendarFile, verifyAppointment } from '../lib/appointments.js';
import { checkinPanel } from '../lib/checkins.js';
import { watchPanel } from '../lib/watchdog.js';
import { profilePanel } from '../lib/profile.js';
import { diagnostics } from '../lib/mail-diagnostics.js';
import { controlResearch, researchStatus } from '../lib/mail-research.js';
import { alertPanel } from '../lib/mail-alerts.js';
import { reminderPanel } from '../lib/reminders.js';
import { QueueClient } from '@vercel/queue';
import { change, matches, checkSettings, storage } from '../lib/private.js';
import { continueChat } from '../lib/assistant.js';
import { commute } from '../lib/commute.js';
import { projects } from '../lib/projects.js';
import { findContacts, officeSettings } from '../lib/office.js';
import { contactUploadLimit, iphoneContacts } from '../lib/iphone-contacts.js';
import { followUp, callIndex, prepareHistory, readCall } from '../lib/history.js';
import { texting } from '../lib/texting.js';
import { arm, callNow, mornings, SchedulingError } from '../lib/wake.js';
import { rawBody } from '../lib/voice.js';

function summary(alarm) {
  if (!alarm) return null;
  const { starts, status, attempt, start } = alarm;
  return { starts, status, attempt, start, trafficStarts:alarm.trafficStarts, advanced:alarm.advanced, failureCode: alarm.failureCode ?? null, voice: alarm.voice };
}

export async function manage(body, config, store, queue, now = Date.now()) {
  switch (body.action) {
    case 'mail-research-cancel':
      await controlResearch(store,'cancel');
      return { search:await researchStatus(store) };
    case 'mail-diagnostics':
    case 'mail-probe': {
      const report = await diagnostics(config,store,body.action === 'mail-probe');
      return { ...report, search:await researchStatus(store) };
    }
    case 'status': {
      const [morning, test, consent] = await Promise.all(
        ['morning', 'test', 'consent'].map(key => store.get(key)));
      return {
        suffix: config.owner.slice(-4), morning: summary(morning.data), test: summary(test.data),
        saving: !!consent.data?.enabled
      };
    }
    case 'preview':
      return { starts: mornings(body.time, body.series === true, now) };
    case 'now':
      if (body.confirm !== config.owner.slice(-4)) throw new RangeError('Check the destination again.');
      return summary(await callNow(config, store, now));
    case 'test':
    case 'morning': {
      const test = body.action === 'test';
      const starts = test ? [now + 60000] : mornings(body.time, body.series === true, now);
      if (body.confirm !== config.owner.slice(-4) ||
          (!test && JSON.stringify(starts) !== JSON.stringify(body.starts))) {
        throw new RangeError('Review the dates and destination again.');
      }
      return summary(await arm(queue, config, store, body.action, starts, now));
    }
    case 'stop':
      if (!['test', 'morning'].includes(body.kind)) break;
      await change(store, body.kind, current => current && { ...current, status: 'off' });
      return {};
    case 'consent':
      if (typeof body.enabled !== 'boolean') break;
      if (body.enabled) await prepareHistory(store);
      await change(store, 'consent', old => ({ ...old, enabled: body.enabled, at: now }));
      return {};
    case 'sms-check':
    case 'sms-connect':
    case 'sms-enable':
    case 'sms-off':
      return texting(body, config, store);
    case 'continue':
      return followUp(store, config, body, continueChat);
    case 'gmail-alert-list':
    case 'gmail-alert-add':
    case 'gmail-alert-cancel':
      return alertPanel(body,config,store,queue,now);
    case 'appointment-verify':
      return verifyAppointment(body.id,config,store,now);
    case 'appointment-file':
      return {file:calendarFile(body,now,(await store.get('office_settings')).data?.minutes || 30)};
    case 'appointment-add':
      if (body.confirm!==config.owner.slice(-4) || typeof body.calendar!=='boolean') throw new RangeError('Review the appointment first.');
      return {message:await appointmentRequest(body,config,store,{queue,clock:()=>now,received:now})};
    case 'checkin-list':
    case 'checkin-add':
    case 'checkin-ack':
    case 'checkin-remove':
      return checkinPanel(body,config,store,queue,now);
    case 'reminder-list':
    case 'reminder-cancel':
      return reminderPanel(body, store, now);
    case 'commute-read':
    case 'commute-preview':
    case 'commute-save':
    case 'commute-clear':
      return commute(body, store, now);
    case 'watch-read':
    case 'watch-start':
    case 'watch-check':
    case 'watch-stop':
    case 'watch-token':
      return watchPanel(body,config,store,queue,now);
    case 'profile-read':
    case 'profile-save':
      return profilePanel(body,store);
    case 'memory-read':
    case 'memory-save':
    case 'memory-settings':
      return projects(body, config, store);
    case 'office-read':
    case 'office-settings':
      return officeSettings(body, store);
    case 'contacts-search':
      return findContacts(config, store, body.query, body.source);
    case 'iphone-contacts-status':
    case 'iphone-contacts-import':
    case 'iphone-contacts-remove':
      return iphoneContacts(body, store);
    case 'list': {
      const items = await callIndex(store, config);
      return { calls: items.map(item => item.id), tags: Object.fromEntries(items.map(item => [item.id, item.tag])) };
    }
    case 'open':
    case 'delete':
      return { turns: await readCall(store, config, body.id, body.action === 'delete') };
  }
  throw new RangeError('Invalid request.');
}

export default async function desk(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json');
  const send = (code, body) => res.writeHead(code).end(JSON.stringify(body));
  if (req.method !== 'POST') return send(405, {});
  const { config, error } = checkSettings();
  if (!config) return send(503, { error });
  if (!matches(req.headers.authorization, 'Bearer ' + config.key)) {
    return send(401, { error: 'Check your AEGIS access key.' });
  }
  const raw = await rawBody(req, contactUploadLimit + 65536);
  if (!raw) return send(400, { error: 'The request was empty or the contact export was too large.' });
  let stage = 'Reading the request';
  try {
    const body = JSON.parse(raw);
    if (raw.length > 16000 && body.action !== 'iphone-contacts-import') return send(400, { error: 'Request too large.' });
    let store, queue;
    if (body.action !== 'preview') {
      stage = 'Opening Twilio Sync';
      store = await storage(config, body.action === 'status');
    }
    if (body.action === 'test' || body.action === 'morning') {
      stage = 'Connecting to Vercel Queues';
      queue = new QueueClient();
      stage = 'Saving the schedule in Twilio Sync';
    } else {
      stage = body.action === 'status' ? 'Reading Twilio Sync settings' : 'Updating the dashboard';
    }
    if (body.action === 'continue') stage = 'Continuing the chat';
    if (body.action === 'now') stage = 'Updating the test in Twilio Sync';
    if (body.action?.startsWith('sms-')) stage = 'Twilio messaging setup';
    const data = await manage(body, config, store, queue);
    return send(200, data);
  } catch (error) {
    if (error instanceof SchedulingError) return send(502, { error: error.message });
    if (error instanceof RangeError) return send(400, { error: error.message });
    if (Number(error.code) === 20003 || (error.status === 401 && stage !== 'Continuing the chat')) {
      return send(502, { error: 'Twilio rejected the credentials. Check that TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN belong to the same live account.' });
    }
    const code = Number(error.code) || Number(error.status);
    const reason = Number.isSafeInteger(code) ? ' (code ' + code + ')' :
      ['TimeoutError', 'AbortError'].includes(error.name) ? ' (timeout)' :
      ['SyntaxError', 'TypeError'].includes(error.name) ? ' (unexpected response)' : '';
    return send(502, { error: stage + ' failed' + reason + '. Refresh to check the current status.' });
  }
}
