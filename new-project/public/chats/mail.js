const boxes = ['microsoft', 'gmail'];
const outcomes = {
  connected: 'Read access verified. Unlock to read your inbox.',
  expired: 'This sign-in expired or the connection changed. Start again from the dashboard.',
  denied: 'The provider did not approve access. Check account permissions or ask your administrator.',
  consent: 'The provider did not grant continuing access. Please reconnect.',
  scope: 'Unexpected permissions. Use a dedicated app with only read-only mail access.',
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
      const { configured, linked, saved, redirect } = await request(name, 'status');
      box.querySelector('code').textContent = redirect;
      box.querySelector('.connect').hidden = !configured;
      box.querySelector('.connect').textContent = linked ? 'Reconnect' :
        name === 'gmail' ? 'Connect Gmail' : 'Connect Microsoft 365';
      box.querySelector('.inbox').hidden = !linked;
      box.querySelector('.unlink').hidden = !saved;
      if (!linked) box.querySelector('.letters').replaceChildren();
      label.textContent = linked ? 'Connected · Read only' :
        !configured ? 'Add the Vercel settings below to enable sign-in.' :
        saved ? 'App settings changed. Please reconnect.' : 'Ready to sign in.';
    } catch (error) {
      label.textContent = error.message;
    }
  }

  async function check() {
    await Promise.all(boxes.map(status));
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
    box.querySelector('.inbox').onclick = task(async () => {
      list.replaceChildren();
      const { messages } = await request(name, 'inbox');
      if (!messages.length) list.textContent = 'Your inbox is empty.';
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
            const { text } = await request(name, 'open', { id: message.id });
            content.textContent = text;
          } else content.replaceChildren();
          content.hidden = !content.hidden;
          button.setAttribute('aria-expanded', String(!content.hidden));
        });
        list.append(button, content);
      }
    });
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
