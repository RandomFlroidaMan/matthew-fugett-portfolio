import { tampa, zone } from './tampa.js';

const minute = 60000, day = 86400000;
const hour = new Intl.DateTimeFormat('en-US', { timeZone:'America/New_York', timeStyle:'short' });
const calendar = new Intl.DateTimeFormat('en-US', {
  timeZone:'America/New_York', weekday:'short', month:'short', day:'numeric'
});
const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
const dateOf = ms => zone.format(ms).slice(0, 10);
const keyForRoutes = () => process.env.GOOGLE_ROUTES_API_KEY?.trim();

function validate(body) {
  const { origin, destination, arrival, buffer, days, readyMinutes = 60 } = body;
  if (!Number.isInteger(readyMinutes) || readyMinutes < 0 || readyMinutes > 360) {
    throw new RangeError('Choose 0–360 minutes between waking up and leaving.');
  }
  if (![origin, destination].every(s => typeof s === 'string' && s.trim().length && s.length <= 240 && !/\p{Cc}/u.test(s)) ||
      typeof arrival !== 'string' || !clock.test(arrival) || !Number.isInteger(buffer) || buffer < 0 || buffer > 180 ||
      !Array.isArray(days) || !days.length || days.length > 7 || !days.every(d => Number.isInteger(d) && d >= 0 && d < 7)) {
    throw new RangeError('Check both addresses, arrival time, workdays and the 0–180 minute buffer.');
  }
  if (origin.trim().toLowerCase() === destination.trim().toLowerCase()) throw new RangeError('Choose two different addresses.');
  return { origin:origin.trim(), destination:destination.trim(), arrival, buffer, readyMinutes, days:[...new Set(days)],
    earlyWake:body.earlyWake === true, avoidTolls:body.avoidTolls === true, avoidHighways:body.avoidHighways === true, textLink:body.textLink === true };
}

function directions(route, fromPhone = false) {
  const params = new URLSearchParams({ api:'1', destination:route.destination, travelmode:'driving' });
  if (!fromPhone) params.set('origin', route.origin);
  const avoid = [route.avoidTolls && 'tolls', route.avoidHighways && 'highways'].filter(Boolean);
  if (avoid.length) params.set('avoid', avoid.join(','));
  return 'https://www.google.com/maps/dir/?' + params;
}

// A date override applies to this lookup only, including on a day off.
function targetTime(route, now, date) {
  const today = Date.parse(dateOf(now));
  if (date) {
    const requested = Date.parse(date);
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(requested) ||
        new Date(requested).toISOString().slice(0, 10) !== date || requested < today || requested > today + 14 * day) {
      throw new RangeError('Which day in the next two weeks should I check?');
    }
    return tampa(requested, route.arrival);
  }
  for (let i = 0; i <= 7; i++) {
    const workday = today + i * day;
    if (!route.days.includes(new Date(workday).getUTCDay())) continue;
    const arrival = tampa(workday, route.arrival);
    if (arrival > now) return arrival;
  }
  throw new RangeError('Choose a workday.');
}

async function optionsAt(route, apiKey, departure, signal) {
  const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method:'POST', redirect:'error', cache:'no-store', signal,
    headers:{ 'Content-Type':'application/json', 'X-Goog-Api-Key':apiKey,
      'X-Goog-FieldMask':'routes.description,routes.duration,routes.distanceMeters' },
    body:JSON.stringify({
      origin:{ address:route.origin }, destination:{ address:route.destination },
      travelMode:'DRIVE', routingPreference:'TRAFFIC_AWARE', computeAlternativeRoutes:true, languageCode:'en-US',
      routeModifiers:{ avoidTolls:!!route.avoidTolls, avoidHighways:!!route.avoidHighways },
      ...(departure && { departureTime:new Date(departure).toISOString() })
    })
  });
  if (!response.ok) {
    if ([401,403].includes(response.status)) throw new RangeError('Google denied the traffic check. Check Routes API access, key restrictions and billing.');
    if (response.status === 429) throw new RangeError('Google Routes reached its request limit. Check Maps directly.');
    throw new Error('Routes unavailable');
  }
  const { routes } = await response.json();
  const options = (Array.isArray(routes) ? routes : []).filter(r => /^\d+(?:\.\d+)?s$/.test(r?.duration))
    .map(r => ({
      via:typeof r.description === 'string' ? r.description.replace(/[\p{Cc}\p{Cf}]/gu,' ').trim().slice(0,100) : '',
      seconds:parseFloat(r.duration),
      miles:r.distanceMeters > 0 && Number.isFinite(r.distanceMeters) ? +(r.distanceMeters / 1609.344).toFixed(1) : null
    })).filter(r => r.seconds > 0 && r.seconds < 86400).sort((a,b) => a.seconds - b.seconds);
  if (!options.length) throw new RangeError('Google found no driving route. Check the start and work addresses.');
  return options;
}

