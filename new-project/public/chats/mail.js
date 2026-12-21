import { setupCleanup } from './cleanup.js';
const boxes = ['microsoft', 'gmail'];
const folders = { inbox: 'Inbox', review: 'Recommended to Delete', bills: 'Bills', personal: 'Personal',
  work: 'Work', flag: 'Looks personal', check: 'Check First', trash: 'Trash' };
const editable = ['review','bills','personal','work','flag'];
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
    if (!res.ok) {
      const message = value.error || 'Check the connection and try again.';
      if (name === 'gmail' && !action.startsWith('cleanup-') && !['status', 'check-gmail-reads', 'gmail-folders', 'gmail-folders-save'].includes(action)) {
        $('fileResult').textContent = message;
        $('fileResult').scrollIntoView({ block: 'nearest' });
      }
      throw new Error(message);
    }
    return value;
  }

  const clearCleanup = setupCleanup((action, data) => request('gmail', action, data), task, folders);

  function showFolderNames(data) {
    Object.assign(folders, data.names);
    for (const key of editable) {
      $('folder-' + key).value = folders[key];
      $('gmail').querySelector('[data-folder="' + key + '"]').textContent = folders[key];
    }
    $('workSenderDomains').value = data.workDomains.join(', ');
  }
  async function loadGmailFolders() {
    showFolderNames(await request('gmail', 'gmail-folders'));
    $('gmailFolderStatus').textContent = '';
  }
  $('editGmailFolders').onclick = task(async () => {
    await loadGmailFolders();
    $('gmailFolderEditor').hidden = false;
    $('folder-review').focus();
  });
  $('cancelGmailFolders').onclick = () => { $('gmailFolderEditor').hidden = true; };
  $('gmailFolderEditor').onsubmit = task(async () => {
    const names = Object.fromEntries(editable.map(key => [key, $('folder-' + key).value]));
    const workDomains = $('workSenderDomains').value;
    showFolderNames(await request('gmail', 'gmail-folders-save', { names, workDomains }));
    clearCleanup();
    $('gmailFolderEditor').hidden = true;
    $('gmailFolderStatus').textContent = 'Folder choices saved.';
  });

  async function status(name) {
    const box = $(name);
    const label = box.querySelector('p');
    label.textContent = 'Checking setup…';
    try {
      const { configured, linked, saved, redirect, filing, trash, error } = await request(name, 'status', { check: true });
      const available = linked && !error;
      box.querySelector('code').textContent = redirect;
      box.querySelector('.connect').hidden = name === 'gmail' && !configured;
      if (name === 'gmail') {
        clearCleanup(trash);
        $('inboxSort').hidden = !filing || !available;
        $('gmailFolderCard').hidden = !filing || !available;
        $('gmailFolderEditor').hidden = true;
        $('allMail').hidden = $('gmailSearch').hidden = !available;
        $('gmailBrowse').hidden = !available;
        $('checkGmailReads').hidden = !linked;
        $('gmailReadResults').hidden = true;
        $('gmailReadResults').replaceChildren();
        const connect = $('gmailConnectAction');
        connect.hidden = !configured || (available && filing);
        connect.textContent = error ? 'Reconnect Gmail' : linked ? 'Enable inbox sorting' : 'Connect Gmail for sorting';
        connect.dataset.action = trash ? 'connect-trash' : 'connect-filing';
        $('mailQuery').value = '';
        $('enableFiling').hidden = !configured;
        $('enableFiling').textContent = trash ? 'Switch to filing only' : filing ? 'Reconnect filing' : 'Enable filing';
        $('enableFiling').classList.toggle('primary', !filing);
        $('enableTrash').hidden = $('trashNotice').hidden = !configured;
        $('enableTrash').textContent = trash ? 'Reconnect Gmail Trash' : 'Enable Gmail Trash';
        for (const button of box.querySelectorAll('[data-folder]')) {
          button.hidden = !available || (button.dataset.folder === 'trash' ? !trash : !filing);
        }
        box.querySelector('.connect').textContent = filing ? 'Switch to read-only' :
          linked ? 'Reconnect read-only' : 'Connect read-only';
        box.querySelector('.letters').replaceChildren();
        $('fileResult').textContent = '';
        if (available && filing) {
          try { await loadGmailFolders(); }
          catch { $('gmailFolderStatus').textContent = 'Gmail labels could not be checked. See Gmail connection settings.'; }
        }
      } else {
        box.dataset.microsoftConfigured = String(configured);
        box.querySelector('.connect').textContent = linked ? 'Sign in with Microsoft again' : 'Sign in with Microsoft';
      }
      box.querySelector('.inbox').hidden = !available;
      box.querySelector('.unlink').hidden = !saved;
      if (!available) box.querySelector('.letters').replaceChildren();
      label.textContent = error || (trash ? 'Connected. Filing and Trash permissions are saved.' :
        filing ? 'Connected. Filing permissions are saved.' : linked ? 'Connected · Read only' :
        !configured ? 'Add the Vercel settings below to enable sign-in.' :
        saved ? 'App settings changed. Please reconnect.' : 'Ready to sign in.');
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
  $('enableTrash').onclick = task(async () => {
    const { url } = await request('gmail', 'connect-trash');
    location.assign(url);
  });
  $('checkGmailReads').onclick = task(async () => {
    const results = $('gmailReadResults');
    const row = detail => {
      const li = document.createElement('li');
      li.textContent = detail;
      return li;
    };
    results.hidden = false;
    results.replaceChildren(row('Checking Gmail read access…'));
    try {
      const { checks } = await request('gmail', 'check-gmail-reads');
      results.replaceChildren(...checks.map(({ label, status, detail }) =>
        row(label + ' · ' + status + (detail ? '. ' + detail : ''))));
    } catch (error) {
      results.replaceChildren(row(error.message));
    }
    results.append(row('This check makes no changes to Gmail.'));
  });
  $('gmailConnectAction').onclick = task(async () => {
    const { url } = await request('gmail', $('gmailConnectAction').dataset.action);
    location.assign(url);
  });

  function filingControls(message, folder, reload) {
    const controls = document.createElement('section');
    controls.className = 'filing';
    const destination = document.createElement('select');
    destination.setAttribute('aria-label', 'Destination');
    for (const [value, label] of Object.entries(folders)) {
      if (value !== folder && value !== 'trash') destination.add(new Option(label, value));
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
          ? folder === 'all' ? 'File in “' + folders[target] + '” and clear Inbox if applicable?' :
            'Move this message from “' + folders[folder] + '” to “' + folders[target] + '”?'
          : 'Add “' + folders[target] + '” and keep the current labels?';
        if (!confirm(prompt + '\n\n' + (message.subject || '(No subject)').slice(0, 100) +
          '\n\nAEGIS will create the label if needed. No mail will be deleted.')) return;
        $('fileResult').textContent = '';
        await request('gmail', 'file', { id: message.id, folder, destination: target, mode });
        clearCleanup();
        $('fileResult').textContent = (mode === 'move' ? 'Moved to ' : 'Added label ') + folders[target] + '. Verified in Gmail.';
        await reload(folder);
        $('fileResult').scrollIntoView({ block: 'nearest' });
      });
      controls.append(button);
    }
    return controls;
  }

  function trashControls(message, folder, reload) {
    const controls = document.createElement('section');
    controls.className = 'filing trashControls';
    const restoring = folder === 'trash';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = restoring ? 'Restore from Trash' : 'Move to Trash';
    if (!restoring) {
      const caution = document.createElement('small');
      caution.textContent = 'Caution. Gmail permanently deletes this message after 30 days in Trash.';
      controls.append(caution);
    }
    button.onclick = task(async () => {
      const result = $('fileResult');
      result.textContent = '';
      await request('gmail', restoring ? 'restore' : 'trash', { id: message.id, folder });
      clearCleanup();
      result.textContent = restoring ? 'Restored from Trash.' : 'Moved to Trash. Open Trash to restore it.';
      await reload();
      result.scrollIntoView({ block: 'nearest' });
    });
    controls.append(button);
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
      if (name === 'microsoft' && box.dataset.microsoftConfigured !== 'true') {
        $('microsoftMailSetup').open = true;
        $('microsoftMailSetup').scrollIntoView({ block: 'nearest' });
        return;
      }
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
    async function loadFolder(folder, query = '', pages = [undefined], previousTotal = null) {
      const google = name === 'gmail';
      const all = folder === 'all';
      const options = { folder, ...(all && { query }) };
      const pageToken = pages.at(-1);
      list.setAttribute('aria-busy', 'true');
      let page;
      try { page = await request(name, 'inbox', { ...options, pageToken }); }
      finally { list.removeAttribute('aria-busy'); }
      const { messages, next } = page;
      const filing = google && folder !== 'trash' && !box.querySelector('[data-folder="review"]').hidden;
      const trash = google && !box.querySelector('[data-folder="trash"]').hidden;
      const label = all ? (query ? 'Search results' : 'All mail') : folders[folder];
      list.replaceChildren();
      let pager;
      if (google) {
        $('mailQuery').value = query;
        const title = document.createElement('h4');
        title.setAttribute('role', 'status');
        let total = page.total ?? previousTotal ?? (!next && !pageToken ? messages.length : null);
        function showTitle() {
          title.textContent = label + (total === null ? '' :
            ' · ' + total.toLocaleString('en-US') + (total === 1 ? ' message' : ' messages'));
        }
        showTitle();
        list.append(title);
        if (query) {
          const summary = document.createElement('small');
          summary.textContent = query;
          list.append(summary);
        }
        const action = (text, handler) => {
          const button = document.createElement('button');
          button.textContent = text;
          button.type = 'button';
          button.onclick = task(handler);
          return button;
        };
        const tools = document.createElement('div');
        tools.className = 'mailTools row';
        if (total === null) {
          const count = action('Count matches', async () => {
            let token, found = 0, cancelled = false;
            const stop = document.createElement('button');
            stop.type = 'button';
            stop.textContent = 'Stop counting';
            stop.onclick = () => { cancelled = true; stop.textContent = 'Stopping…'; };
            tools.append(stop);
            try {
              do {
                title.textContent = label + ' · Counting… ' + found.toLocaleString('en-US') + ' so far';
                const chunk = await request(name, 'count', { ...options, pageToken: token });
                if (cancelled) return;
                found += chunk.count;
                token = chunk.next;
              } while (token);
              total = found;
              count.remove();
            } finally { stop.remove(); showTitle(); }
          });
          tools.append(count);
        }
        if (all && query) {
          const copySearch = action('Copy Gmail search', async () => {
            await navigator.clipboard.writeText(query + ' -in:drafts -in:spam -in:trash');
            copySearch.textContent = 'Search copied';
          });
          tools.append(copySearch);
        }
        list.append(tools);
        if (all && query) {
          const hint = document.createElement('small');
          hint.textContent = 'For bulk cleanup, paste the search into the same account in Gmail. Review all matches before moving anything to Trash. Gmail may group messages into conversations.';
          list.append(hint);
        }
        pager = () => {
          const row = document.createElement('div');
          row.className = 'mailTools row';
          const text = document.createElement('small');
          text.textContent = 'Page ' + pages.length + ' · ' + messages.length + ' shown';
          row.append(text);
          if (pageToken) row.append(action('Previous', () => loadFolder(folder, query, pages.slice(0, -1), total)));
          if (next) row.append(action('Next', () => loadFolder(folder, query, [...pages, next], total)));
          return row;
        };
        list.append(pager());
      }
      if (!messages.length && !next) list.append(query ? 'No matching mail.' : 'No messages in ' + label + '.');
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
            if (filing) content.append(filingControls(message, folder, target => loadFolder(target, target === 'all' ? query : '')));
            const body = document.createElement('article');
            body.textContent = text;
            content.append(body);
            if (trash) content.append(trashControls(message, folder, () => loadFolder(folder, query)));
          } else content.replaceChildren();
          content.hidden = !content.hidden;
          button.setAttribute('aria-expanded', String(!content.hidden));
        });
        list.append(button, content);
      }
      if (google && messages.length && (pageToken || next)) list.append(pager());
      list.scrollIntoView({ block: 'start' });
    }
    if (name === 'gmail') {
      $('allMail').onclick = task(() => loadFolder('all'));
      $('gmailSearch').onsubmit = task(() => loadFolder('all', $('mailQuery').value.trim()));
      $('oldPromos').onclick = task(() =>
        loadFolder('all', 'category:promotions older_than:6m -is:starred -is:important'));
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
