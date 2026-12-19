// Mail credentials are used only here. Mailbox requests have fixed origins,
// fixed resource paths and explicit label operations. Never follow an email's URLs.
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { matches, privateSettings, seal, storage, unseal } from './private.js';
import { rawBody } from './voice.js';
import { triageGroup, triageHeaders, triageQueries } from './mail-triage.js';

const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const inbox = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages';
const graph = 'https://graph.microsoft.com/';
const googleScope = 'https://www.googleapis.com/auth/gmail.readonly';
const filingScope = ['messages.readonly', 'messages.modify', 'labels.readonly', 'labels.create']
  .map(s => 'https://www.googleapis.com/auth/gmail.' + s).join(' ');
const trashScope = filingScope + ' https://www.googleapis.com/auth/gmail.messages.delete';
export const folders = new Map([['inbox', 'Inbox'], ['review', 'Should Delete'], ['check', 'Check First'], ['bills', 'Bills Management']]);
const nonce = () => randomBytes(32).toString('base64url');
const options = () => ({ cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(9000) });
class MailError extends Error {}

function settings(name, config) {
  const calendar = name.startsWith('calendar-');
  const google = name === 'gmail' || name === 'calendar-google';
  const prefix = google ? 'GOOGLE' : 'MICROSOFT';
  const tenant = process.env.MICROSOFT_TENANT_ID?.trim() || 'common';
  if (!google && !/^[a-z0-9.-]+$/i.test(tenant)) throw new MailError('Check MICROSOFT_TENANT_ID in Vercel.');
  const ms = 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/';
  return {
    google, calendar, name, key: (calendar ? 'office_' : 'mail_') + name, cookie: '__Host-aegis-' + name,
    id: process.env[prefix + '_CLIENT_ID']?.trim(),
    secret: process.env[prefix + '_CLIENT_SECRET']?.trim(),
    redirect: config.origin + '/api/' + name,
    auth: google ? 'https://accounts.google.com/o/oauth2/v2/auth' : ms + 'authorize',
    token: google ? 'https://oauth2.googleapis.com/token' : ms + 'token',
    scope: calendar
      ? google ? 'https://www.googleapis.com/auth/calendar.events.owned https://www.googleapis.com/auth/contacts.readonly'
        : graph + 'Calendars.ReadWrite ' + graph + 'Contacts.Read offline_access'
      : google ? googleScope : graph + 'Mail.Read offline_access'
  };
}

function cookie(provider, value, age) {
  return provider.cookie + '=' + value + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + age;
}

function start(config, provider, revision, res) {
  const state = nonce();
  const verifier = nonce();
  const proof = seal(config, provider.cookie, {
    verifier, state, revision, filing: [filingScope, trashScope].includes(provider.scope),
    trash: provider.scope === trashScope, expires: Date.now() + 600000
  }).value;
  res.setHeader('Set-Cookie', cookie(provider, encodeURIComponent(proof), 600));
  const url = new URL(provider.auth);
  url.search = new URLSearchParams({
    client_id: provider.id, redirect_uri: provider.redirect, response_type: 'code',
    scope: provider.scope, state, code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    ...(provider.google ? { access_type: 'offline', prompt: 'select_account consent',
      include_granted_scopes: 'false' } : { prompt: 'select_account', response_mode: 'query' })
  });
  return { url: url.href };
}

