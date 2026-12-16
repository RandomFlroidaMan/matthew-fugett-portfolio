const boxes = ['microsoft', 'gmail'];
const folders = { inbox: 'Inbox', review: 'Should Delete', bills: 'Bills Management' };
const outcomes = {
  connected: 'Read access verified. Unlock to read your inbox.',
  expired: 'This sign-in expired or the connection changed. Start again from the dashboard.',
  denied: 'The provider did not approve access. Check account permissions or ask your administrator.',
  consent: 'The provider did not grant continuing access. Please reconnect.',
  scope: 'Unexpected permissions. Check setup and reconnect with only the requested permissions.',
  failed: 'Could not verify mailbox access. Check provider settings, credentials and permissions.'
};

export function setupMail(getKey, task) {
  const $ = id => document.getElementById(id);
  const result = location.hash.match(/^#mail-(gmail|microsoft)-([a-z]+)$/);
  if (result) {
    $('notice').textContent = outcomes[result[2]] || outcomes.failed;
    history.replaceState(null, '', location.pathname);
  }

  async function request(name, action, options = {}) {
    const res = await fetch('/api/' + name, {
      method: 'POST', cache: 'no-store', redirect: 'error',
      headers: { Authorization: 'Bearer ' + getKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...options })
    });
    const value = await res.json();
    if (!res.ok) throw new Error(value.error || 'Check the connection and try again.');
    return value;
  }

  async function status(name) {
    const box = $(name);
    const label = box.querySelector('p');
    label.textContent = 'Checking setup…';
    try {
      const { configured, linked, saved, redirect, filing } = await request(name, 'status');
      box.querySelector('code').textContent = redirect;
      box.querySelector('.connect').hidden = !configured;
      if (name === 'gmail') {
        $('enableFiling').hidden = !configured;
        $('enableFiling').textContent = filing ? 'Reconnect filing' : 'Enable filing';
        $('enableFiling').classList.toggle('primary', !filing);
        for (const button of box.querySelectorAll('[data-folder]')) button.hidden = !filing;
        box.querySelector('.connect').textContent = filing ? 'Switch to read-only' :
          linked ? 'Reconnect read-only' : 'Connect read-only';
        box.querySelector('.letters').replaceChildren();
        $('fileResult').textContent = '';
      } else box.querySelector('.connect').textContent = linked ? 'Reconnect' : 'Connect Microsoft 365';
      box.querySelector('.inbox').hidden = !linked;
      box.querySelector('.unlink').hidden = !saved;
      if (!linked) box.querySelector('.letters').replaceChildren();
      label.textContent = filing ? 'Connected · Gmail filing enabled' : linked ? 'Connected · Read only' :
        !configured ? 'Add the Vercel settings below to enable sign-in.' :
        saved ? 'App settings changed. Please reconnect.' : 'Ready to sign in.';
    } catch (error) {
      label.textContent = error.message;
    }
  }

  async function check() {
    await Promise.all(boxes.map(status));
  }

  $('enableFiling').onclick = task(async () => {
    const { url } = await request('gmail', 'connect-filing');
    location.assign(url);
  });

  function filingControls(message, folder, reload) {
    const controls = document.createElement('section');
    controls.className = 'filing';
    const destination = document.createElement('select');
    destination.setAttribute('aria-label', 'Destination');
    for (const [value, label] of Object.entries(folders)) {
      if (value !== folder) destination.add(new Option(label, value));
    }
    controls.append(destination);
    for (const mode of ['move', 'label']) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = mode === 'move' ? 'Move' : 'Add label only';
      if (mode === 'label') {
        destination.onchange = () => { button.hidden = destination.value === 'inbox'; };
        destination.onchange();
      }
      button.onclick = task(async () => {
        const target = destination.value;
        const prompt = mode === 'move'
          ? 'Move this message from “' + folders[folder] + '” to “' + folders[target] + '”?'
          : 'Add “' + folders[target] + '” and keep this message in “' + folders[folder] + '”?';
        if (!confirm(prompt + '\n\n' + (message.subject || '(No subject)').slice(0, 100) +
          '\n\nAEGIS will create the label if needed. No mail will be deleted.')) return;
        $('fileResult').textContent = '';
        await request('gmail', 'file', { id: message.id, folder, destination: target, mode });
        $('fileResult').textContent = (mode === 'move' ? 'Moved to ' : 'Added label ') + folders[target] + '.';
        await reload(folder);
        $('fileResult').scrollIntoView({ block: 'nearest' });
      });
      controls.append(button);
    }
    return controls;
  }

  for (const name of boxes) {
    const box = $(name);
    const list = box.querySelector('.letters');
    const uri = box.querySelector('code');
    uri.textContent = location.origin + '/api/' + name;
    const copy = box.querySelector('.copyUri');
    copy.onclick = task(async () => {
      await navigator.clipboard.writeText(uri.textContent);
      copy.textContent = 'Copied';
    });
    box.querySelector('.connect').onclick = task(async () => {
      const { url } = await request(name, 'connect');
      location.assign(url);
    });
    box.querySelector('.unlink').onclick = task(async () => {
      if (!confirm('Remove this mailbox from AEGIS? You can also revoke access in your provider’s app permissions.')) return;
      await request(name, 'disconnect');
      list.replaceChildren();
      await status(name);
      $('mailResult').textContent = 'Disconnected from AEGIS.';
    });
    async function loadFolder(folder) {
      list.replaceChildren();
      const { messages } = await request(name, 'inbox', { folder });
      const filing = name === 'gmail' && !box.querySelector('[data-folder]').hidden;
      if (filing) {
        const title = document.createElement('h4');
        title.textContent = folders[folder] + ' · ' + messages.length + (messages.length === 1 ? ' message' : ' messages');
        list.append(title);
      }
      if (!messages.length) list.append('No messages in ' + folders[folder] + '.');
      for (const message of messages) {
        const button = document.createElement('button');
        const info = document.createElement('small');
        const content = document.createElement('div');
        content.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        button.textContent = (message.unread ? '● ' : '') + (message.subject || '(No subject)');
        info.textContent = (message.from || 'Unknown sender') + ' · ' + new Date(message.at).toLocaleString();
        button.append(info);
        button.onclick = task(async () => {
          if (content.hidden) {
            const { text } = await request(name, 'open', { id: message.id, folder });
            if (filing) content.append(filingControls(message, folder, loadFolder));
            const body = document.createElement('article');
            body.textContent = text;
            content.append(body);
          } else content.replaceChildren();
          content.hidden = !content.hidden;
          button.setAttribute('aria-expanded', String(!content.hidden));
        });
        list.append(button, content);
      }
    }
    box.querySelector('.inbox').onclick = task(() => loadFolder('inbox'));
    for (const button of box.querySelectorAll('[data-folder]')) {
      button.onclick = task(() => loadFolder(button.dataset.folder));
    }
  }
  $('mailCheck').onclick = task(check);
  return async () => {
    if (result) {
      $('mailResult').textContent = outcomes[result[2]] || outcomes.failed;
      $(result[1]).scrollIntoView();
    }
    await check();
  };
}
