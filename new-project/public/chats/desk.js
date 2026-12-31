import { setupCheckins } from './checkins.js';
import { setupHome } from './home.js';
import { setupCommute } from './commute.js';
import { setupProjects } from './projects.js';
import { setupMail } from './mail.js';
import { setupOffice } from './office.js';
const $ = id => document.getElementById(id);
const date = ms => new Date(ms).toLocaleString('en-US', {
  timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit'
});
let key, state, starts, active, transcript, turnCount;

async function api(action, options = {}) {
  const response = await fetch('/api/desk', {
    method: 'POST', cache: 'no-store',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...options })
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Please refresh and try again.');
  return result;
}
let busy = false;
function task(fn) {
  return async event => {
    event?.preventDefault();
    if (busy) return;
    busy = true;
    $('notice').textContent = '';
    const controls = document.querySelectorAll('button:not(#lock), input, select, textarea');
    controls.forEach(el => el.disabled = true);
    try {
      await fn();
    } catch (error) {
      $('notice').textContent = error.message;
    } finally {
      controls.forEach(el => el.disabled = false);
      busy = false;
    }
  };
}

function schedule() {
  return { time: $('time').value, series: $('series').value === 'series' };
}
async function preview() {
  starts = null;
  $('preview').textContent = '';
  starts = (await api('preview', schedule())).starts;
  $('preview').textContent = 'Proposed • ' + date(starts[0]) +
    (starts.length > 1 ? ' through ' + date(starts.at(-1)) : '');
}
function describe(alarm, name) {
  if (!alarm || alarm.status === 'off') return name + ' off';
  const last = {
    scheduled: 'Scheduled', requested: 'Call requested', dialing: 'Requesting call',
    awake: 'Awake confirmed', missed: 'Delivery late, skipped', failed: alarm.failureCode
      ? 'Twilio rejected the call (code ' + alarm.failureCode + ')'
      : 'Could not confirm the call. Check Twilio call logs before retrying.'
  }[alarm.status];
  if (name === 'Test') {
    if (alarm.status === 'scheduled' && alarm.start <= Date.now()) {
      return Date.now() <= alarm.start + 60000
        ? 'Test · Due now. Refresh in a few seconds to check delivery.'
        : 'Test · Past due. No call request confirmed. Check Vercel Queues.';
    }
    return 'Test · ' + last + (alarm.voice ? ' · ' + alarm.voice : '') + ' · ' + date(alarm.start) +
      (alarm.status === 'requested' ? '. Say “I’m up” or press 1, then refresh.' : '');
  }
  const now = Date.now();
  const next = alarm.starts.flatMap(ms => Array.from({ length: 6 }, (_, i) =>
    (ms === alarm.start && (alarm.status === 'awake' || i < alarm.attempt)) || ms < alarm.start
      ? 0 : ms + i * 300000)).find(ms => ms > now);
  const later = alarm.starts.filter(ms => ms > next);
  const upcoming = later.length ? ' · Then ' + later.map(date).join(' · ') : '';
  return name + ' · ' + last + (alarm.attempt ? ' · ' + date(alarm.start) + ' · attempt ' + alarm.attempt : '') +
    (next ? ' · Next ' + date(next) + upcoming
      : ' · No more scheduled calls') +
    (alarm.trafficStarts?.some(ms => ms > now) ? ' · Traffic may move workday calls up to an hour earlier.' : '') +
    (alarm.advanced?.[alarm.start] ? ' · Moved up ' + alarm.advanced[alarm.start] + ' min for traffic.' : '');
}
async function refresh() {
  state = await api('status');
  $('phone').textContent = 'Your phone ending in ' + state.suffix + ' · Tampa time';
  $('state').textContent = describe(state.morning, 'Alarm');
  $('testState').textContent = describe(state.test, 'Test');
  $('stop').hidden = !state.morning || state.morning.status === 'off';
  $('stopTest').hidden = state.test?.status !== 'scheduled';
  $('saving').textContent = state.saving ? 'Saving incoming calls from your number' : 'Incoming chat saving is off';
  $('toggle').textContent = state.saving ? 'Stop saving calls' : 'Save my incoming calls';
}

