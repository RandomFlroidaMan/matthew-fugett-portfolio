import { audioBytes, wav } from '../lib/wake-audio.js';

// Public, read-only delivery of fixed assistant prompts. No synthesis on GET.
export default async function audio(req, res) {
  if (!['HEAD', 'GET'].includes(req.method)) return res.writeHead(405).end();
  const key = new URL(req.url, 'https://localhost').searchParams.get('clip');
  if (!/^[0-9a-f]{64}$/.test(key || '')) return res.writeHead(404).end();
  const bytes = await audioBytes(key);
  if (!bytes) return res.writeHead(404).end();
  res.writeHead(200, {
    'Content-Type': 'audio/wav', 'Content-Length': 44 + bytes.length * 2,
    'Cache-Control': 'public, max-age=86400, immutable'
  });
  res.end(req.method === 'HEAD' ? undefined : wav(bytes));
}