async function exchange(provider, params) {
  const response = await fetch(provider.token, {
    ...options(), method: 'POST',
    body: new URLSearchParams({
      client_id: provider.id, client_secret: provider.secret,
      ...(!provider.google && { scope: provider.scope }), ...params
    })
  });
  const tokens = await response.json();
  if (!response.ok || !tokens.access_token || tokens.token_type?.toLowerCase() !== 'bearer') {
    throw new MailError(tokens.error === 'invalid_grant' ?
      'Sign in again. The provider declined or expired this connection.' :
      'Sign-in failed. Check the app credentials and provider consent settings.');
  }
  // OAuth may omit scope when identical to the request. Reject expanded grants.
  const scopes = (tokens.scope ?? provider.scope).trim().split(/\s+/)
    .map(s => provider.google ? s : s.replace(/^https:\/\/graph\.microsoft\.com\//i, ''));
  const expected = provider.scope.split(' ').map(s => s.replace(graph, '')).filter(s => s !== 'offline_access');
  if (!expected.every(s => scopes.includes(s)) ||
      scopes.some(s => !expected.includes(s) && (provider.google || s !== 'offline_access'))) {
    throw new MailError('Unexpected permissions. Reconnect with only the requested permissions.');
  }
  return tokens;
}

async function gmailReadError(url, response) {
  const { pathname, searchParams } = new URL(url);
  const action = pathname.endsWith('/messages') ? searchParams.has('q') ? 'searching the inbox' : 'listing messages' :
    /\/labels(?:\/|$)/.test(pathname) ? 'reading Gmail labels' :
      searchParams.get('format') === 'metadata' ? 'reading message headers' : 'opening a message';
  const body = await response.json().catch(() => ({}));
  const error = body?.error;
  // Use known Google error categories. The provider text can contain project
  // information or request details and must never be echoed to the browser.
  const reasons = [
    ...(Array.isArray(error?.details) ? error.details : []),
    ...(Array.isArray(error?.errors) ? error.errors : [])
  ].map(entry => typeof entry?.reason === 'string' ? entry.reason.toUpperCase().replace(/_/g, '') : '');
  const has = (...known) => known.some(reason => reasons.includes(reason));
  const status = response.status;
  const prefix = 'Gmail denied access while ' + action + ' (' + status + '). ';
  let guidance;
  if (status === 429 || has('RATELIMITEXCEEDED', 'USERRATELIMITEXCEEDED', 'QUOTAEXCEEDED', 'DAILYLIMITEXCEEDED')) {
    return new MailError('Gmail limited requests while ' + action + ' (' + status + '). Wait a minute before checking again.');
  }
  if (status === 401) guidance = 'The token was rejected. Reconnect Gmail from the dashboard.';
  else if (has('SERVICEDISABLED', 'ACCESSNOTCONFIGURED', 'APINOTACTIVATED')) {
    guidance = 'The Gmail API is disabled or unavailable for the Google Cloud project used by AEGIS.';
  } else if (has('DOMAINPOLICY', 'ADMINPOLICYENFORCED', 'ORGRESTRICTIONVIOLATION')) {
    guidance = 'Google reported an account policy restriction. A Workspace administrator can check whether AEGIS is allowed.';
  } else if (has('ACCESSTOKENSCOPEINSUFFICIENT','INSUFFICIENTPERMISSIONS','INSUFFICIENTAUTHENTICATIONSCOPES') ||
      (typeof error?.message === 'string' && /metadata scope.*(?:support|allow).*(?:['"]q['"]|search)|insufficient authentication scopes/i.test(error.message))) {
    guidance = 'Google reported insufficient permission for this operation. Reconnect with the requested Gmail permissions.';
  } else if (status === 400) return new MailError('Gmail rejected the request while ' + action + ' (400).');
  else if (status === 404) return new MailError('Gmail could not find the resource while ' + action + ' (404).');
  else if (status === 403) guidance = 'Google did not provide a recognized reason. Run Check Gmail access to see which reads work.';
  else return new MailError('Gmail could not finish ' + action + ' (' + status + '). Try again later.');
  return new MailError(prefix + guidance);
}

async function read(url, access) {
  const response = await fetch(url, {
    ...options(), method: 'GET', headers: { Authorization: 'Bearer ' + access,
      ...(url.startsWith(graph) && { Prefer: 'outlook.body-content-type="text"' }) }
  });
  if (!response.ok) {
    if (url.startsWith(gmail + '/')) throw await gmailReadError(url, response);
    throw new MailError(response.status === 403 ? 'Read access denied. Check API permissions or ask your administrator.' :
      response.status === 429 ? 'Gmail or Microsoft is limiting requests. Wait a minute and try again.' :
      response.status === 400 ? 'Check the search or start again from the first page.' :
      response.status === 404 ? 'Message or inbox unavailable. Refresh and check the selected mailbox.' :
      'Could not read mail. Retry later or reconnect.');
  }
  return response.json();
}

async function callback(config, provider, req, res) {
  if (!provider.id || !provider.secret) return 'failed';
  const url = new URL(req.url, config.origin);
  const params = url.searchParams;
  const entry = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(provider.cookie + '='));
  if (!entry || url.origin !== config.origin || url.pathname !== '/api/' + provider.name ||
      params.getAll('state').length !== 1) return 'expired';
  let session;
  try {
    session = unseal(config, provider.cookie, { value: decodeURIComponent(entry.slice(provider.cookie.length + 1)) });
  } catch { return 'expired'; }
  if (!matches(params.get('state'), session.state) || Date.now() >= session.expires) return 'expired';
  res.setHeader('Set-Cookie', cookie(provider, '', 0));
  if (params.has('error') || params.getAll('code').length !== 1 || !params.get('code')) return 'denied';
  const store = await storage(config);
  const prev = await store.get(provider.key);
  if (prev.revision !== session.revision) return 'expired';
  const filing = provider.google && session.filing === true;
  const trash = filing && session.trash === true;
  if (filing) provider.scope = trash ? trashScope : filingScope;
  const tokens = await exchange(provider, {
    grant_type: 'authorization_code', code: params.get('code'),
    redirect_uri: provider.redirect, code_verifier: session.verifier
  });
  if (!tokens.refresh_token) return 'consent';
  // Prove mailbox access before replacing any working connection. Discard the result.
  await read(provider.calendar ? provider.google
    ? 'https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1&fields=items(id)'
    : graph + 'v1.0/me/calendar/events?$select=id&$top=1'
    : provider.google ? gmail + '/messages?labelIds=INBOX&maxResults=1&fields=messages(id)' :
    inbox + '?$select=id&$top=1', tokens.access_token);
  await store.put(provider.key, { refresh: tokens.refresh_token, client: provider.id, filing, trash, link: nonce() }, prev.revision);
  return 'connected';
}

function plain(part) {
  if (!part || part.filename || part.body?.attachmentId) return '';
  if (part.mimeType === 'text/plain' && part.body?.data) {
    return Buffer.from(part.body.data, 'base64url').toString('utf8');
  }
  if (!part.mimeType?.startsWith('multipart/')) return '';
  return (part.parts || []).map(plain).filter(Boolean).join('\n');
}

function gmailRow(msg) {
  const header = name => msg.payload?.headers?.find(h => h.name.toLowerCase() === name)?.value;
  return { id: msg.id, from: header('from'), subject: header('subject'), at: Number(msg.internalDate),
    unread: msg.labelIds?.includes('UNREAD') };
}

// Resolve only the named user labels. Never pass a caller-supplied label ID to Google.
async function labelMap(access) {
  const ids = new Map([['inbox', 'INBOX']]);
  const { labels } = await read(gmail + '/labels?fields=labels(id,name,type)', access);
  for (const label of labels || []) {
    if (label.type !== 'user' || !validMessageId(label.id) || typeof label.name !== 'string') continue;
    for (const [folder, name] of folders) {
      if (folder !== 'inbox' && label.name.toLowerCase() === name.toLowerCase()) ids.set(folder, label.id);
    }
  }
  return ids;
}

async function gmailWrite(path, access, body) {
  const movingTrash = /\/(?:un)?trash$/.test(path);
  const response = await fetch(gmail + path, {
    ...options(), method: 'POST', headers: { Authorization: 'Bearer ' + access,
      ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    ...(body !== undefined && { body: JSON.stringify(body) })
  });
  if (response.status === 401 || response.status === 403) {
    if (movingTrash) throw new MailError('Gmail denied Trash access. Reconnect Gmail with Trash enabled.');
    throw new MailError('Gmail denied the filing change. Choose Reconnect filing and check the permissions Google requests.');
  }
  if (response.status === 429) {
    if (movingTrash) throw new MailError('Gmail is limiting Trash requests. Wait a minute and check Gmail.');
    throw new MailError('Gmail is limiting filing requests. Wait a minute, then preview the remaining inbox again.');
  }
  if (!response.ok) throw new MailError('Gmail did not confirm the change. Refresh the folder before trying again.');
  if (path === '/messages/batchModify') return; // Gmail returns an empty success response.
  return response.json();
}

function checkSource(msg, source) {
  // A read, archived message can have no labels at all.
  const labels = msg.labelIds ?? [];
  if (!source || (source !== 'all' && !labels.includes(source)) ||
      labels.some(label => ['SPAM', 'TRASH', 'DRAFT'].includes(label))) {
    throw new MailError('This message is no longer available in that folder. Refresh and try again.');
  }
}

async function ensureLabel(access, ids, destination) {
  let target = ids.get(destination);
  if (!target) {
    const name = folders.get(destination);
    const created = await gmailWrite('/labels', access, { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' });
    if (created.name !== name || created.type !== 'user' || !validMessageId(created.id)) {
      throw new MailError('Could not verify the new label. Refresh and try again.');
    }
    target = created.id;
  }
  return target;
}

const labelState = (access, id) => read(gmail + '/messages/' + encodeURIComponent(id) + '?format=metadata&fields=id,labelIds', access);

async function verifyFiling(access, ids, target, removed) {
  for (const wait of [0, 250, 800]) {
    if (wait) await delay(wait);
    const results = await Promise.all(ids.map(id => labelState(access, id)));
    if (results.every((msg, index) => msg.id === ids[index] && msg.labelIds?.includes(target) &&
        (!removed || !msg.labelIds.includes(removed)))) return;
  }
  throw new MailError('Gmail did not show the requested label change. Check the destination before retrying.');
}

async function fileMessage(access, id, folder, destination, mode, authorize = () => true) {
  if (!folders.has(destination) || destination === folder || !['move', 'label'].includes(mode) ||
      (mode === 'label' && destination === 'inbox')) throw new MailError('Choose a valid filing action.');
  const ids = await labelMap(access);
  const source = folder === 'all' ? 'all' : ids.get(folder);
  const path = '/messages/' + encodeURIComponent(id);
  const msg = await labelState(access, id);
  if (msg.id !== id) throw new MailError('Could not identify the selected message in Gmail.');
  checkSource(msg, source);
  if (!await authorize()) throw new MailError('Gmail filing authorization changed. Please list the messages again.');
  const target = await ensureLabel(access, ids, destination);
  const remove = mode === 'move' ? source === 'all' ? (target === 'INBOX' ? null : 'INBOX') : source : null;
  if (!msg.labelIds?.includes(target) || (remove && msg.labelIds?.includes(remove))) {
    if (!await authorize()) throw new MailError('Gmail filing authorization changed. Please list the messages again.');
    await gmailWrite(path + '/modify', access, { addLabelIds: [target], removeLabelIds: remove ? [remove] : [] });
  }
  await verifyFiling(access, [id], target, remove);
  return { filed: true };
}

const validMessageId = id => typeof id === 'string' && /^[A-Za-z0-9_+=-]{1,1024}$/.test(id);

async function moveTrash(access, id, folder, restore = false, authorized = () => true) {
  if (!validMessageId(id)) throw new MailError('Invalid message.');
  const source = restore ? 'TRASH' : folder === 'all' ? 'all' : folder === 'inbox' ? 'INBOX' : (await labelMap(access)).get(folder);
  const path = '/messages/' + encodeURIComponent(id);
  const msg = await read(gmail + path + '?format=metadata&fields=id,labelIds', access);
  if (msg.id !== id) throw new MailError('Could not verify the selected message.');
  if (restore) {
    if (!msg.labelIds?.includes('TRASH')) throw new MailError('This message is no longer in Trash.');
  } else checkSource(msg, source);
  if (!await authorized()) throw new MailError('Gmail inbox texts are off. No message moved.');
  const result = await gmailWrite(path + (restore ? '/untrash' : '/trash'), access);
  const labels = result.labelIds ?? [];
  if (result.id !== id || !Array.isArray(labels) || labels.includes('TRASH') === restore) {
    throw new MailError('Could not confirm the change. Check Gmail Trash before trying again.');
  }
  return { trashed: !restore };
}

// Keep the page token opaque. Only Google supplies the next token, never a URL.
async function messageIds(access, source, query, pageToken, limit) {
  const params = new URLSearchParams({
    maxResults: limit, fields: 'messages(id),nextPageToken', includeSpamTrash: String(source === 'TRASH')
  });
  if (source !== 'all') params.set('labelIds', source);
  if (source === 'all' || query) params.set('q', (query + ' -in:drafts').trim());
  if (pageToken) params.set('pageToken', pageToken);
  const page = await read(gmail + '/messages?' + params, access);
  const next = page.nextPageToken || null;
  if (next && next === pageToken) throw new MailError('Gmail could not advance. Refresh the folder.');
  return { ids: (page.messages || []).map(m => m.id), next };
}

function connection(data) {
  return data.link || createHash('sha256').update(data.refresh).digest('hex');
}

const triagePageSize = 25;
const triageMetadata = new URLSearchParams({
  format: 'metadata', fields: 'id,internalDate,labelIds,payload(headers)'
});
for (const header of triageHeaders) triageMetadata.append('metadataHeaders', header);

const readTriageMetadata = (access, id) =>
  read(gmail + '/messages/' + encodeURIComponent(id) + '?' + triageMetadata, access);

// Probe the exact read paths used by the preview, without changing any
// messages, reading bodies, or returning a message ID, sender or subject.
async function gmailReadChecks(access, filing) {
  async function check(label, run) {
    try { return { label, status: 'OK', value: await run() }; }
    catch (error) {
      return { label, status: 'Blocked', detail: error instanceof MailError ? error.message : 'The request did not finish.' };
    }
  }
  const results = await Promise.all([
    check('List Inbox', () => messageIds(access, 'INBOX', '', undefined, 1)),
    check('Search for messages needing attention', () => messageIds(access, 'INBOX', triageQueries.check, undefined, 1)),
    check('Search for old promotions', () => messageIds(access, 'INBOX', triageQueries.trash, undefined, 1)),
    ...(filing ? [check('Read Gmail labels', () => labelMap(access))] : [])
  ]);
  const sample = results.slice(0, 3).flatMap(result => result.value?.ids || [])[0];
  results.push(sample
    ? await check('Read message headers', () => readTriageMetadata(access, sample))
    : { label: 'Read message headers', status: 'Not tested', detail: 'No message was available from the checks above.' });
  return results.map(({ label, status, detail }) => ({ label, status, detail }));
}

async function triageCandidates(access, ids, group) {
  const candidates = [];
  for (let i = 0; i < ids.length; i += 5) {
    const messages = await Promise.all(ids.slice(i, i + 5).map(id => readTriageMetadata(access, id)));
    for (const msg of messages) {
      if (ids.slice(i, i + 5).includes(msg.id) && triageGroup(msg) === group) {
        const { id, subject, from } = gmailRow(msg);
        candidates.push({ id, subject: subject.slice(0, 180), from: from.slice(0, 160) });
      }
    }
  }
  return candidates;
}

async function cleanup(config, store, link, access, body, canTrash) {
  const { action, group, ids, ticket, pageToken } = body;
  const invalid = () => new MailError('This preview has expired or changed. Preview your inbox again.');
  if (!Object.hasOwn(triageQueries, group)) throw invalid();
  const scope = 'gmail-triage-v2/' + link + '/' + group;
  if (action === 'cleanup-scan') {
    if (pageToken !== undefined && (typeof pageToken !== 'string' || !pageToken || pageToken.length > 1024)) throw invalid();
    const page = await messageIds(access, 'INBOX', triageQueries[group], pageToken, triagePageSize);
    const matches = await triageCandidates(access, page.ids, group);
    const proof = seal(config, scope, { ids: matches.map(row => row.id), expires: Date.now() + 60 * 60000 });
    return { matches, ticket: proof.value, next: page.next, link };
  }
  if (group === 'trash' && !canTrash) throw new MailError('Enable Gmail Trash before moving these messages.');
  const max = group === 'trash' ? 5 : triagePageSize;
  if (!Array.isArray(ids) || !ids.length || ids.length > max || new Set(ids).size !== ids.length ||
      !ids.every(validMessageId) || typeof ticket !== 'string') throw invalid();
  let batch;
  try { batch = unseal(config, scope, { value: ticket }); } catch { throw invalid(); }
  if (Date.now() >= batch.expires || !ids.every(id => batch.ids.includes(id))) throw invalid();
  // Recheck the exact messages after review. New mail is never added to an
  // approved set. A message can stop qualifying when the owner changes it.
  const current = (await triageCandidates(access, ids, group)).map(row => row.id);
  const skipped = ids.length - current.length;
  if (!current.length) return { verified: 0, skipped, uncertain: 0 };
  if (!await sameGmailConnection(store, link, group === 'trash' ? 'trash' : 'filing')) throw invalid();
  if (group === 'check') {
    const target = await ensureLabel(access, await labelMap(access), 'check');
    await gmailWrite('/messages/batchModify', access, { ids: current, addLabelIds: [target] });
    try {
      await verifyFiling(access, current, target);
      return { verified: current.length, skipped, uncertain: 0 };
    } catch {
      return { verified: 0, skipped, uncertain: current.length };
    }
  }
  const outcomes = await Promise.allSettled(current.map(async id => {
    await gmailWrite('/messages/' + encodeURIComponent(id) + '/trash', access);
    await verifyFiling(access, [id], 'TRASH');
  }));
  const verified = outcomes.filter(outcome => outcome.status === 'fulfilled').length;
  return { verified, skipped, uncertain: current.length - verified };
}

// Count only on request. Gmail resultSizeEstimate can be far below the real
// total. Walk ID pages in bounded chunks, without fetching message contents.
async function countChunk(access, source, query, token) {
  let count = 0;
  const until = Date.now() + 7000;
  for (let i = 0; i < 10; i++) {
    const { ids, next } = await messageIds(access, source, query, token, 500);
    count += ids.length;
    token = next;
    if (!token || Date.now() >= until) break;
  }
  return { count, next: token };
}

async function gmailPage(access, folder, body) {
  const source = folder === 'all' ? 'all' : folder === 'inbox' ? 'INBOX' : folder === 'trash' ? 'TRASH' : (await labelMap(access)).get(folder);
  const query = (body.query || '').trim();
  if (body.action === 'count') {
    return source ? countChunk(access, source, query, body.pageToken) : { count: 0, next: null };
  }
  if (!source) return { messages: [], total: 0, next: null };
  // A missing label count must not block browsing with a message-only grant.
  const [page, label] = await Promise.all([
    messageIds(access, source, query, body.pageToken, 25),
    source === 'all' || body.pageToken ? null :
      read(gmail + '/labels/' + encodeURIComponent(source) + '?fields=messagesTotal', access).catch(() => null)
  ]);
  const total = Number.isSafeInteger(label?.messagesTotal) ? label.messagesTotal : null;
  const messages = [];
  // Stay below Gmail's concurrent request limits, even for a full page.
  for (let i = 0; i < page.ids.length; i += 5) {
    const rows = await Promise.all(page.ids.slice(i, i + 5).map(async id => {
      const message = await read(gmail + '/messages/' + encodeURIComponent(id) +
        '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,internalDate,labelIds,payload(headers)', access);
      return gmailRow(message);
    }));
    messages.push(...rows);
  }
  return { messages, next: page.next, total };
}

async function microsoftInbox(access) {
  const { value } = await read(inbox +
    '?$select=id,from,subject,isRead,receivedDateTime&$top=10&$orderby=receivedDateTime%20desc', access);
  return value.map(msg => ({
    id: msg.id, from: msg.from?.emailAddress?.address, subject: msg.subject,
    at: Date.parse(msg.receivedDateTime), unread: !msg.isRead
  }));
}

async function openMessage(provider, access, id, folder) {
  let text;
  if (provider.google) {
    const msg = await read(gmail + '/messages/' + encodeURIComponent(id) + '?format=full', access);
    if (folder === 'trash') {
      if (!msg.labelIds?.includes('TRASH')) throw new MailError('This message is no longer in Trash.');
    } else checkSource(msg, folder === 'all' ? 'all' : folder === 'inbox' ? 'INBOX' : (await labelMap(access)).get(folder));
    text = plain(msg.payload) || msg.snippet;
  } else {
    const msg = await read(inbox + '/' + encodeURIComponent(id) + '?$select=body,bodyPreview', access);
    text = msg.body?.contentType?.toLowerCase() === 'text' ? msg.body.content : msg.bodyPreview;
  }
  return { text: text?.length > 50000 ? text.slice(0, 50000) + '\n[Message shortened]' :
    text || 'No plain text available. Open the original in your mail app.' };
}

async function refreshAccess(store, provider, data, revision) {
  if (data.filing) provider.scope = data.trash ? trashScope : filingScope;
  const tokens = await exchange(provider, { grant_type: 'refresh_token', refresh_token: data.refresh });
  if (tokens.refresh_token && tokens.refresh_token !== data.refresh) {
    await store.put(provider.key, { ...data, ...(data.filing && { link: connection(data) }), refresh: tokens.refresh_token }, revision);
  }
  return tokens.access_token;
}

export async function officeConnection(config, store, name) {
  if (!['gmail', 'microsoft', 'calendar-google', 'calendar-microsoft'].includes(name)) throw new MailError('Choose an account.');
  const provider = settings(name, config);
  const { data, revision } = await store.get(provider.key);
  if (!data?.refresh || !provider.id || !provider.secret || data.client !== provider.id) {
    throw new MailError('Connect ' + (provider.calendar ? (provider.google ? 'Google Calendar' : 'Outlook Calendar') :
      provider.google ? 'Gmail' : 'Microsoft 365') + ' in the AEGIS dashboard first.');
  }
  return { provider, filing: data.filing === true, trash: data.filing === true && data.trash === true, link: connection(data),
    access: await refreshAccess(store, provider, data, revision) };
}

export async function smsInbox(config, store, name, { query = '', unread = false, folder = 'inbox' }) {
  const { provider, access, link, filing, trash } = await officeConnection(config, store, name);
  if (folder !== 'inbox' && (!provider.google || !filing || !folders.has(folder))) {
    throw new MailError('Connect Gmail with filing enabled to browse that folder.');
  }
  if (!provider.google) {
    const params = new URLSearchParams({
      $select: 'id,from,subject,isRead,receivedDateTime', $top: '5', $orderby: 'receivedDateTime desc'
    });
    const escaped = query.replaceAll("'", "''");
    const filters = [unread && 'isRead eq false',
      query && `(contains(subject,'${escaped}') or from/emailAddress/address eq '${escaped}')`].filter(Boolean);
    // Graph requires order-by properties to precede other filters.
    if (filters.length) params.set('$filter', "receivedDateTime ge 1970-01-01T00:00:00Z and " + filters.join(' and '));
    const { value } = await read(inbox + '?' + params, access);
    return { link, messages: value.map(msg => ({
      id: msg.id, from: msg.from?.emailAddress?.address, subject: msg.subject, unread: !msg.isRead
    })) };
  }
  const search = [unread && 'is:unread', query && '"' + query.replace(/["\\]/g, ' ') + '"'].filter(Boolean).join(' ');
  const source = folder === 'inbox' ? 'INBOX' : (await labelMap(access)).get(folder);
  if (!source) return { link, messages: [], filing, trash };
  const { ids } = await messageIds(access, source, search, undefined, 5);
  const messages = await Promise.all(ids.map(async id => gmailRow(await read(gmail + '/messages/' + encodeURIComponent(id) +
    '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,labelIds,payload(headers)', access))));
  return { link, messages, filing, trash };
}

export async function verifySmsMail(config, store, name) {
  const { provider, access, filing } = await officeConnection(config, store, name);
  if (provider.google) await messageIds(access, 'INBOX', '', undefined, 1);
  else await read(inbox + '?$select=id&$top=1', access);
  return { filing };
}

async function sameGmailConnection(store, expectedLink, permission) {
  const { data } = await store.get('mail_gmail');
  return data?.[permission] === true && data.refresh && connection(data) === expectedLink;
}

export async function fileSmsMessage(config, store, expectedLink, id, folder, destination, mode, authorized) {
  const { access, filing, link } = await officeConnection(config, store, 'gmail');
  if (!filing) throw new MailError('Enable Gmail filing in the dashboard first.');
  if (link !== expectedLink) throw new MailError('The Gmail connection changed. List your messages again.');
  return fileMessage(access, id, folder, destination, mode,
    async () => await sameGmailConnection(store, expectedLink, 'filing') && await authorized());
}

export async function trashInboxMessage(config, store, expectedLink, id, authorized, folder = 'inbox') {
  const { access, link, trash } = await officeConnection(config, store, 'gmail');
  if (!trash) throw new MailError('Enable Gmail Trash in the AEGIS dashboard first.');
  if (expectedLink !== link) throw new MailError('The Gmail connection changed. List your inbox again.');
  return moveTrash(access, id, folder, false,
    async () => await sameGmailConnection(store, expectedLink, 'trash') && await authorized());
}

export async function smsMessage(config, store, name, expectedLink, id, folder = 'inbox') {
  const { provider, access, link } = await officeConnection(config, store, name);
  if (expectedLink !== link) throw new MailError('The mailbox connection changed. List your inbox again.');
  return openMessage(provider, access, id, folder);
}

async function manage(config, provider, body, res) {
  const configured = Boolean(provider.id && provider.secret);
  const store = await storage(config);
  const { data, revision } = await store.get(provider.key);
  const linked = !!data?.refresh && configured && data.client === provider.id;
  const filing = provider.google && linked && data.filing === true;
  const trash = filing && data.trash === true;
  if (body.action === 'status') {
    let error;
    if (linked && !provider.calendar && body.check === true) {
      try {
        const access = await refreshAccess(store, provider, data, revision);
        if (provider.google) await messageIds(access, 'INBOX', '', undefined, 1);
        else await read(inbox + '?$select=id&$top=1', access);
      } catch (failure) {
        error = failure instanceof MailError ? failure.message : 'Could not verify live mailbox access.';
      }
    }
    return { configured, linked, filing, trash, error, saved: !!data?.refresh, redirect: provider.redirect };
  }
  if (body.action === 'check-gmail-reads' && provider.name === 'gmail') {
    if (!linked) throw new MailError('Connect Gmail before checking read access.');
    const access = await refreshAccess(store, provider, data, revision);
    return { checks: await gmailReadChecks(access, filing) };
  }
  if (body.action === 'disconnect') {
    // Leave a revision marker to invalidate outstanding callbacks and refreshes.
    await store.put(provider.key, { disconnected: true }, revision);
    return { linked: false };
  }
  if (!configured) throw new MailError('Complete provider setup in Vercel first.');
  if (body.action === 'connect') return start(config, provider, revision, res);
  if (provider.calendar) throw new MailError('Choose an available calendar connection action.');
  if (body.action === 'connect-filing' && provider.google) {
    return start(config, { ...provider, scope: filingScope }, revision, res);
  }
  if (body.action === 'connect-trash' && provider.google) {
    return start(config, { ...provider, scope: trashScope }, revision, res);
  }
  const cleaning = filing && ['cleanup-scan', 'cleanup-move'].includes(body.action);
  const listing = cleaning || body.action === 'inbox' || (body.action === 'count' && provider.google);
  const trashAction = ['trash', 'restore'].includes(body.action);
  if (!linked || (!listing && !trashAction && !['open', 'file'].includes(body.action))) throw new MailError('Connect your mailbox first.');
  const folder = body.folder ?? 'inbox';
  const all = provider.google && folder === 'all' && (body.action !== 'file' || filing);
  const trashFolder = trash && folder === 'trash' && ['inbox', 'count', 'open', 'restore'].includes(body.action);
  if (trashAction && (!trash || (body.action === 'restore') !== (folder === 'trash'))) {
    throw new MailError('Enable Gmail Trash and choose a message in the appropriate folder.');
  }
  if (!all && !trashFolder && (!folders.has(folder) || (!filing && (folder !== 'inbox' || body.action === 'file')))) {
    throw new MailError('Choose an available folder or enable Gmail filing.');
  }
  if (body.query !== undefined && (!listing || !all || typeof body.query !== 'string' || body.query.length > 300)) {
    throw new MailError('Search All mail using up to 300 characters.');
  }
  if (body.pageToken !== undefined && (!listing || !provider.google || typeof body.pageToken !== 'string' ||
      !body.pageToken.length || body.pageToken.length > 1024)) throw new MailError('Invalid page. Refresh the folder.');
  if (!listing && !validMessageId(body.id)) {
    throw new MailError('Invalid message.');
  }
  const access = await refreshAccess(store, provider, data, revision);
  if (trashAction) return moveTrash(access, body.id, folder, body.action === 'restore');
  if (cleaning) return cleanup(config, store, connection(data), access, body, trash);
  if (body.action === 'file') {
    return fileMessage(access, body.id, folder, body.destination, body.mode);
  }
  if (listing) return provider.google ? gmailPage(access, folder, body) :
    { messages: await microsoftInbox(access) };
  return openMessage(provider, access, body.id, folder);
}

export function mailHandler(name) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const config = privateSettings();
    if (!config || req.headers.host !== new URL(config.origin).host) return res.writeHead(403).end();
    const send = (status, value) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'GET') {
      let result = 'failed';
      try { result = await callback(config, settings(name, config), req, res); }
      catch (error) {
        if (error instanceof MailError && error.message.startsWith('Unexpected permissions')) result = 'scope';
      }
      return res.writeHead(303, { Location: '/chats/#mail-' + name + '-' + result }).end();
    }
    if (req.method !== 'POST' || req.headers.origin !== config.origin ||
        !matches(req.headers.authorization, 'Bearer ' + config.key)) return send(403, { error: 'Unlock AEGIS on the production domain.' });
    try {
      const raw = await rawBody(req);
      const body = raw && JSON.parse(raw);
      if (!body || raw.length > (body.action === 'cleanup-move' ? 60000 : 2048)) {
        return send(400, { error: 'Invalid request.' });
      }
      return send(200, await manage(config, settings(name, config), body, res));
    } catch (error) {
      return send(502, { error: error instanceof MailError ? error.message :
        'Mail temporarily unavailable. Retry or check the connection settings.' });
    }
  };
}