async function place(action) {
  if (action === 'morning' && !starts) return preview();
  const plan = action === 'now' ? 'Place one wake-up test call now?' :
    action === 'test' ? 'Place one test call in a minute?' :
    'Replace the morning schedule with up to six calls per day on these dates?\n' + starts.map(date).join('\n');
  if (!confirm(plan + '\n\nI agree to automated calls to my phone ending in ' +
      state.suffix + '. Twilio and OpenAI charges apply.')) return;
  const options = action === 'morning' ? { ...schedule(), starts } : {};
  if (action === 'now') $('testState').textContent = 'Requesting one call from Twilio…';
  try {
    await api(action, { ...options, confirm: state.suffix });
  } catch (error) {
    if (action === 'now') $('testState').textContent = 'Refresh to check test status before retrying.';
    throw error;
  }
  await refresh();
  $('state').scrollIntoView({ block: 'center' });
}

function showChat(id, turns) {
  active = id;
  turnCount = turns.length;
  $('thread').hidden = false;
  $('follow').hidden = !turnCount;
  $('date').textContent = date(Number(id.slice(0, 13)));
  $('copied').textContent = '';
  transcript = turns.map(turn => turn.role + ' — ' + turn.text).join('\n\n');
  $('turns').replaceChildren();
  for (const { role, text } of turns) {
    const p = document.createElement('p');
    const name = document.createElement('strong');
    name.textContent = role;
    p.append(name, text);
    if (role === 'You') p.className = 'mine';
    $('turns').append(p);
  }
  if (!transcript) $('turns').textContent = 'No completed turns yet.';
}

$('follow').onsubmit = task(async () => {
  const message = $('question').value.trim();
  if (!message) return;
  const { turns } = await api('continue', { id: active, message, count: turnCount });
  showChat(active, turns);
  $('question').value = '';
  $('turns').lastElementChild.scrollIntoView({ block: 'center' });
});

async function history() {
  const { calls, tags = {} } = await api('list');
  $('calls').replaceChildren();
  if (!calls.length) $('calls').textContent = 'No calls saved yet.';
  for (const id of calls) {
    const button = document.createElement('button');
    button.textContent = date(Number(id.slice(0, 13))) + (tags[id] ? ' · #' + tags[id] : '') + ' · Open chat';
    button.onclick = task(async () => {
      const { turns } = await api('open', { id });
      showChat(id, turns);
      $('question').value = '';
      $('thread').scrollIntoView();
    });
    $('calls').append(button);
  }
}
setupHome(api, task);
const showCheckins=setupCheckins(api,task);
setupProjects(api, task, history, () => transcript);
const showCommute = setupCommute(api, task);
const mail = setupMail(() => key, task);
setupOffice(() => key, api, task);
$('login').onsubmit = task(async () => {
  key = $('secret').value.trim();
  await refresh();
  $('login').hidden = true;
  $('secret').value = '';
  $('desk').hidden = $('lock').hidden = false;
  if (prefill) $('gmailAlerts').scrollIntoView();
  if (location.hash === '#research') {
    $('research').scrollIntoView();
    $('diagnostics').open = true;
    await showResearch('mail-diagnostics');
  }
  await Promise.all([loadAlerts(), mail(), preview(), history(), location.hash === '#commute' && showCommute()]);
  if(location.hash.startsWith('#appointment')) {
    const params=new URLSearchParams(location.hash.split('?')[1]);
    $('apptStart').value=params.get('event') || '';
    $('apptCall').value=params.get('call') || '';
    $('apptCity').value=params.get('city')==='Pensacola'?'Pensacola':'Tampa';
    window.history.replaceState(null,'',location.pathname+'#appointment');
    $('appointment').scrollIntoView();
  }
  if (location.hash==='#checkins') {
    $('checkins').scrollIntoView();
    await showCheckins();
  }
  if (['#watchdog','#shared','#mediaHub'].includes(location.hash)) {
    const target=$(location.hash.slice(1));
    target.scrollIntoView();
    if (target.tagName==='DETAILS') setTimeout(()=>{target.open=true;},0);
  }
});
$('lock').onclick = () => location.reload();
$('time').onchange = $('series').onchange = task(preview);
$('now').onclick = task(() => place('now'));
$('test').onclick = task(() => place('test'));
$('arm').onclick = task(() => place('morning'));
$('refresh').onclick = task(refresh);
for (const [id, kind] of [['stop', 'morning'], ['stopTest', 'test']]) {
  $(id).onclick = task(async () => {
    await api('stop', { kind });
    await refresh();
  });
}
$('toggle').onclick = task(async () => {
  if (!state.saving && !confirm('I consent to transcription of future calls from my number. I will get everyone’s permission before calling. Transcription charges apply.')) return;
  await api('consent', { enabled: !state.saving });
  await refresh();
});
$('reload').onclick = task(history);
$('copy').onclick = task(async () => {
  if (!transcript) return;
  await navigator.clipboard.writeText(transcript);
  $('copied').textContent = 'Copied. Paste into your ChatGPT conversation.';
});
$('delete').onclick = task(async () => {
  if (!confirm('Permanently delete this transcript?')) return;
  await api('delete', { id: active });
  transcript = '';
  $('thread').hidden = true;
  $('turns').replaceChildren();
  await history();
});

