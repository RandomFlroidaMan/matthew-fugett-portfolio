import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import gmail from '../api/gmail.js';
import microsoft from '../api/microsoft.js';

const origin = 'https://mail.example.org';
const google = 'https://www.googleapis.com/auth/gmail.readonly';
const env = {
  VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'mail.example.org',
  AEGIS_ACCESS_KEY: randomBytes(24).toString('hex'), TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32),
  TWILIO_AUTH_TOKEN: randomBytes(16).toString('hex'), TWILIO_NUMBER: '+12025550101',
  AEGIS_CALLERS: '+12025550102', GOOGLE_CLIENT_ID: 'google-client', MICROSOFT_CLIENT_ID: 'org-client',
  MICROSOFT_TENANT_ID: 'sample-org', GOOGLE_CLIENT_SECRET: 'google-secret', MICROSOFT_CLIENT_SECRET: 'org-secret'
};
async function setup(t) {
  Object.assign(process.env, env);
  const server = createServer((req, res) => {
    req.headers.host = 'mail.example.org';
    return (req.url.startsWith('/api/gmail') ? gmail : microsoft)(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const local = globalThis.fetch;
  const api = 'http://127.0.0.1:' + server.address().port + '/api/';
  const docs = new Map(), calls = [], tokens = [];
  const flags = {};
  t.mock.method(globalThis, 'fetch', async (uri, opts) => {
    const url = new URL(uri);
    assert.equal(opts.redirect, 'error');
    if (url.hostname === 'sync.twilio.com') {
      if (url.pathname === '/v1/Services') return Response.json({
        services: [{ unique_name: 'default', sid: 'IS' + 'b'.repeat(32) }], meta: { key: 'services' }
      });
      const key = opts.body?.get('UniqueName') || url.pathname.split('/').at(-1);
      const doc = docs.get(key);
      if (opts.method === 'get') return doc ? Response.json(doc) : Response.json({ code: 20404 }, { status: 404 });
      if (doc) assert.equal(opts.headers['If-Match'], doc.revision);
      const data = JSON.parse(opts.body.get('Data'));
      const saved = { data, revision: String(Number(doc?.revision || 0) + 1) };
      docs.set(key, saved);
      return Response.json(saved);
    }
    if (['oauth2.googleapis.com', 'login.microsoftonline.com'].includes(url.hostname)) {
      assert.equal(opts.method, 'POST');
      tokens.push(Object.fromEntries(opts.body));
      return Response.json({ access_token: 'test-access', refresh_token: 'test-refresh-' + tokens.length,
        token_type: 'Bearer', scope: flags.scope || (url.hostname === 'oauth2.googleapis.com' ? google : 'Mail.Read') });
    }
    calls.push({ url, method: opts.method });
    assert.equal(opts.headers.Authorization, 'Bearer test-access');
    if (flags.denied) return Response.json({ error: 'private detail' }, { status: 403 });
    if (url.hostname === 'graph.microsoft.com') {
      if (url.pathname.endsWith('/A1')) return Response.json({ body: { contentType: 'text', content: 'Work note' } });
      return Response.json({ value: [{ id: 'A1', from: { emailAddress: { address: 'work@example.org' } },
        isRead: false, subject: 'Order', receivedDateTime: '2026-10-01T12:00Z' }] });
    }
    assert.equal(url.hostname, 'gmail.googleapis.com');
    if (url.pathname.endsWith('/messages')) return Response.json({ messages: [{ id: 'ab1' }] });
    return Response.json({ id: 'ab1', labelIds: ['UNREAD', 'INBOX'], internalDate: '1700000000000',
      payload: { mimeType: 'multipart/alternative', headers: [{ name: 'subject', value: 'Hello' }], parts: [
        { mimeType: 'text/html', body: { data: Buffer.from('<img src="https://example.org">').toString('base64url') } },
        { mimeType: 'text/plain', body: { data: Buffer.from('Personal note').toString('base64url') } },
        { mimeType: 'text/plain', filename: 'private', body: { data: Buffer.from('Attachment').toString('base64url') } }
      ] } });
  });
  const post = (name, action, id, key = env.AEGIS_ACCESS_KEY) => local(api + name, {
    method: 'POST', headers: { origin, authorization: 'Bearer ' + key }, body: JSON.stringify({ action, id }) });
  async function begin(name) {
    const res = await post(name, 'connect');
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600/);
    const url = new URL((await res.json()).url);
    const params = url.searchParams;
    assert.equal(params.get('redirect_uri'), origin + '/api/' + name);
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.has('client_secret'), false);
    const done = async (state = params.get('state'), dest = name) => {
      const response = await local(api + dest + '?code=temporary&state=' + state, {
        redirect: 'manual', headers: { cookie: cookie.split(';')[0] }
      });
      assert.equal(response.status, 303);
      assert.equal(response.headers.get('cache-control'), 'private, no-store');
      return response.headers.get('location');
    };
    return { params, done, url };
  }
  return { calls, post, begin, tokens, docs, flags };
}

for (const name of ['gmail', 'microsoft']) {
  test(name + ' uses delegated read-only consent, PKCE and GET-only mailbox access', async t => {
    const { calls, begin, post, tokens, docs } = await setup(t);
    assert.equal((await post(name, 'connect', undefined, 'wrong')).status, 403);
    const { params, done, url } = await begin(name);
    assert.equal(params.get('scope'), name === 'gmail' ? google : 'https://graph.microsoft.com/Mail.Read offline_access');
    if (name === 'microsoft') assert.match(url.pathname, /^\/sample-org\//);
    assert.match(await done('wrong'), /expired$/);
    assert.match(await done(undefined, name === 'gmail' ? 'microsoft' : 'gmail'), /expired$/);
    assert.equal(tokens.length, 0);
    assert.match(await done(), /connected$/);
    assert.equal(createHash('sha256').update(tokens[0].code_verifier).digest('base64url'), params.get('code_challenge'));
    assert.match(await done(), /expired$/);
    const status = await (await post(name, 'status')).json();
    assert.equal(status.linked, true);
    assert.equal((await (await post(name === 'gmail' ? 'microsoft' : 'gmail', 'status')).json()).linked, false);
    assert.doesNotMatch(JSON.stringify(status), /secret|refresh|test-access/);
    const { messages } = await (await post(name, 'inbox')).json();
    assert.equal(messages[0].unread, true);
    const msg = await (await post(name, 'open', messages[0].id)).json();
    assert.equal(msg.text, name === 'gmail' ? 'Personal note' : 'Work note');
    assert.equal(tokens[2].refresh_token, 'test-refresh-2');
    assert.doesNotMatch(JSON.stringify([...docs.values()]), /test-refresh|test-access|note/);
    const count = calls.length;
    assert.equal((await post(name, 'open', '../../sendMail')).ok, false);
    assert.equal((await post(name, 'delete')).ok, false);
    await post(name, 'disconnect');
    assert.equal((await post(name, 'inbox')).ok, false);
    assert.equal(calls.length, count);
    assert(calls.every(c => c.method === 'GET'));
  });
}

test('overbroad permissions, expired grants and mailbox errors do not persist or leak provider data', async t => {
  const { begin, flags, docs, calls, post } = await setup(t);
  flags.scope = 'Mail.Read Mail.Send';
  assert.match(await (await begin('microsoft')).done(), /scope$/);
  flags.scope = google + ' https://www.googleapis.com/auth/gmail.modify';
  assert.match(await (await begin('gmail')).done(), /scope$/);
  assert.equal(calls.length, 0);
  flags.scope = '';
  flags.denied = true;
  assert.match(await (await begin('gmail')).done(), /failed$/);
  assert.equal(docs.size, 0);
  const { done } = await begin('gmail');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 601000);
  assert.match(await done(), /expired$/);
  delete process.env.GOOGLE_CLIENT_SECRET;
  assert.equal((await (await post('gmail', 'status')).json()).configured, false);
  assert.equal((await post('gmail', 'connect')).ok, false);
});

test('disconnect clears one mailbox, invalidates an outstanding sign-in and leaves the other usable', async t => {
  const { begin, post, tokens } = await setup(t);
  for (const name of ['gmail', 'microsoft']) assert.match(await (await begin(name)).done(), /connected$/);
  const previous = await begin('gmail');
  assert.equal((await post('gmail', 'disconnect')).ok, true);
  assert.match(await previous.done(), /expired$/);
  assert.equal(tokens.length, 2);
  assert.equal((await (await post('gmail', 'status')).json()).saved, false);
  assert.equal((await post('microsoft', 'inbox')).ok, true);
});
