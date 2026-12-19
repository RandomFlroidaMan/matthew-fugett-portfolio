const $ = id => document.getElementById(id);
export function setupProjects(api, task, history, transcript) {
  let current, original, revision;
  const mode = $('memoryMode');
  function showPin() {
    $('pinControls').hidden = mode.value !== 'both';
    if ($('pinControls').hidden) $('memoryPin').value = '';
  }
  mode.onchange = showPin;
  const dirty = () => original !== undefined && original !== $('projectNotes').value;
  async function load(tag, keepSettings = false) {
    const data = await api('memory-read', { tag });
    current = data.tag;
    original = data.notes;
    revision = data.revision;
    $('projectSelect').replaceChildren(...data.tags.map(t => new Option('#' + t, t)));
    $('projectSelect').value = current;
    $('projectNotes').value = original;
    if (!keepSettings) {
      mode.value = data.enabled ? 'both' : data.textOnly ? 'text' : 'off';
      $('longerMemory').checked = data.longer;
      showPin();
      $('photoOn').checked = data.photos;
      $('memoryPin').value = $('projectNew').value = '';
    }
    $('memoryPin').placeholder = data.pinSet ? 'Leave blank to keep current PIN' : 'Choose a new PIN';
    const on = data.enabled || data.textOnly;
    $('memoryBadge').textContent = on ? '#' + (data.focus || data.active) : 'Off';
    $('memoryStatus').textContent = on ?
      'Text project · #' + (data.focus || data.active) + (data.enabled ? ' · Call project · #' + data.active : ' · Texts only') :
      'Sharing off · You can edit notes privately.';
    $('recentMessages').hidden = !on;
    const messages = $('recentTurns');
    messages.replaceChildren();
    for (const turn of data.texts || []) {
      const row = document.createElement('p');
      const label = document.createElement('strong');
      label.textContent = turn.role === 'user' ? 'You · ' : 'AEGIS · ';
      row.append(label, turn.content);
      messages.append(row);
    }
    if (!messages.childElementCount) messages.textContent = 'No recent texts in #' + current + '.';
    $('memoryBody').hidden = false;
    $('noteResult').textContent = '';
  }
  $('library').ontoggle = task(async () => {
    if ($('library').open && !current) await load();
  });
  $('projectSelect').onchange = task(async () => {
    if (dirty() && !confirm('Discard unsaved notes?')) { $('projectSelect').value = current; return; }
    const tag = $('projectSelect').value;
    $('projectSelect').value = current;
    await load(tag);
    $('libraryResult').textContent = 'Apply settings to make #' + tag + ' active.';
  });
  $('reloadNotes').onclick = task(async () => {
    if (!dirty() || confirm('Discard unsaved notes?')) await load(current);
  });
  $('saveNotes').onclick = task(async () => {
    await api('memory-save', { tag: current, notes: $('projectNotes').value, revision });
    await load(current, true);
    $('noteResult').textContent = 'Saved notes for #' + current + '.';
  });
  $('saveLibrary').onclick = task(async () => {
    if (dirty()) throw new Error('Save your notes first.');
    const active = $('projectNew').value.trim().toLowerCase().replace(/^#/, '') || current;
    const enabled = mode.value === 'both';
    const textOnly = mode.value === 'text';
    const pin = $('memoryPin').value;
    $('memoryPin').value = '';
    await api('memory-settings', { enabled, textOnly, longer: $('longerMemory').checked, active, pin, photos: $('photoOn').checked });
    await load(active);
    $('libraryResult').textContent = enabled || textOnly ?
      'Memory ready for #' + active + '. Text #memory to check.' : 'Saved. Project sharing is off.';
    await history();
  });

  $('toNotes').onclick = task(async () => {
    if (!current) await load();
    const body = [$('projectNotes').value.trim(), transcript()].filter(Boolean).join('\n\n');
    if (body.length > 6000) throw new Error('Too long for the notebook. Copy a shorter excerpt into Project memory.');
    $('projectNotes').value = body;
    $('library').open = true;
    $('noteResult').textContent = 'Review this draft for #' + current + ' before saving. Notes stay separate if the chat is deleted.';
    $('projectNotes').scrollIntoView({ block: 'center' });
  });

  const boxes = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(day => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    label.append(box, day);
    $('workdays').append(label);
    return box;
  });
  function resetPreview() {
    $('traffic').textContent = '';
    $('directions').hidden = true;
    $('directions').removeAttribute('href');
  }
  async function readRoute() {
    const { configured, route } = await api('commute-read');
    $('routeBadge').textContent = !configured ? 'Setup needed' : route ? 'On' : 'Off';
    $('routeStatus').textContent = !configured ? 'Add GOOGLE_ROUTES_API_KEY in Vercel Production and redeploy. Enable the Routes API in Google Cloud first.' :
      route ? 'Traffic brief enabled · Tampa time' : 'No saved commute yet.';
    $('routeBody').hidden = !configured && !route;
    $('origin').value = route?.origin || '';
    $('destination').value = route?.destination || '';
    $('buffer').value = route?.buffer ?? 10;
    $('arrival').value = route?.arrival || '07:00';
    boxes.forEach((box,i) => { box.checked = (route?.days ?? [1,2,3,4,5]).includes(i); });
    resetPreview();
  }
  $('commute').ontoggle = task(async () => { if ($('commute').open) await readRoute(); });
  $('routeBody').oninput = resetPreview;
  const route = () => ({
    origin: $('origin').value, destination: $('destination').value, arrival: $('arrival').value,
    buffer: $('buffer').valueAsNumber, days: boxes.flatMap((box,i) => box.checked ? [i] : [])
  });
  $('previewRoute').onclick = task(async () => {
    resetPreview();
    const data = await api('commute-preview', route());
    $('traffic').textContent = 'Google Maps · ' + data.message + ' ' + data.options.map((option,i) =>
      (option.via || 'Route ' + (i+1)) + ' (' + Math.ceil(option.seconds / 60) + ' min)').join(' · ');
    $('directions').href = data.url;
    $('directions').hidden = false;
  });
  $('saveRoute').onclick = task(async () => { await api('commute-save', route()); await readRoute(); });
  $('clearRoute').onclick = task(async () => { await api('commute-clear'); await readRoute(); });
}
