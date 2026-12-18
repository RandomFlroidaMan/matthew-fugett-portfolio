// Accept only the authenticated media resource belonging to this signed
// inbound message. Never forward Twilio credentials to a media CDN.
export async function fetchPhoto(config, fields) {
  const url = new URL(fields.MediaUrl0);
  const base = '/2010-04-01/Accounts/' + config.sid + '/Messages/' + fields.MessageSid + '/Media/';
  if (url.origin !== 'https://api.twilio.com' || url.username || url.password ||
      !url.pathname.startsWith(base) || !/^ME[a-f0-9]{32}$/i.test(url.pathname.slice(base.length))) {
    throw new Error('Invalid media');
  }
  const opts = { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(9000) };
  const authorization = 'Basic ' + Buffer.from(config.sid + ':' + config.token).toString('base64');
  let response = await fetch(url, { ...opts, headers: { Authorization: authorization } });
  if ([301,302,303,307,308].includes(response.status)) {
    const cdn = new URL(response.headers.get('location'));
    if (cdn.protocol !== 'https:' || cdn.port || cdn.username || cdn.password ||
        !/^(?:[a-z0-9-]+\.)*(?:twiliocdn\.com|twilio\.com)$/.test(cdn.hostname)) throw new Error('Invalid host');
    response = await fetch(cdn, opts);
  }
  const type = response.headers.get('content-type')?.split(';')[0];
  const limit = 5 * 1024 * 1024;
  if (!response.ok || !['image/jpeg','image/png','image/webp'].includes(type) ||
      Number(response.headers.get('content-length')) > limit) throw new Error('Invalid image');
  let size = 0;
  const parts = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('Too large');
    parts.push(chunk);
  }
  if (!size) throw new Error('Empty');
  return 'data:' + type + ';base64,' + Buffer.concat(parts).toString('base64');
}