const driveMinutes = options => Math.ceil(options[0].seconds / 60);
const roadName = via => via && via.length <= 55 && !/https?:|@|^\d+\s+\w+\s+/i.test(via) ?
  ' via ' + via.replace(/^via\s+/i, '') : '';

export async function traffic(route, now, apiKey, { mode = 'plan', date, wakeStarts = [], signal = AbortSignal.timeout(6500) } = {}) {
  const live = mode === 'now';
  const arrival = live ? null : targetTime(route, now, date);
  const target = live ? null : arrival - route.buffer * minute;
  const wake = !live && wakeStarts.find(ms => Number.isFinite(ms) && dateOf(ms) === dateOf(arrival));
  const usual = wake ? (Math.floor(wake / minute) + (route.readyMinutes ?? 60)) * minute : null;
  // Driving accepts a departure time only. Sample near the expected drive,
  // then refine once if the fastest trip materially changes that time.
  const sample = time => time > now + 2 * minute ? time : null;
  let departure = live ? null : sample(usual ?? (target - 30 * minute));
  let options = await optionsAt(route, apiKey, departure, signal);
  let approximate = false;
  if (!live) {
    const revised = sample(Math.min(usual ?? Infinity, target - driveMinutes(options) * minute));
    if (Math.abs((revised || now) - (departure || now)) >= (usual ? 1 : 8) * minute) {
      try {
        options = await optionsAt(route, apiKey, revised, signal);
        departure = revised;
      } catch { approximate = true; }
    }
  }
  const drive = driveMinutes(options);
  // Do not suggest a later time already shown to miss the arrival target.
  const deadline = live ? null : target - drive * minute;
  const leave = live ? null : Math.min(deadline, usual ?? Infinity, usual ? (departure ?? now) : Infinity);
  const time = ms => (dateOf(ms) === dateOf(now) ? '' : calendar.format(ms) + ' at ') + hour.format(ms);
  const late = !live && deadline <= now;
  const earlier = usual && !late && leave > now ? Math.max(0, Math.round((usual - leave) / minute)) : 0;
  const headline = live ? 'Arrive around ' + time(now + drive * minute) :
    late ? 'Your departure window has arrived or passed' :
    leave <= now ? 'Try to leave now' : 'Try to leave by ' + time(leave);
  for (const option of options) {
    if ([route.origin, route.destination].some(address => address && option.via.toLowerCase().includes(address.toLowerCase()))) option.via = '';
  }
  const via = roadName(options[0].via);
  const duration = drive + (drive === 1 ? ' minute' : ' minutes') + ' to work';
  const detail = live ? 'Current traffic' : (approximate ? 'Rough estimate' : 'Estimated drive');
  const timing = late ? 'Leaving now, expect to arrive around ' + time(now + drive * minute) + '.' :
    earlier ? 'That’s ' + earlier + (earlier === 1 ? ' minute' : ' minutes') + ' earlier than usual.' :
    usual && leave > now ? 'You should arrive around ' + time(leave + drive * minute) + '.' : '';
  const suggestedWake = live ? null : leave - (route.readyMinutes ?? 60) * minute;
  const preparation = suggestedWake > now ? 'To allow ' + (route.readyMinutes ?? 60) +
    ' min to get ready, wake by ' + time(suggestedWake) + '.' : '';
  const message = [detail + ' · ' + duration + via + '.', headline + '.', timing].filter(Boolean).join(' ');
  return { options, message, headline, timing, drive, late, via, approximate, leave, preparation, url:directions(route),
    forecast:departure ? time(departure) : null, arrival:live ? null : time(arrival), buffer:route.buffer };
}

function workMorning(route, start) {
  return route?.days?.includes(new Date(dateOf(start)).getUTCDay()) &&
    zone.format(start).slice(-5) < route.arrival;
}

export async function trafficMornings(store, starts, now) {
  if (!keyForRoutes()) return [];
  const { data } = await store.get('commute');
  if (!data?.earlyWake) return [];
  return starts.filter(start => start > now + 3 * minute && workMorning(data, start));
}

