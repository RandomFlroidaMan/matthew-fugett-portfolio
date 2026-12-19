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
  function showIphone({ count, cleanupPending }) {
    $('iphoneContactStatus').textContent = (count ? count.toLocaleString() + ' contacts imported.' : 'No iPhone contacts imported.') +
      (cleanupPending ? ' Some old records could not be cleared from private storage.' : '');
    $('removeIphoneContacts').hidden = !count && !cleanupPending;
  }

  $('importIphoneContacts').onclick = task(async () => {
    const input = $('iphoneVcard');
    const file = input.files[0];
    if (!file) throw new Error('Choose a vCard file from iPhone Contacts.');
    if (file.size > 20 * 1024 * 1024) throw new Error('Exclude contact photos when exporting this list from your iPhone.');
    const vcard = (await file.text()).replace(/\r\n?|\n/g, '\n').replace(/\n[ \t]/g, '').split('\n')
      .filter(line => /^(?:(?:BEGIN|END):VCARD\s*$|(?:[^.:;]+\.)?(?:FN|N|EMAIL|TEL)[;:])/i.test(line))
      .join('\n');
    if (new TextEncoder().encode(vcard).length > 2 * 1024 * 1024) throw new Error('Choose a contact list with fewer entries.');
    showIphone(await desk('iphone-contacts-import', { vcard }));
    input.value = '';
    $('contactSearchResults').replaceChildren();
  });
  $('removeIphoneContacts').onclick = task(async () => {
    if (!confirm('Remove the imported iPhone contacts from AEGIS? Your contacts on the iPhone stay as they are.')) return;
    showIphone(await desk('iphone-contacts-remove'));
    $('contactSearchResults').replaceChildren();
  });
  $('contactSearch').onsubmit = task(async () => {
    const status = $('contactSearchStatus');
    const list = $('contactSearchResults');
    status.textContent = '';
    list.replaceChildren();
    const result = await desk('contacts-search', { query: $('contactQuery').value.trim(), source: $('contactSource').value });
    for (const row of result.rows) {
      const item = document.createElement('li');
      item.textContent = [row.name, row.source, ...row.emails, ...row.phones].join(' · ');
      list.append(item);
    }
    status.textContent = (result.rows.length ? result.rows.length + ' matches.' : 'No matches.') +
      (result.missing.length ? ' Connect or import ' + result.missing.join(', ') + ' for more results.' : '') +
      (result.unavailable.length ? ' Could not reach ' + result.unavailable.join(', ') + '.' : '');
  });

  panel.ontoggle = task(async () => {
    if (!panel.open || loaded) return;
    const [settings, iphone] = await Promise.all([desk('office-read'), desk('iphone-contacts-status'), ...accounts.map(status)]);
    showIphone(iphone);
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