let lineSuffix;
async function sms(action, options) {
  const result = await api(action, options);
  lineSuffix = result.suffix;
  $('smsState').textContent = result.message;
  $('connectSms').hidden = !result.connect;
  $('enrollSms').hidden = !result.ready || result.enabled;
  $('stopSms').hidden = !result.enabled;
}
$('checkSms').onclick = task(() => sms('sms-check'));
$('connectSms').onclick = task(async () => {
  if (confirm('Connect incoming SMS on your Twilio line ending in ' + lineSuffix +
    ' to AEGIS? Voice settings stay unchanged.')) await sms('sms-connect', { confirm: lineSuffix });
});
$('enableSms').onclick = task(async () => {
  if (confirm('Record my verbal consent and send a confirmation text to my cell ending in ' +
    state.suffix + '? Twilio and carrier charges may apply.')) {
    await sms('sms-enable', { confirm: state.suffix, verbalYes: true });
  }
});
$('stopSms').onclick = task(() => sms('sms-off'));

function showReminders({items}) {
  const panel = $('pendingReminders');
  panel.replaceChildren();
  $('listReminders').textContent = 'Refresh';
  if (!items.length) panel.textContent = 'No pending reminder calls.';
  for (const item of items) {
    const row = document.createElement('div');
    row.className = 'row';
    const note = document.createElement('p');
    note.textContent = item.time + ' · ' + item.note;
    const cancel = document.createElement('button');
    cancel.textContent = 'Cancel reminder';
    cancel.onclick = task(async () => {
      showReminders(await api('reminder-cancel',{id:item.id}));
    });
    row.append(note);
    if (item.appointmentStart) {
      const check=document.createElement('button');
      check.textContent='Check Google Calendar';
      const result=document.createElement('p');
      result.setAttribute('role','status');
      check.onclick=task(async()=>{
        result.textContent='Checking Google Calendar…';
        try { result.textContent=(await api('appointment-verify',{id:item.id})).message; }
        catch { result.textContent='Couldn’t verify this appointment. Refresh your calls and try again.'; }
      });
      row.append(check,result);
    }
    row.append(cancel);
    panel.append(row);
  }
}
$('listReminders').onclick = task(async () => showReminders(await api('reminder-list')));

// Fragments stay in the browser. A link only fills the form, never starts polling.
const prefill = location.hash.startsWith('#gmail-watch?');
if (prefill) {
  const params = new URLSearchParams(location.hash.split('?')[1]);
  window.history.replaceState(null,'',location.pathname);
  $('alertSender').value = params.get('sender') || '';
  $('alertCase').value = params.get('caseId') || '';
  $('alertTopic').value = params.get('topic') || '';
}

function showAlerts({items,message}) {
  $('alertItems').replaceChildren();
  $('alertResult').textContent = message || '';
  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'status';
    const title = document.createElement('strong');
    title.textContent = item.label;
    const detail = document.createElement('small');
    const status = {
      watching:item.retry ? 'Gmail check failed. Retrying' : 'Watching until ' + date(item.expires),
      delayed:'Checks are overdue. Cancel and restart if this persists.',
      stopped:'Stopped. Check Gmail and text permissions.',
      expired:'Expired', sending:'Match found. Text requested, delivery unknown.',
      accepted:'Match found. Twilio accepted the text.',
      unconfirmed:'Match found. Text unconfirmed. Check Gmail.'
    };
    detail.textContent = status[item.status] + (item.checked ? ' · Last checked ' + date(item.checked) : '') + ' · Tampa time';
    card.append(title,detail);
    if (['watching','delayed'].includes(item.status)) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = 'Cancel alert';
      cancel.onclick = task(async () => showAlerts(await api('gmail-alert-cancel',{id:item.id})));
      card.append(cancel);
    }
    $('alertItems').append(card);
  }
}
async function loadAlerts() {
  try { showAlerts(await api('gmail-alert-list')); }
  catch { $('alertResult').textContent = 'Couldn’t load Gmail alerts. Refresh alerts to check.'; }
}
$('listAlerts').onclick = task(loadAlerts);
$('gmailAlerts').onsubmit = task(async () => {
  const sender = $('alertSender').value, caseId = $('alertCase').value, topic = $('alertTopic').value;
  try {
    showAlerts(await api('gmail-alert-add',{sender,caseId,topic}));
    $('gmailAlerts').reset();
    $('gmailAlerts').scrollIntoView();
  } catch (err) { $('alertResult').textContent = err.message; }
});