// Compute once per scheduled work morning. Never cross midnight or suggest a
// time in the past. The worker checks the saved route again before activation.
export async function earlierWake(store, start, now) {
  const key = keyForRoutes();
  if (!key) return;
  const { data, revision } = await store.get('commute');
  if (!data?.earlyWake || !workMorning(data, start)) return;
  const route = validate(data);
  const { leave } = await traffic(route, now, key, { date:dateOf(start), wakeStarts:[start] });
  const next = Math.max(start - 60 * minute, leave - route.readyMinutes * minute,
    Math.ceil(now / minute) * minute + 2 * minute, tampa(Date.parse(dateOf(start)), '00:00'));
  if (next < start) return { next, revision };
}

async function scheduledWakes(store) {
  const { data } = await store.get('morning');
  return data?.status !== 'off' && Array.isArray(data?.starts) ? data.starts : [];
}

export async function commute(body, store, now, key = keyForRoutes()) {
  const { data, revision } = await store.get('commute');
  if (body.action === 'commute-read') return { configured:!!key, route:data };
  if (body.action === 'commute-clear') {
    await store.put('commute', null, revision);
    return { cleared:true };
  }
  if (!key) throw new RangeError('Set GOOGLE_ROUTES_API_KEY in Vercel Production and redeploy.');
  const route = validate(body);
  if (body.action === 'commute-preview') {
    try {
      const mode = body.mode === 'now' ? 'now' : 'plan';
      const wakeStarts = mode === 'plan' ? await scheduledWakes(store) : [];
      return await traffic(route, now, key, { mode, wakeStarts });
    }
    catch (error) {
      if (error instanceof RangeError) throw error;
      throw new RangeError('No traffic estimate. Check Google Routes API access and both addresses.');
    }
  }
  if (body.action !== 'commute-save') throw new RangeError('Unknown commute setting.');
  await store.put('commute', route, revision);
  return { saved:true };
}

// SMS is read-only. Stored locations never enter a prompt. Only the owner
// can opt into an SMS directions link, which uses the phone as the origin.
export async function commuteText(plan, store, now = Date.now(), key = keyForRoutes()) {
  const { data, revision } = await store.get('commute');
  if (!data || !key) return 'Your work commute isn’t set up yet. Open Morning commute in the private dashboard ' +
    (key ? 'to save your route.' : 'for Google Routes setup.');
  try {
    const route = validate(data);
    if (plan.tripArrival) {
      if (!clock.test(plan.tripArrival)) return 'What time do you need to arrive at work in Tampa time?';
      route.arrival = plan.tripArrival;
    }
    if (plan.tripMode === 'directions') {
      if (!route.textLink) return 'Enable Maps links in Morning commute to let me text your work destination.';
      return 'Open directions from your current location in Google Maps.\n' + directions(route, true);
    }
    const wakeStarts = plan.tripMode === 'now' ? [] : await scheduledWakes(store);
    const result = await traffic(route, now, key, { mode:plan.tripMode, date:plan.tripDate, wakeStarts });
    if ((await store.get('commute')).revision !== revision) return 'Your commute changed during the lookup. Ask again for the updated estimate.';
    const alternative = result.options[1];
    const second = alternative ? ' Another option' + roadName(alternative.via) + ' takes about ' +
      Math.ceil(alternative.seconds / 60) + ' min.' : '';
    const arrival = result.arrival ? ' Goal ' + result.arrival + ' with a ' + result.buffer + ' min buffer.' : '';
    return result.message + (result.preparation ? ' ' + result.preparation : '') + arrival + second + (route.textLink ? '\nGoogle Maps ' + directions(route, true) : '');
  } catch (error) {
    return error instanceof RangeError ? error.message : 'I couldn’t check traffic. Check Google Maps for the latest estimate.';
  }
}

// Bound all optional work. The wake-up must still go out on provider failure.
export async function morningBrief(store, now, key = keyForRoutes()) {
  if (!key) return '';
  const signal = AbortSignal.timeout(3500);
  const lookup = async () => {
    const { data } = await store.get('commute');
    const today = dateOf(now);
    if (signal.aborted || !workMorning(data, now)) return '';
    return (await traffic(validate(data), now, key, { date:today, wakeStarts:[now], signal })).message;
  };
  try {
    return await Promise.race([lookup(), new Promise(resolve => signal.addEventListener('abort', () => resolve(''), { once:true }))]);
  } catch { return ''; }
}
