import { createHmac } from 'node:crypto';
import { officeConnection } from './mail.js';
import { dueTime, reminderRequest, reminderPanel } from './reminders.js';

const calendar='https://www.googleapis.com/calendar/v3/calendars/primary/events';
const zones={Tampa:'America/New_York',Pensacola:'America/Chicago'};
const minute=60000;
const local=(localTime,city)=>dueTime({localTime,city,delayMinutes:0},0);
const display=(ms,city)=>new Date(ms).toLocaleString('en-US',{timeZone:zones[city],month:'short',
  day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});

// The common two-time text is complete without model inference. Never swap
// the phone call and the actual appointment or use the text as an invite.
const months='jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const stamp=/^(?:on )?(?:(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (20\d\d))?,? )?(?:at )?(1[0-2]|0?[1-9])(?::([0-5]\d))? ?([ap])\.?m\.?$/;
const pad=n=>String(n).padStart(2,'0');
function stampTime(s,base) {
  const m=stamp.exec(s);
  if (!m) return;
  const md=m[1]?pad(months.indexOf(m[1].slice(0,3))+1)+'-'+pad(m[2]):base.slice(5,10);
  const hm=pad(Number(m[4])%12+(m[6]==='p'?12:0))+':'+(m[5]||'00');
  const year=m[3] || String(Number(base.slice(0,4))+(md<base.slice(5,10)?1:0));
  return year+'-'+md+'T'+hm;
}
export function directAppointment(text,now) {
  let plain=text.toLowerCase().replace(/\s+/g,' ').trim().replace(/[.!?]$/,'');
  const city=/\b(?:pensacola|central|cst|cdt)\b/.test(plain)?'Pensacola':'Tampa';
  plain=plain.replace(/ (?:tampa|pensacola|central|eastern|cst|cdt|est|edt)(?: time)?$/,'');
  const parts=/^(?:(?:can|could|would) you )?(?:please )?(?:remind|call) me (.+?) (?:that i have |about |for |to remind me (?:about |of ))(?:my |an? |the )?(?:va )?(?:appointment|appt) (.+)$/.exec(plain);
  if (!parts || !/^(?:on )?[a-z]{3,} \d/.test(parts[1])) return;
  const today=new Date(now).toLocaleDateString('sv-SE',{timeZone:zones[city]});
  let call=stampTime(parts[1],today);
  const explicitYear=parts[2].match(/\b20\d\d\b/)?.[0];
  if (call && explicitYear && !/\b20\d\d\b/.test(parts[1]) && stampTime(parts[2],call)?.slice(5,10)===call.slice(5,10)) {
    call=explicitYear+call.slice(4);
  }
  const event=call && stampTime(parts[2],call);
  if (!event) return;
  return {city,call,event};
}

// For other wording, check both wall times against owner text before writing.
export function plannedAppointment(plan,text) {
  if (!/\b(?:appointment|appt)\b/i.test(text) ||
      /\b(?:cancel|delete|remove|already|existing|instead|no|only call|call only|outlook|icloud|microsoft)\b/i.test(text)) return;
  const {localTime:call,appointmentTime:event,city}=plan;
  const times=Array.from(text.matchAll(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))? *([ap])\.?m\b/gi),
    m=>pad(Number(m[1])%12+(m[3].toLowerCase()==='p'?12:0))+':'+(m[2]||'00'));
  if (times.length!==2 || [call,event].some(s=>!times.includes(s.slice(11)))) return;
  if (/\b(?:central|pensacola|cst|cdt)\b/i.test(text) && city!=='Pensacola') return;
  if (/\b(?:eastern|tampa|est|edt)\b/i.test(text) && city!=='Tampa') return;
  for (const year of text.match(/\b20\d\d\b/g)||[]) if (!call.startsWith(year) && !event.startsWith(year)) return;
  return {city,call,event};
}

const eventId=(config,start)=>'ae'+createHmac('sha256',config.signing).update('appointment:'+start).digest('hex');

