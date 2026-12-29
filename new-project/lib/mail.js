// Mail credentials are used only here. Mailbox requests have fixed origins,
// fixed resource paths and explicit label operations. Never follow an email's URLs.
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { change, matches, privateSettings, seal, storage, unseal } from './private.js';
import { gmailCategory, gmailQuery, providerQuery } from './mail-search.js';
import { rawBody } from './voice.js';
import { senderAddress, shouldArchive, triageGroup, triageHeaders, triageQueries } from './mail-triage.js';

const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const allMicrosoft = 'https://graph.microsoft.com/v1.0/me/messages';
const inbox = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages';
const graph = 'https://graph.microsoft.com/';
const googleScope = 'https://www.googleapis.com/auth/gmail.readonly';
const filingScope = ['messages.readonly', 'messages.modify', 'labels.readonly', 'labels.create']
  .map(s => 'https://www.googleapis.com/auth/gmail.' + s).join(' ');
const trashScope = filingScope + ' https://www.googleapis.com/auth/gmail.messages.delete';
export const folders = new Map([['inbox', 'Inbox'], ['review', 'Should Delete'], ['check', 'Check First'], ['bills', 'Bills Management'], ['personal', 'Personal'], ['work', 'Work'], ['flag', 'Looks personal']]);
const nonce = () => randomBytes(32).toString('base64url');
const options = () => ({ cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(9000) });
export class MailError extends Error {}

async function responseObject(response, hint) {
  const data = await response.json().catch(() => null);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new MailError(hint);
  return data;
}
class ReadLimit extends MailError {}
class IncompleteRead extends MailError {}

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
  const tokens = await responseObject(response, 'The sign-in service returned an incomplete response. Try again shortly.');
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
    return new ReadLimit('Gmail limited requests while ' + action + ' (' + status + '). Wait a minute before checking again.');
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

async function read(url, access, retries = 0) {
  const response = await fetch(url, {
    ...options(), method: 'GET', headers: { Authorization: 'Bearer ' + access,
      ...(url.startsWith(graph) && { Prefer: 'outlook.body-content-type="text"' }) }
  });
  if ([502,503,504].includes(response.status) && !retries && !response.headers.has('Retry-After')) {
    await delay(300);
    return read(url, access, 1);
  }
  if (!response.ok) {
    if (url.startsWith(gmail + '/')) {
      const failure = await gmailReadError(url, response);
      // Only retry temporary throttling on GET. Never repeat a write or a permission denial.
      if (failure instanceof ReadLimit && retries < 2) {
        const retryAfter = Number(response.headers.get('Retry-After')) || 0;
        if (retryAfter <= 4) {
          await delay(Math.max(2 ** retries, retryAfter) * 1000 + Math.random() * 250);
          return read(url, access, retries + 1);
        }
      }
      throw failure;
    }
    throw new MailError(response.status === 403 ? 'Read access denied. Check API permissions or ask your administrator.' :
      response.status === 429 ? 'Gmail or Microsoft is limiting requests. Wait a minute and try again.' :
      response.status === 400 ? 'Check the search or start again from the first page.' :
      response.status === 404 ? 'Message or inbox unavailable. Refresh and check the selected mailbox.' :
      'Could not read mail. Retry later or reconnect.');
  }
  try {
    return await responseObject(response, 'The mail service returned an incomplete response. Try again shortly.');
  } catch (error) {
    if (!(error instanceof MailError)) throw error;
    if (retries) throw new IncompleteRead(error.message);
    // A partial response can omit every requested field on an empty page.
    // Retry the same list query with Gmail's full envelope, never a wider scope.
    const retry = new URL(url);
    if (url.startsWith(gmail + '/messages?')) retry.searchParams.delete('fields');
    return read(retry.href, access, 1);
  }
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

const editableFolders = ['review','bills','personal','work','flag'];
const folderAliases = { review: ['Recommended to Delete', 'Should Delete'], bills: ['Bills', 'Bills Management'] };

async function gmailFolderSettings(store) {
  return (await store.get('gmail_folder_settings')).data || { names: {}, workDomains: [] };
}

// Folder choices are names. Only Gmail-supplied IDs are used for writes.
async function gmailFolderIndex(access, settings = { names: {} }) {
  const { labels } = await read(gmail + '/labels?fields=labels(id,name,type)', access);
  const existing = new Map((labels || []).filter(label => label.type === 'user' &&
    validMessageId(label.id) && typeof label.name === 'string').map(label => [label.name.toLowerCase(), label]));
  const ids = new Map([['inbox', 'INBOX']]);
  const names = Object.fromEntries(folders);
  for (const [folder, fallback] of folders) {
    if (folder === 'inbox') continue;
    const choices = settings.names[folder] ? [settings.names[folder]] : folderAliases[folder] || [fallback];
    const found = choices.map(name => existing.get(name.toLowerCase())).find(Boolean);
    if (found) ids.set(folder, found.id);
    names[folder] = found?.name || choices[0];
  }
  return { ids, names };
}

async function labelMap(access, settings) {
  return (await gmailFolderIndex(access, settings)).ids;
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
    throw new MailError('Gmail is limiting filing requests. Wait a minute, then sort the remaining inbox again.');
  }
  if (!response.ok) throw new MailError('Gmail did not confirm the change. Refresh the folder before trying again.');
  if (path === '/messages/batchModify') return; // Gmail returns an empty success response.
  return responseObject(response, 'Gmail did not confirm the change. Check the folder before retrying.');
}