let report;
async function showResearch(action) {
  $('copyReport').hidden = true;
  $('copyResult').textContent = '';
  $('mailEvents').replaceChildren();
  $('probeResult').textContent = '';
  $('researchState').textContent = 'Checking…';
  try {
    if (action === 'mail-research-cancel') {
      await api(action);
      action = 'mail-diagnostics';
    }
    report = await api(action);
    const {search, checks, events} = report;
    $('stopResearch').hidden = search.status !== 'running';
    $('researchState').textContent = search.status === 'idle' ? 'No recent background search.' :
      [search.status, search.view === 'all' ? 'All Mail' : search.view, search.pages + ' pages',
        search.checked + ' checked', search.missing + ' unavailable', search.skipped + ' protected',
        search.delivery && 'Result text ' + search.delivery].filter(Boolean).join(' · ');
    const setup = [!checks.gmailConnected && 'Connect Gmail', !checks.enrolled && 'Enable texting',
      !checks.gmailTexts && 'Enable Gmail inbox texts'].filter(Boolean);
    const read = checks.gmailRead === 'ready' ? 'Gmail listed and opened a message successfully.' :
      checks.gmailRead === 'empty' ? 'Gmail responded. The inbox was empty, so I couldn’t test opening a message.' :
      checks.gmailRead ? 'Gmail read check — ' + checks.gmailRead + '.' : '';
    $('probeResult').textContent = [setup.length ? setup.join('. ') + '.' : 'Gmail and texting are configured.', read,
      checks.primarySearch && 'Primary search — ' + checks.primarySearch + '.'].filter(Boolean).join(' ');
    for (const event of events.slice().reverse()) {
      const line = document.createElement('small');
      line.textContent = [date(event.at), event.background && 'background', event.stage, event.outcome, event.view,
        event.page && 'page ' + event.page, event.checked != null && event.checked + ' checked',
        event.unavailable && event.unavailable + ' unavailable', event.more && 'more pages'].filter(Boolean).join(' · ');
      $('mailEvents').append(line);
    }
    $('copyReport').hidden = false;
  } catch (error) {
    $('researchState').textContent = 'I couldn’t verify search status. ' + error.message;
  }
}
$('checkResearch').onclick = task(() => showResearch('mail-diagnostics'));
$('stopResearch').onclick = task(() => showResearch('mail-research-cancel'));
$('probeGmail').onclick = task(() => showResearch('mail-probe'));
$('copyReport').onclick = task(async () => {
  const text = JSON.stringify(report,null,2);
  try {
    await navigator.clipboard.writeText(text);
    $('copyResult').textContent = 'Report copied. You can paste it into your support chat.';
  } catch {
    const area = document.createElement('textarea');
    area.readOnly = true;
    area.value = text;
    $('copyResult').textContent = 'Copy this report manually.';
    $('copyResult').append(area);
    area.select();
  }
});

$('saveAppt').onclick=task(async()=>{
  const city=$('apptCity').value,event=$('apptStart').value,call=$('apptCall').value,calendar=$('apptCalendar').checked;
  if(!call || !event || call>=event) {
    $('apptResult').textContent='Enter the appointment and an earlier call time.';
    return;
  }
  if(!confirm('One paid call to my number ending in '+state.suffix+' at '+call.replace('T',' ')+
    ' for my appointment at '+event.replace('T',' ')+' ('+city+' time). '+(calendar?'Add a private Google Calendar event?':'Schedule the call only?'))) return;
  $('apptResult').textContent='Checking the schedule…';
  try {
    const response=await api('appointment-add',{city,event,call,calendar,confirm:state.suffix});
    $('apptResult').textContent=response.message;
  } catch (e) {
    $('apptResult').textContent='Couldn’t verify. Check pending calls and your calendar before retrying.';
  }
});

$('exportAppt').onclick=task(async()=>{
  const city=$('apptCity').value,event=$('apptStart').value,call=$('apptCall').value;
  if(!call || !event || call>=event) {
    $('apptResult').textContent='Enter the appointment and an earlier alert time.';
    return;
  }
  const {file}=await api('appointment-file',{city,event,call});
  const url=URL.createObjectURL(new Blob([file],{type:'text/calendar;charset=utf-8'}));
  const link=document.createElement('a');
  link.href=url;
  link.download='Appointment.ics';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
  $('apptResult').textContent='Open the file to import the event. This download does not change your call schedule.';
});
