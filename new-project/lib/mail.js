// Mail credentials are used only here. Mailbox requests have fixed origins,
// GET-only methods and fixed resource paths. Never follow an email's URLs.
import { createHash, randomBytes } from 'node:crypto';
import { matches, privateSettings, seal, storage, unseal } from './private.js';
import { rawBody } from './voice.js';

const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const inbox = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages';
const graph = 'https://graph.microsoft.com/';
const googleScope = 'https://www.googleapis.com/auth/gmail.readonly';
const nonce = () => randomBytes(32).toString('base64url');
const options = () => ({ cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(9000) });
class MailError extends Error {}

function settings(name, config) {
  const google = name === 'gmail';
  const prefix = google ? 'GOOGLE' : 'MICROSOFT';
  const tenant = process.env.MICROSOFT_TENANT_ID?.trim() || 'common';
  if (!google && !/^[a-z0-9.-]+$/i.test(tenant)) throw new MailError('Check MICROSOFT_TENANT_ID in Vercel.');
  const ms = 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/';
  return {
    google, name, key: 'mail_' + name, cookie: '__Host-aegis-' + name,
    id: process.env[prefix + '_CLIENT_ID']?.trim(),
    secret: process.env[prefix + '_CLIENT_SECRET']?.trim(),
    redirect: config.origin + '/api/' + name,
    auth: google ? 'https://accounts.google.com/o/oauth2/v2/auth' : ms + 'authorize',
    token: google ? 'https://oauth2.googleapis.com/token' : ms + 'token',
    scope: google ? googleScope : graph + 'Mail.Read offline_access'
  };
}

function cookie(provider, value, age) {
  return provider.cookie + '=' + value + '; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + age;
}

function start(config, provider, revision, res) {
  const state = nonce();
  const verifier = nonce();
  const proof = seal(config, provider.cookie, {
    verifier, state, revision, expires: Date.now() + 600000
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
  const read = provider.google ? googleScope : 'Mail.Read';
  if (!scopes.includes(read) || scopes.some(s => s !== read && (provider.google || s !== 'offline_access'))) {
    throw new MailError('Unexpected permissions. Use a dedicated app with only read-only mail access.');
  }
  return tokens;
}

async function read(url, access) {
  const response = await fetch(url, {
    ...options(), method: 'GET', headers: { Authorization: 'Bearer ' + access,
      ...(url.startsWith(graph) && { Prefer: 'outlook.body-content-type="text"' }) }
  });
  if (!response.ok) {
    throw new MailError(response.status === 403 ? 'Read access denied. Check API permissions or ask your administrator.' :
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
  const tokens = await exchange(provider, {
    grant_type: 'authorization_code', code: params.get('code'),
    redirect_uri: provider.redirect, code_verifier: session.verifier
  });
  if (!tokens.refresh_token) return 'consent';
  // Prove mailbox access before replacing any working connection. Discard the result.
  await read(provider.google ? gmail + '/messages?labelIds=INBOX&maxResults=1&fields=messages(id)' :
    inbox + '?$select=id&$top=1', tokens.access_token);
  await store.put(provider.key, { refresh: tokens.refresh_token, client: provider.id }, prev.revision);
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

async function listInbox(provider, access) {
  if (!provider.google) {
    const { value } = await read(inbox +
      '?$select=id,from,subject,isRead,receivedDateTime&$top=10&$orderby=receivedDateTime%20desc', access);
    return value.map(msg => ({
      id: msg.id, from: msg.from?.emailAddress?.address, subject: msg.subject,
      at: Date.parse(msg.receivedDateTime), unread: !msg.isRead
    }));
  }
  const result = await read(gmail + '/messages?labelIds=INBOX&maxResults=10&fields=messages(id)', access);
  return Promise.all((result.messages || []).map(async ({ id }) => {
    const message = await read(gmail + '/messages/' + encodeURIComponent(id) +
      '?format=metadata&metadataHeaders=Subject&metadataHeaders=From', access);
    return gmailRow(message);
  }));
}

async function openMessage(provider, access, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_+=-]{1,1024}$/.test(id)) throw new MailError('Invalid message.');
  let text;
  if (provider.google) {
    const msg = await read(gmail + '/messages/' + encodeURIComponent(id) + '?format=full', access);
    if (!msg.labelIds?.includes('INBOX')) throw new MailError('Message no longer in inbox.');
    text = plain(msg.payload) || msg.snippet;
  } else {
    const msg = await read(inbox + '/' + encodeURIComponent(id) + '?$select=body,bodyPreview', access);
    text = msg.body?.contentType?.toLowerCase() === 'text' ? msg.body.content : msg.bodyPreview;
  }
  return { text: text?.length > 50000 ? text.slice(0, 50000) + '\n[Message shortened]' :
    text || 'No plain text available. Open the original in your mail app.' };
}

async function manage(config, provider, body, res) {
  const configured = Boolean(provider.id && provider.secret);
  const store = await storage(config);
  const { data, revision } = await store.get(provider.key);
  const linked = !!data?.refresh && configured && data.client === provider.id;
  if (body.action === 'status') return { configured, linked, saved: !!data?.refresh, redirect: provider.redirect };
  if (body.action === 'disconnect') {
    // Leave a revision marker to invalidate outstanding callbacks and refreshes.
    await store.put(provider.key, { disconnected: true }, revision);
    return { linked: false };
  }
  if (!configured) throw new MailError('Complete provider setup in Vercel first.');
  if (body.action === 'connect') return start(config, provider, revision, res);
  if (!linked || !['inbox', 'open'].includes(body.action)) throw new MailError('Connect your mailbox first.');
  const tokens = await exchange(provider, { grant_type: 'refresh_token', refresh_token: data.refresh });
  if (tokens.refresh_token && tokens.refresh_token !== data.refresh) {
    await store.put(provider.key, { ...data, refresh: tokens.refresh_token }, revision);
  }
  return body.action === 'inbox' ? { messages: await listInbox(provider, tokens.access_token) } :
    openMessage(provider, tokens.access_token, body.id);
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
      if (!raw || raw.length > 2048) return send(400, { error: 'Invalid request.' });
      return send(200, await manage(config, settings(name, config), JSON.parse(raw), res));
    } catch (error) {
      return send(502, { error: error instanceof MailError ? error.message :
        'Mail temporarily unavailable. Retry or check the connection settings.' });
    }
  };
}
