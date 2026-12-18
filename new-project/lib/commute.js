const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York',
  dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' });
const minutes = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const display = value => (Math.floor(value / 60) % 12 || 12) + ':' +
  String(value % 60).padStart(2, '0') + (value < 720 ? ' AM' : ' PM');

function validate(body) {
  const { origin, destination, arrival, buffer, days } = body;
  if (![origin, destination].every(s => typeof s === 'string' && s.trim().length && s.length <= 240) ||
      typeof arrival !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(arrival) ||
      !Number.isInteger(buffer) || buffer < 0 || buffer > 180 || !Array.isArray(days) ||
      !days.length || !days.every(d => Number.isInteger(d) && d >= 0 && d < 7)) {
    throw new RangeError('Check both addresses, arrival time, workdays and the 0–180 minute buffer.');
  }
  return { origin: origin.trim(), destination: destination.trim(), arrival, buffer, days };
}

export async function traffic(route, now, apiKey) {
  const response = await fetch('https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'routes.description,routes.duration,routes.distanceMeters' },
    body: JSON.stringify({ origin: { address: route.origin }, destination: { address: route.destination },
      travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE', computeAlternativeRoutes: true, languageCode: 'en-US' })
  });
  if (!response.ok) throw new Error('Routes unavailable');
  const { routes } = await response.json();
  const options = (routes || []).filter(r => /^\d+(?:\.\d+)?s$/.test(r.duration))
    .map(r => ({ via: r.description || '', seconds: parseFloat(r.duration) }))
    .filter(r => r.seconds > 0).sort((a,b) => a.seconds - b.seconds);
  if (!options.length) throw new Error('No route');
  const drive = Math.ceil(options[0].seconds / 60);
  const leave = minutes(route.arrival) - drive - route.buffer;
  const current = minutes(local.format(now).slice(-5));
  const timing = leave > current ? 'Try to leave by ' + display(leave) + '.' :
    'Your departure window has arrived or passed. Check your ETA before leaving.';
  return { options, message: 'Current traffic estimate: ' + drive + ' minutes to work. ' + timing,
    url: 'https://www.google.com/maps/dir/?' + new URLSearchParams({ api: '1', origin: route.origin,
      destination: route.destination, travelmode: 'driving' }) };
}

export async function commute(body, store, now, key = process.env.GOOGLE_ROUTES_API_KEY?.trim()) {
  const { data, revision } = await store.get('commute');
  if (body.action === 'commute-read') return { configured: !!key, route: data };
  if (body.action === 'commute-clear') {
    await store.put('commute', null, revision);
    return { cleared: true };
  }
  if (!key) throw new RangeError('Set GOOGLE_ROUTES_API_KEY in Vercel Production and redeploy.');
  const route = validate(body);
  if (body.action === 'commute-preview') {
    try { return await traffic(route, now, key); }
    catch { throw new RangeError('No traffic estimate. Check Google Routes API access and both addresses.'); }
  }
  if (body.action !== 'commute-save') throw new RangeError('Unknown commute setting.');
  await store.put('commute', route, revision);
  return { saved: true };
}

// Bound all optional work. The wake-up must still go out on provider failure.
export async function morningBrief(store, now, key = process.env.GOOGLE_ROUTES_API_KEY?.trim()) {
  if (!key) return '';
  let timer;
  try {
    const lookup = async () => {
      const { data } = await store.get('commute');
      const today = local.format(now);
      if (!data || !data.days.includes(new Date(today.slice(0, 10)).getUTCDay()) ||
          today.slice(-5) >= data.arrival) return '';
      return (await traffic(data, now, key)).message;
    };
    return await Promise.race([lookup(), new Promise(resolve => { timer = setTimeout(() => resolve(''), 4000); })]);
  } catch { return ''; }
  finally { clearTimeout(timer); }
}