function checkSource(msg, source) {
  // A read, archived message can have no labels at all.
  const labels = msg.labelIds ?? [];
  if (!source || (source !== 'all' && !labels.includes(source)) ||
      labels.some(label => ['SPAM', 'TRASH', 'DRAFT'].includes(label))) {
    throw new MailError('This message is no longer available in that folder. Refresh and try again.');
  }
}

async function ensureLabel(access, ids, destination, names) {
  let target = ids.get(destination);
  if (!target) {
    const name = names?.[destination] || folders.get(destination);
    const created = await gmailWrite('/labels', access, {
      name, labelListVisibility: destination === 'flag' ? 'labelHide' : 'labelShow', messageListVisibility: 'show'
    });
    if (created.name !== name || created.type !== 'user' || !validMessageId(created.id)) {
      throw new MailError('Could not verify the new label. Refresh and try again.');
    }
    target = created.id;
  }
  return target;
}

const labelState = (access, id) => read(gmail + '/messages/' + encodeURIComponent(id) + '?format=metadata&fields=id,labelIds', access);

async function verifyFiling(access, ids, target, removed, retained) {
  for (const wait of [0, 250, 800]) {
    if (wait) await delay(wait);
    const results = [];
    for (let i = 0; i < ids.length; i += 5) {
      results.push(...await Promise.all(ids.slice(i, i + 5).map(id => labelState(access, id))));
    }
    if (results.every((msg, index) => msg.id === ids[index] && msg.labelIds?.includes(target) &&
        (!removed || !msg.labelIds.includes(removed)) && (!retained || msg.labelIds.includes(retained)))) return;
  }
  throw new MailError('Gmail did not show the requested label change. Check the destination before retrying.');
}

async function fileMessage(access, id, folder, destination, mode, authorize = () => true, settings) {
  if (!folders.has(destination) || destination === folder || !['move', 'label'].includes(mode) ||
      (mode === 'label' && destination === 'inbox')) throw new MailError('Choose a valid filing action.');
  const { ids, names } = await gmailFolderIndex(access, settings);
  const source = folder === 'all' ? 'all' : ids.get(folder);
  const path = '/messages/' + encodeURIComponent(id);
  const msg = await labelState(access, id);
  if (msg.id !== id) throw new MailError('Could not identify the selected message in Gmail.');
  checkSource(msg, source);
  if (!await authorize()) throw new MailError('Gmail filing authorization changed. Please list the messages again.');
  const target = await ensureLabel(access, ids, destination, names);
  const remove = mode === 'move' ? source === 'all' ? (target === 'INBOX' ? null : 'INBOX') : source : null;
  if (!msg.labelIds?.includes(target) || (remove && msg.labelIds?.includes(remove))) {
    if (!await authorize()) throw new MailError('Gmail filing authorization changed. Please list the messages again.');
    await gmailWrite(path + '/modify', access, { addLabelIds: [target], removeLabelIds: remove ? [remove] : [] });
  }
  await verifyFiling(access, [id], target, remove);
  return { filed: true, destination: names[destination] };
}