// Re-read only the event for a pending owner reminder. This code never
// creates a calendar event, moves an existing call, or accepts an arbitrary URL.
export async function verifyAppointment(id,config,store,now) {
  const {items}=await reminderPanel({action:'reminder-list'},store,now);
  const start=items.find(item=>item.id===id)?.appointmentStart;
  if (!Number.isSafeInteger(start)) throw new RangeError('Refresh and choose a pending appointment.');
  const expected=eventId(config,start);
  const failure={verified:false,message:'Google Calendar could not be verified. Check your connection and the event. The call is unchanged.'};
  try {
    const {access}=await officeConnection(config,store,'calendar-google');
    const res=await fetch(calendar+'/'+expected,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8500),
      headers:{Authorization:'Bearer '+access}});
    if ([404,410].includes(res.status)) return {verified:false,message:'Appointment missing from Google Calendar. The call is unchanged.'};
    if (!res.ok) return failure;
    const saved=await res.json();
    if(saved.id!==expected) return failure;
    if(saved.status==='cancelled' || Date.parse(saved.start?.dateTime)!==start) {
      return {verified:false,message:'The Google event changed or was canceled. Review your call time separately.'};
    }
    const uid=typeof saved.iCalUID==='string' && saved.iCalUID.length<=255 ? saved.iCalUID : undefined;
    return {verified:true,start,uid,message:'Google Calendar has the appointment at the scheduled time.'};
  } catch { return failure; }
}

async function calendarEntry(config,store,start,city,enrolled) {
  const {access}=await officeConnection(config,store,'calendar-google');
  const length=(await store.get('office_settings')).data?.minutes || 30;
  const id=eventId(config,start);
  const event={id,summary:'Appointment',visibility:'private',
    start:{dateTime:new Date(start).toISOString(),timeZone:zones[city]},
    end:{dateTime:new Date(start+length*minute).toISOString(),timeZone:zones[city]}};
  const options=()=>({cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8500),
    headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'}});
  const url=calendar+'/'+id;
  let res=await fetch(url,{...options(),method:'GET'});
  if (res.status===404) {
    if(enrolled && !await enrolled()) throw new Error('Enrollment changed');
    const write=await fetch(calendar+'?sendUpdates=none',{...options(),method:'POST',body:JSON.stringify(event)});
    if(!write.ok && write.status!==409) throw new Error('Calendar write failed');
    res=await fetch(url,{...options(),method:'GET'});
  }
  if (!res.ok) throw new Error('Calendar read failed');
  const saved=await res.json();
  if (saved.id!==id || saved.status==='cancelled' || Date.parse(saved.start?.dateTime)!==start ||
      Date.parse(saved.end?.dateTime)!==start+length*minute) throw new Error('Calendar mismatch');
  return 'Verified on Google Calendar for '+display(start,city)+' ('+length+' min).';
}

export async function appointmentRequest(input,config,store,options={}) {
  const {call,event,city}=input;
  const due=local(call,city), start=local(event,city);
  const now=options.clock?.() ?? Date.now();
  if (!due || !start || start<=due || due<now+minute || start-now>1827*86400000) {
    return 'Nothing scheduled. Give a future call time before the appointment, within five years. Check the date, year and time zone.';
  }
  const result=await reminderRequest({operation:'schedule',city,delayMinutes:0,localTime:call,
    note:'Appointment on '+display(start,city)},config,store,
    {...options,appointmentStart:input.calendar===false ? undefined : start});
  if (!result || !/^(?:One reminder call scheduled|Already scheduled)/.test(result)) return result;
  if (input.calendar===false) return result+' No calendar change requested.';
  try {
    const calendarResult=await calendarEntry(config,store,start,city,options.enrolled);
    return result+' '+calendarResult;
  } catch {
    return result+' I couldn’t verify Google Calendar. Check the calendar connection. The call is still scheduled.';
  }
}

// A local import for calendars that aren't linked. Use UTC instants so the
// iPhone shows the correct local time across daylight saving transitions.
export function calendarFile({event,call,city},now=Date.now(),minutes=30) {
  const start=local(event,city), reminder=local(call,city);
  if (!start || !reminder || start<=reminder || !Number.isSafeInteger(minutes) || minutes<1) {
    throw new RangeError('Check the date and both times.');
  }
  const utc=ms=>new Date(ms).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
  const offset=(start-reminder)/minute;
  return ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//AEGIS//Appointments//EN',
    'BEGIN:VEVENT','UID:appointment-'+start+'@aegis.local','DTSTAMP:'+utc(now),
    'DTSTART:'+utc(start),'DTEND:'+utc(start+minutes*minute),'SUMMARY:Appointment',
    'CLASS:PRIVATE','BEGIN:VALARM','ACTION:DISPLAY','DESCRIPTION:Appointment reminder',
    'TRIGGER:-PT'+offset+'M','END:VALARM','END:VEVENT','END:VCALENDAR',''].join('\r\n');
}
