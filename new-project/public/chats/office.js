const accounts = ['calendar-google', 'calendar-microsoft'];
const $ = id => document.getElementById(id);

export function setupOffice(getKey, desk, task) {
  const banner = $('officeResult');
  const panel = $('office');
  const returned = /^#mail-(calendar-(?:google|microsoft))-([a-z]+)$/.exec(location.hash);
  let loaded = false;
  if (returned) {
    history.replaceState(null, '', location.pathname);
    $('notice').textContent = returned[2] === 'connected' ? 'Calendar connected. Unlock AEGIS to check the setup.' :
      'Calendar sign-in did not finish. Check the Calendar & contacts setup and reconnect.';
  }

  async function request(account, action) {
    const res = await fetch('/api/' + account, {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { Authorization: 'Bearer ' + getKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action })
    });
    const value = await res.json();
    if (!res.ok) throw new Error(value.error || 'Calendar connection unavailable.');
    return value;
  }

  async function status(account) {
    const box = $(account);
    const result = await request(account, 'status');
    box.querySelector('code').textContent = result.redirect;
    box.querySelector('.state').textContent = result.linked ? 'Connected' :
      result.configured ? 'Connect to use this calendar and address book by text.' : 'Set up your provider credentials first.';
    box.querySelector('.connect').hidden = !result.configured;
    box.querySelector('.connect').textContent = result.linked ? 'Reconnect' : 'Connect';
    box.querySelector('.unlink').hidden = !result.saved;
  }

  for (const account of accounts) {
    const box = $(account);
    box.querySelector('.connect').onclick = task(async () => {
      const { url } = await request(account, 'connect');
      location.assign(url);
    });
    box.querySelector('.unlink').onclick = task(async () => {
      await request(account, 'disconnect');
      await status(account);
    });
  }
  panel.ontoggle = task(async () => {
    if (!panel.open || loaded) return;
    const [settings] = await Promise.all([desk('office-read'), ...accounts.map(status)]);
    $('textGmail').checked = settings.mail.includes('gmail');
    $('textMicrosoft').checked = settings.mail.includes('microsoft');
    $('officeCalendar').value = settings.calendar;
    $('officeZone').value = settings.zone;
    $('officeDuration').value = settings.minutes;
    loaded = true;
    $('officeSettings').hidden = false;
  });
  $('officeSave').onclick = task(async () => {
    const mail = [$('textGmail').checked && 'gmail', $('textMicrosoft').checked && 'microsoft'].filter(Boolean);
    await desk('office-settings', { mail, calendar: $('officeCalendar').value,
      zone: $('officeZone').value.trim(), minutes: Number($('officeDuration').value) });
    banner.textContent = 'Saved. Try texting #inbox or #calendar.';
  });
}