const validMessageId = id => typeof id === 'string' && /^[A-Za-z0-9_+=-]{1,1024}$/.test(id);

async function moveTrash(access, id, folder, restore = false, authorized = () => true, settings) {
  if (!validMessageId(id)) throw new MailError('Invalid message.');
  const source = restore ? 'TRASH' : folder === 'all' ? 'all' : folder === 'inbox' ? 'INBOX' : (await labelMap(access, settings)).get(folder);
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
    maxResults: limit, fields: 'messages(id),nextPageToken,resultSizeEstimate', includeSpamTrash: String(source === 'TRASH')
  });
  if (source !== 'all') params.set('labelIds', source);
  if (source === 'all' || query) params.set('q', (query + ' -in:drafts').trim());
  if (pageToken) params.set('pageToken', pageToken);
  const page = await read(gmail + '/messages?' + params, access);
  // A valid empty object (or zero estimate) differs from a missing HTTP body.
  // The estimate can be inaccurate. Never use it to stop pagination.
  if (page.error || (page.messages !== undefined && !Array.isArray(page.messages)) ||
      (page.nextPageToken != null && typeof page.nextPageToken !== 'string') ||
      (!page.messages?.length && !page.nextPageToken && page.resultSizeEstimate > 0)) {
    throw new IncompleteRead('Gmail returned incomplete search results. I couldn’t verify the matches.');
  }
  const next = page.nextPageToken || null;
  if (next && next === pageToken) throw new MailError('Gmail could not advance. Refresh the folder.');
  return { ids: (page.messages || []).map(m => m.id), next };
}

export function connection(data) {
  return data.link || createHash('sha256').update(data.refresh).digest('hex');
}

const triagePageSize = 25;
const triageMetadata = new URLSearchParams({
  format: 'metadata', fields: 'id,internalDate,labelIds,payload(headers)'
});
for (const header of triageHeaders) triageMetadata.append('metadataHeaders', header);

const readTriageMetadata = (access, id) =>
  read(gmail + '/messages/' + encodeURIComponent(id) + '?' + triageMetadata, access);

// Probe the exact read paths used by the sort, without changing any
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
    check('Search for bills', () => messageIds(access, 'INBOX', triageQueries.bills, undefined, 1)),
    check('Search for old promotions', () => messageIds(access, 'INBOX', triageQueries.review, undefined, 1)),
    ...(filing ? [check('Read Gmail labels', () => labelMap(access))] : [])
  ]);
  const sample = results.slice(0, 3).flatMap(result => result.value?.ids || [])[0];
  results.push(sample
    ? await check('Read message headers', () => readTriageMetadata(access, sample))
    : { label: 'Read message headers', status: 'Not tested', detail: 'No message was available from the checks above.' });
  return results.map(({ label, status, detail }) => ({ label, status, detail }));
}

async function triageCandidates(access, ids, group, settings, reviewLabel) {
  const candidates = [];
  for (let i = 0; i < ids.length; i += 5) {
    const chunk = ids.slice(i, i + 5);
    const messages = await Promise.all(chunk.map(id => readTriageMetadata(access, id)));
    for (const msg of messages) {
      if (!chunk.includes(msg.id)) continue;
      const labels = msg.labelIds || [];
      if (reviewLabel && (!labels.includes(reviewLabel) || labels.includes('INBOX'))) continue;
      const candidate = reviewLabel
        ? { ...msg, labelIds: [...labels.filter(label => label !== reviewLabel), 'INBOX'] }
        : msg;
      if (triageGroup(candidate, Date.now(), settings.workDomains) !== group) continue;
      // Protect recommendations the owner starred or marked important after sorting.
      if (reviewLabel && !shouldArchive(candidate, group)) continue;
      const { id, subject, from } = gmailRow(msg);
      candidates.push({ id, subject: subject.slice(0, 180), from: from.slice(0, 160),
        archive: shouldArchive(msg, group), sender: senderAddress(msg) });
    }
  }
  return candidates;
}

