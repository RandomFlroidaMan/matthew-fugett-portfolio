const $ = id => document.getElementById(id);
function line(tag, text) {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
}

export function setupCommute(api, task) {
  const boxes = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(day => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    label.append(box, day);
    $('workdays').append(label);
    return box;
  });
  const route = () => ({
    origin:$('origin').value.trim(), destination:$('destination').value.trim(), arrival:$('arrival').value,
    buffer:$('buffer').valueAsNumber, readyMinutes:$('readyMinutes').valueAsNumber, days:boxes.flatMap((box,i) => box.checked ? [i] : []),
    earlyWake:$('earlyWake').checked, avoidTolls:$('avoidTolls').checked, avoidHighways:$('avoidHighways').checked, textLink:$('textLink').checked
  });
  function resetPreview() {
    $('traffic').replaceChildren();
    $('traffic').hidden = true;
    const { origin, destination, avoidTolls, avoidHighways } = route();
    $('directions').hidden = $('routeCaveat').hidden = !(origin && destination);
    $('directions').removeAttribute('href');
    if (!origin || !destination) return;
    const params = new URLSearchParams({ api:'1', origin, destination, travelmode:'driving' });
    const avoid = [avoidTolls && 'tolls', avoidHighways && 'highways'].filter(Boolean);
    if (avoid.length) params.set('avoid', avoid.join(','));
    $('directions').href = 'https://www.google.com/maps/dir/?' + params;
  }
  let loaded = false;
  async function readRoute() {
    const { configured, route:saved } = await api('commute-read');
    $('routeBadge').textContent = !configured ? 'Setup needed' : saved ? 'On' : 'Off';
    $('routeStatus').textContent = !configured ? 'Connect Google Routes for traffic estimates.' :
      saved ? 'Enabled · Ask by text “When should I leave for work?”' : 'Ready to plan · Save to enable workday greetings and text lookups.';
    $('routeSetup').hidden = configured;
    $('routeActions').hidden = $('saveRoute').hidden = !configured;
    $('routeSchedule').hidden = !configured && !saved;
    $('clearRoute').hidden = !saved;
    $('saveRoute').textContent = saved ? 'Save changes' : 'Enable & save';
    $('origin').value = saved?.origin || '';
    $('destination').value = saved?.destination || '';
    $('buffer').value = saved?.buffer ?? 10;
    $('readyMinutes').value = saved?.readyMinutes ?? 60;
    $('arrival').value = saved?.arrival || '07:00';
    for (const id of ['avoidTolls','avoidHighways','textLink']) $(id).checked = saved?.[id] === true;
    $('earlyWake').checked = saved ? saved.earlyWake === true : true;
    boxes.forEach((box,i) => { box.checked = (saved?.days ?? [1,2,3,4,5]).includes(i); });
    $('routeBody').hidden = false;
    loaded = true;
    resetPreview();
  }
  $('commute').ontoggle = task(async () => { if ($('commute').open && !loaded) await readRoute(); });
  $('routeBody').oninput = resetPreview;
  const preview = mode => task(async () => {
    resetPreview();
    const panel = $('traffic');
    panel.hidden = false;
    panel.textContent = 'Checking traffic with Google Maps…';
    let data;
    try { data = await api('commute-preview', { ...route(), mode }); }
    catch (error) { panel.textContent = error.message; return; }
    const detail = data.arrival ? 'Arrive by ' + data.arrival + ' · ' + data.buffer + ' min extra' : 'From the starting address above';
    panel.replaceChildren(line('small', data.forecast ? 'Traffic forecast for ' + data.forecast : 'Current traffic'),
      line('strong', data.headline), line('p', detail));
    for (const [index, option] of data.options.entries()) {
      const row = document.createElement('div');
      const title = option.via || (index ? 'Alternative ' + index : 'Fastest route');
      row.append(line('span', title + (option.miles ? ' · ' + option.miles + ' mi' : '')),
        line('b', Math.ceil(option.seconds / 60) + ' min'));
      panel.append(row);
    }
    if (data.approximate) panel.append(line('small','Only the first estimate was available. Check again before leaving.'));
    if (data.timing) panel.append(line('p', data.timing));
    if (data.preparation) panel.append(line('p', data.preparation + ' Preview only. Your alarm is unchanged.'));
    panel.append(line('small','Google Maps'));
    $('directions').href = data.url;
  });
  $('previewRoute').onclick = preview('plan');
  $('trafficNow').onclick = preview('now');
  $('saveRoute').onclick = task(async () => {
    await api('commute-save', route());
    await readRoute();
    if ($('earlyWake').checked) $('routeStatus').textContent = 'Commute saved. Schedule a new wake-up for traffic checks. Existing calls keep their schedule.';
    $('routeStatus').scrollIntoView({block:'center'});
  });
  $('clearRoute').onclick = task(async () => {
    await api('commute-clear');
    await readRoute();
  });
  return async () => {
    $('commute').open = true;
    await readRoute();
    $('commute').scrollIntoView({block:'start'});
  };
}