async function cleanup(config, store, link, access, body, canTrash) {
  const { action, group, ids, ticket, pageToken } = body;
  const invalid = () => new MailError('This sort has expired or changed. Start a new inbox sort.');
  if (!Object.hasOwn(triageQueries, group)) throw invalid();
  const settings = await gmailFolderSettings(store);
  const settingsHash = createHash('sha256').update(JSON.stringify(settings)).digest('hex');
  const scope = 'gmail-sort-v3/' + link + '/' + settingsHash + '/' + group;
  if (action === 'cleanup-scan') {
    if (pageToken !== undefined && (typeof pageToken !== 'string' || !pageToken || pageToken.length > 1024)) throw invalid();
    if (group === 'work' && !settings.workDomains.length) return { matches: [], next: null, link };
    const query = group === 'work'
      ? '-in:sent {' + settings.workDomains.map(domain => 'from:' + domain).join(' ') + '}'
      : triageQueries[group];
    const page = await messageIds(access, 'INBOX', query, pageToken, triagePageSize);
    const matches = await triageCandidates(access, page.ids, group, settings);
    const proof = seal(config, scope, { ids: matches.map(row => row.id), expires: Date.now() + 4 * 60 * 60000 });
    return { matches, ticket: proof.value, next: page.next, link };
  }
  const deleting = action === 'cleanup-delete';
  if (deleting && (!canTrash || group !== 'review')) throw new MailError('Enable Gmail Trash before deleting recommendations.');
  const max = deleting ? 5 : triagePageSize;
  if (!Array.isArray(ids) || !ids.length || ids.length > max || new Set(ids).size !== ids.length ||
      !ids.every(validMessageId) || typeof ticket !== 'string') throw invalid();
  let batch;
  try { batch = unseal(config, scope + (deleting ? '/delete' : ''), { value: ticket }); } catch { throw invalid(); }
  if (Date.now() >= batch.expires || !Array.isArray(batch.ids) || !ids.every(id => batch.ids.includes(id))) throw invalid();
  if (deleting && !validMessageId(batch.label)) throw invalid();

  const current = await triageCandidates(access, ids, group, settings, deleting ? batch.label : undefined);
  const receipt = { verified: 0, skipped: ids.length - current.length, uncertain: 0, archived: 0 };
  if (!current.length) return receipt;
  if (!await sameGmailConnection(store, link, deleting ? 'trash' : 'filing')) throw invalid();
  if (deleting) {
    const outcomes = await Promise.allSettled(current.map(async ({ id }) => {
      await gmailWrite('/messages/' + encodeURIComponent(id) + '/trash', access);
      await verifyFiling(access, [id], 'TRASH');
    }));
    receipt.verified = outcomes.filter(outcome => outcome.status === 'fulfilled').length;
    return { ...receipt, uncertain: current.length - receipt.verified };
  }
  const { ids: labelIds, names } = await gmailFolderIndex(access, settings);
  const target = await ensureLabel(access, labelIds, group, names);
  const verified = [];
  for (const archive of [false, true]) {
    const rows = current.filter(row => row.archive === archive);
    if (!rows.length) continue;
    const messageIds = rows.map(row => row.id);
    try {
      await gmailWrite('/messages/batchModify', access, {
        ids: messageIds, addLabelIds: [target], ...(archive && { removeLabelIds: ['INBOX'] })
      });
      await verifyFiling(access, messageIds, target, archive ? 'INBOX' : undefined, archive ? undefined : 'INBOX');
      verified.push(...rows);
      receipt.verified += rows.length;
      if (archive) receipt.archived += rows.length;
    } catch (error) {
      receipt.uncertain = current.length - verified.length;
      receipt.detail = error instanceof MailError ? error.message : 'Check the Gmail label before retrying.';
      break;
    }
  }
  if (group === 'review' && verified.length) {
    receipt.recommendations = verified.map(({ id, subject, sender }) => ({ id, subject, sender }));
    receipt.deleteTicket = seal(config, scope + '/delete', {
      ids: verified.map(row => row.id), label: target, expires: Date.now() + 60 * 60000
    }).value;
  }
  return receipt;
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

async function gmailPage(access, folder, body, settings) {
  const source = folder === 'all' ? 'all' : folder === 'inbox' ? 'INBOX' : folder === 'trash' ? 'TRASH' : (await labelMap(access, settings)).get(folder);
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

// MIME filenames are evidence about the envelope only. Never request a file,
// decode attachment data or treat inline signature images as documents.
function attachmentNames(part, names = new Set()) {
  if (!part || names.size >= 5) return [...names];
  const header = name => part.headers?.find(h => h.name?.toLowerCase() === name)?.value || '';
  const disposition = header('content-disposition');
  if (part.filename) {
    if (!/^inline\b/i.test(disposition) && (!header('content-id') || /^attachment\b/i.test(disposition))) {
      const name = part.filename.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ')
        .replace(/https?:\/\/\S+/gi,'[link omitted]').replace(/\s+/g,' ').trim().slice(0,120);
      if (name) names.add(name);
    }
  } else if (part.mimeType?.startsWith('multipart/')) {
    for (const child of part.parts || []) attachmentNames(child, names);
  }
  return [...names];
}

async function openMessage(provider, access, id, folder, settings, evidence = false) {
  let text;
  if (provider.google) {
    const msg = await read(gmail + '/messages/' + encodeURIComponent(id) + '?format=full', access);
    if (folder === 'trash') {
      if (!msg.labelIds?.includes('TRASH')) throw new MailError('This message is no longer in Trash.');
    } else checkSource(msg, folder === 'all' ? 'all' : folder === 'inbox' ? 'INBOX' : (await labelMap(access, settings)).get(folder));
    if (evidence && msg.id !== id) throw new MailError('Gmail returned a different message.');
    text = plain(msg.payload).trim() || (evidence && alertText(msg.payload).trim()) || msg.snippet;
    if (evidence) {
      const files = attachmentNames(msg.payload);
      if (!text?.trim() && !files.length) throw new MailError('No readable message text.');
      return { text:text || '', files, at:Number(msg.internalDate) };
    }
  } else {
    const msg = await read((folder === 'all' ? allMicrosoft : inbox) + '/' + encodeURIComponent(id) +
      '?$select=body,bodyPreview,isDraft', access);
    if (msg.isDraft) throw new MailError('Open drafts in your mail app.');
    text = msg.body?.contentType?.toLowerCase() === 'text' ? msg.body.content : msg.bodyPreview;
  }
  return { text: text?.length > 50000 ? text.slice(0, 50000) + '\n[Message shortened]' :
    text || 'No plain text available. Open the original in your mail app.' };
}

async function refreshAccess(store, provider, data, revision) {
  if (data.filing) provider.scope = data.trash ? trashScope : filingScope;
  const tokens = await exchange(provider, { grant_type: 'refresh_token', refresh_token: data.refresh });
  if (tokens.refresh_token && tokens.refresh_token !== data.refresh) {
    await store.put(provider.key, { ...data, link: connection(data), refresh: tokens.refresh_token }, revision);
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

// Use each provider's index instead of downloading the mailbox. Continuations
// are private, bound to the original connection and never supplied by SMS.
export async function smsSearch(config, store, name, spec, limit, cursor) {
  const { provider, access, link } = await officeConnection(config, store, name);
  if (cursor && cursor.link !== link) throw new MailError('The mailbox changed. Start a new search.');
  const { terms, unread, folder } = spec;
  async function page(broad) {
    const next = token => token ? { link, broad, token } : undefined;
    if (provider.google) {
      let found;
      try {
        const filter = gmailQuery(spec, broad);
        found = await messageIds(access, folder === 'all' ? 'all' : 'INBOX', filter, cursor?.token, limit);
      } catch (error) {
        if (!(error instanceof IncompleteRead)) throw error;
        const stage = broad ? 'No exact matches. The broader search' : 'The search';
        throw new MailError(stage + ' returned an incomplete response. I couldn’t verify the results.');
      }
      const { ids, next: token } = found;
      const headers = await Promise.allSettled(ids.map(async id => {
        if (!validMessageId(id)) throw new MailError('Gmail returned an invalid message reference.');
        const msg = await read(gmail + '/messages/' + encodeURIComponent(id) +
          '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,labelIds,payload(headers)', access);
        if (msg.id !== id) throw new MailError('Gmail could not verify the selected message.');
        checkSource(msg, folder === 'all' ? 'all' : 'INBOX');
        const row = gmailRow(msg);
        if (!spec.senders?.length) return row;
        // Inspect the original From header before SMS truncation. A display
        // name or a substring match is not proof of a matching mailbox.
        const email = senderAddress(msg);
        if (!email) throw new MailError('Gmail did not return a usable sender.');
        const exactSender = spec.senders.includes(email);
        if (!exactSender && !(spec.alternative && spec.terms)) return null;
        return { ...row, exactSender };
      }));
      // One inaccessible message must not erase other matches. Keep unreadable
      // references out of the numbered list used by subsequent filing commands.
      const messages = headers.filter(item => item.status === 'fulfilled' && item.value).map(item => item.value);
      const missingHeaders = headers.filter(item => item.status === 'rejected').length;
      return { messages, missingHeaders, next: next(token), broad, link,
        headerError:headers.find(h => h.status === 'rejected')?.reason };
    }
    const query = providerQuery(terms, false, unread, broad);
    const base = folder === 'all' ? allMicrosoft : inbox;
    const params = new URLSearchParams({
      $select: 'id,from,subject,isRead,isDraft', $top: String(limit), $search: '"' + query + '"'
    });
    // Only accept paging parameters from Graph. Never follow redirected URLs.
    const result = await read(base + '?' + (cursor?.token || params), access);
    if (!Array.isArray(result.value)) throw new MailError('Microsoft returned an incomplete search result.');
    const messages = result.value.filter(msg => !msg.isDraft).map(msg => {
      if (!validMessageId(msg.id)) throw new MailError('Microsoft returned an invalid message reference.');
      return { id: msg.id, from: msg.from?.emailAddress?.address, subject: msg.subject, unread: !msg.isRead };
    });
    const token = result['@odata.nextLink'] && new URL(result['@odata.nextLink']).search.slice(1);
    if (token && (token === cursor?.token || token.length > 2048)) throw new MailError('Narrow the search to get more results.');
    return { messages, next: next(token), broad, link };
  }
  const result = await page(cursor?.broad || false);
  if (!cursor && !result.messages.length && !result.missingHeaders && !result.next && terms?.extra?.length && !spec.senders?.length && !spec.period && !spec.files) return page(true);
  return result;
}

export async function smsInbox(config, store, name, { query = '', unread = false, folder = 'inbox', gmailView = 'primary' }, cursor) {
  const { provider, access, link, filing, trash } = await officeConnection(config, store, name);
  if (cursor && cursor.link !== link) throw new MailError('The mailbox changed. Start a new search.');
  const custom = folder !== 'inbox' && !(provider.google && folder === 'all');
  if (custom && (!provider.google || !filing || !folders.has(folder))) {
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
  const search = [!custom && gmailCategory(gmailView), unread && 'is:unread', query && '"' + query.replace(/["\\]/g, ' ') + '"'].filter(Boolean).join(' ');
  const index = custom ? await gmailFolderIndex(access, await gmailFolderSettings(store)) : null;
  const source = index ? index.ids.get(folder) : folder === 'all' ? 'all' : 'INBOX';
  const folderName = index?.names[folder];
  if (!source) return { link, messages: [], filing, trash, folderName };
  const { ids, next } = await messageIds(access, source, search, cursor?.token, 5);
  const messages = await Promise.all(ids.map(async id => gmailRow(await read(gmail + '/messages/' + encodeURIComponent(id) +
    '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,labelIds,payload(headers)', access))));
  return { link, messages, filing, trash, folderName, next:next ? { link, token:next } : undefined };
}

// Construct only Gmail-owned links from verified provider metadata. Never
// accept a URL from an email body, sender, model output or incoming text.
export async function gmailLocator(config, store, row, folder) {
  const {access,link} = await officeConnection(config,store,'gmail');
  if (link !== row.link || row.name !== 'gmail' || !validMessageId(row.id)) {
    throw new MailError('The Gmail selection changed. Please list the messages again.');
  }
  const message = await read(gmail + '/messages/' + encodeURIComponent(row.id) +
    '?format=metadata&metadataHeaders=Message-ID&fields=id,threadId,labelIds,payload(headers)',access);
  if (message.id !== row.id) throw new MailError('Gmail could not verify that message.');
  checkSource(message,folder === 'all' ? 'all' : 'INBOX');
  const thread = message.threadId;
  const id = message.payload?.headers?.find(h=>h.name?.toLowerCase()==='message-id')?.value?.trim();
  const parts = [];
  if (typeof thread === 'string' && /^[a-f0-9]{8,32}$/i.test(thread)) {
    parts.push('Open in Gmail\nhttps://mail.google.com/mail/u/0/#all/' + thread);
  }
  if (id && /^<[a-z0-9._+-]{1,160}@[a-z0-9.-]{1,100}>$/i.test(id)) {
    parts.push('Gmail search\nrfc822msgid:' + id.slice(1,-1));
  }
  return parts.join('\n') || 'Gmail didn’t return a usable link or message ID. I can still read the email here.';
}

export async function verifySmsMail(config, store, name) {
  const { provider, access, filing } = await officeConnection(config, store, name);
  // Exercise message retrieval without returning the body, sender or subject.
  if (provider.google) {
    const { ids } = await messageIds(access, 'INBOX', '', undefined, 1);
    if (!ids.length) return { filing, empty: true };
    const sample = await read(gmail + '/messages/' + encodeURIComponent(ids[0]) + '?format=full&fields=id', access);
    if (sample.id !== ids[0]) throw new MailError('Gmail could not verify message access.');
  } else {
    const { value } = await read(inbox + '?$select=id&$top=1', access);
    if (!value.length) return { filing, empty: true };
    const sample = await read(inbox + '/' + encodeURIComponent(value[0].id) + '?$select=id', access);
    if (sample.id !== value[0].id) throw new MailError('Microsoft could not verify message access.');
  }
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
    async () => await sameGmailConnection(store, expectedLink, 'filing') && await authorized(), await gmailFolderSettings(store));
}

export async function trashInboxMessage(config, store, expectedLink, id, authorized, folder = 'inbox') {
  const { access, link, trash } = await officeConnection(config, store, 'gmail');
  if (!trash) throw new MailError('Enable Gmail Trash in the AEGIS dashboard first.');
  if (expectedLink !== link) throw new MailError('The Gmail connection changed. List your inbox again.');
  return moveTrash(access, id, folder, false,
    async () => await sameGmailConnection(store, expectedLink, 'trash') && await authorized(), await gmailFolderSettings(store));
}

export async function smsMessage(config, store, name, expectedLink, id, folder = 'inbox') {
  const { provider, access, link } = await officeConnection(config, store, name);
  if (expectedLink !== link) throw new MailError('The mailbox connection changed. List your inbox again.');
  return openMessage(provider, access, id, folder, provider.google ? await gmailFolderSettings(store) : undefined);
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
  if (provider.name === 'gmail' && ['gmail-folders','gmail-folders-save'].includes(body.action)) {
    if (!filing) throw new MailError('Connect Gmail filing before editing folders.');
    const access = await refreshAccess(store, provider, data, revision);
    const current = await gmailFolderSettings(store);
    if (body.action === 'gmail-folders') {
      const { names } = await gmailFolderIndex(access, current);
      return { names, workDomains: current.workDomains };
    }
    const names = Object.fromEntries(editableFolders.map(key => [key, typeof body.names?.[key] === 'string' ? body.names[key].trim() : '']));
    const reserved = /^(?:inbox|spam|trash|sent|drafts?|all|all mail|important|starred|unread|check first|category_.+)$/i;
    if (Object.values(names).some(value => !value || value.length > 100 || /[\p{Cc}\p{Cf}]/u.test(value) || reserved.test(value)) ||
        new Set(Object.values(names).map(value => value.toLowerCase())).size !== editableFolders.length) {
      throw new MailError('Enter a different Gmail label name for each folder. Gmail system labels are reserved.');
    }
    if (typeof body.workDomains !== 'string' || body.workDomains.length > 500) throw new MailError('Enter the work email domains, such as example.com.');
    const workDomains = [...new Set(body.workDomains.toLowerCase().split(/[,\s]+/).filter(Boolean))];
    if (workDomains.some(domain => !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))) {
      throw new MailError('Enter valid work email domains, such as example.com.');
    }
    if (!await sameGmailConnection(store, connection(data), 'filing')) throw new MailError('The Gmail connection changed. Open Folders again.');
    const saved = await change(store, 'gmail_folder_settings', () => ({ names, workDomains }));
    return { names: (await gmailFolderIndex(access, saved)).names, workDomains };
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
  const cleaning = filing && ['cleanup-scan', 'cleanup-move', 'cleanup-delete'].includes(body.action);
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
  if (cleaning) return cleanup(config, store, connection(data), access, body, trash);
  const settings = provider.google ? await gmailFolderSettings(store) : undefined;
  if (trashAction) return moveTrash(access, body.id, folder, body.action === 'restore', undefined, settings);
  if (body.action === 'file') {
    return fileMessage(access, body.id, folder, body.destination, body.mode, undefined, settings);
  }
  if (listing) return provider.google ? gmailPage(access, folder, body, settings) :
    { messages: await microsoftInbox(access) };
  return openMessage(provider, access, body.id, folder, settings);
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
      if (!body || raw.length > (['cleanup-move', 'cleanup-delete'].includes(body.action) ? 60000 : 4096)) {
        return send(400, { error: 'Invalid request.' });
      }
      return send(200, await manage(config, settings(name, config), body, res));
    } catch (error) {
      return send(502, { error: error instanceof MailError ? error.message :
        'Mail temporarily unavailable. Retry or check the connection settings.' });
    }
  };
}

// Reuse one access grant for the page. Concurrent refreshes can invalidate
// each other, and a single missing message must not discard the whole page.
export async function gmailEvidence(config, store, rows, folder) {
  const { provider, access, link } = await officeConnection(config, store, 'gmail');
  if (rows.some(row => row.link !== link || row.name !== 'gmail')) throw new MailError('The mailbox changed. Start a new search.');
  const settings = await gmailFolderSettings(store);
  return Promise.allSettled(rows.map(row => openMessage(provider, access, row.id, folder, settings, true)));
}

// The watch worker uses the same authenticated read path as inbox checks.
// Gmail searches All Mail server-side. Recheck the actual message before notifying.
function alertText(part) {
  if (!part || part.filename || part.body?.attachmentId) return '';
  if (part.mimeType === 'text/plain') return plain(part);
  if (part.mimeType === 'text/html') {
    return Buffer.from(part.body?.data || '', 'base64url').toString('utf8')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      // Keep quoted case IDs searchable, but mark the boundary before stripping HTML.
      .replace(/<blockquote\b[^>]*>|<div\b[^>]*\bclass\s*=\s*["'][^"']*\bgmail_quote\b[^"']*["'][^>]*>/gi, '\n> ')
      .replace(/<br\b[^>]*>|<\/(?:div|p|tr)>/gi, '\n').replace(/<[^>]*>/g, ' ')
      .replace(/&(?:nbsp|#160);/gi, ' ').replace(/&(?:rsquo|apos|#39|#8217|#x2019);/gi, "'")
      .replace(/&gt;/gi, '>').replace(/&amp;/gi, '&');
  }
  return part.mimeType?.startsWith('multipart/') ? (part.parts || []).map(alertText).join('\n') : '';
}

export async function gmailAlertPage(access, query, cursor, probe = false, skipped = []) {
  const { ids, next } = await messageIds(access, 'all', query, cursor, probe ? 1 : 6);
  if (probe) return;
  if (next?.length > 512 || !ids.every(validMessageId)) throw new MailError('Invalid Gmail page.');
  // Message contents are immutable. Avoid downloading the same receipts every five minutes.
  const digest = id => createHash('sha256').update(id).digest('base64url').slice(0,20);
  const pending = ids.filter(id => !skipped.includes(digest(id)));
  const rows = await Promise.all(pending.map(async id => {
    const msg = await read(gmail + '/messages/' + encodeURIComponent(id) + '?format=full', access);
    const row = gmailRow(msg);
    if (msg.id !== id || !Number.isSafeInteger(row.at) || !Array.isArray(msg.labelIds) ||
        !Array.isArray(msg.payload?.headers)) throw new MailError('Incomplete Gmail message.');
    if (msg.labelIds.some(l => ['SENT','DRAFT','SPAM','TRASH'].includes(l))) return null;
    const header = name => msg.payload.headers.find(h => h.name.toLowerCase() === name)?.value || '';
    if (/\bdmarc=fail\b/i.test(header('authentication-results'))) return null;
    return { at:row.at, sender:senderAddress(msg), subject:row.subject || '',
      auto:/auto-replied/i.test(header('auto-submitted')) || !!header('x-autoreply'),
      text:alertText(msg.payload).trim() || msg.snippet || '' };
  }));
  return { rows:rows.filter(Boolean), next, skipped:[...skipped,...pending.map(digest)].slice(-12) };
}
