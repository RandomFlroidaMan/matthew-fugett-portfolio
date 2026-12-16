import { createHash } from 'node:crypto';
import { getCache } from '@vercel/functions';
import OpenAI from 'openai';
import { OpenAIRealtimeWS } from 'openai/realtime/ws';
import { configuration, conversationVoice } from './voice.js';

const cache = () => getCache({ namespace: 'wake-prompts-v1' });

// Realtime PCMU is 8 kHz mono G.711. Decode it into 16-bit PCM for Twilio Play.
export function wav(bytes) {
  const file = Buffer.alloc(44 + bytes.length * 2);
  file.write('RIFF');
  file.writeUInt32LE(file.length - 8, 4);
  file.write('WAVEfmt ', 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(8000, 24);
  file.writeUInt32LE(16000, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write('data', 36);
  file.writeUInt32LE(file.length - 44, 40);
  for (let i = 0; i < bytes.length; i++) {
    const n = bytes[i] ^ 255;
    const amplitude = (((n & 15) * 8 + 132) << ((n >> 4) & 7)) - 132;
    file.writeInt16LE(n & 128 ? -amplitude : amplitude, 44 + i * 2);
  }
  return file;
}

const normalize = s => s.toLowerCase().replace(/1/g, 'one').replace(/2/g, 'two').replace(/[^a-z]/g, '');

// Generate only the fixed scripts. No call audio, phone numbers or replies go to this session.
export async function synthesize(script, client, timeout) {
  const control = new OpenAIRealtimeWS({ model: conversationVoice.model,
    options: { handshakeTimeout: 2000 } }, client);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      const parts = [];
      let transcript = '';
      const fail = () => reject(new Error('Wake prompt unavailable'));
      timer = setTimeout(fail, timeout);
      control.on('error', fail);
      control.socket.once('close', fail);
      control.on('session.created', () => {
        control.send({ type: 'response.create', response: {
          conversation: 'none', input: [], output_modalities: ['audio'], max_output_tokens: 450,
          audio: { output: { voice: conversationVoice.voice, format: { type: 'audio/pcmu' } } },
          instructions: 'Read the following script exactly once in a warm, confident, playful American voice. Pronounce Aegis as EE-jis. No extra words. Script: ' + script
        } });
      });
      control.on('response.output_audio.delta', event => parts.push(Buffer.from(event.delta, 'base64')));
      control.on('response.output_audio_transcript.done', event => { transcript = event.transcript; });
      control.on('response.done', ({ response }) => {
        const bytes = Buffer.concat(parts);
        if (response.status !== 'completed' || bytes.length < 4000 || bytes.length > 160000 ||
            normalize(transcript || '') !== normalize(script)) return fail();
        resolve(bytes.toString('base64'));
      });
    });
  } finally {
    clearTimeout(timer);
    control.close();
  }
}

export async function audioBytes(key) {
  const value = await cache().get(key);
  return typeof value === 'string' ? Buffer.from(value, 'base64') : null;
}

export async function speak(node, config, script, timeout = 3500) {
  const settings = configuration();
  if (settings) {
    try {
      const key = createHash('sha256').update(JSON.stringify([conversationVoice, script])).digest('hex');
      const url = config.origin + '/api/wake-audio?clip=' + key;
      if (!await audioBytes(key)) {
        const client = new OpenAI({ apiKey: settings.apiKey, project: settings.project, logLevel: 'off' });
        const clip = await synthesize(script, client, timeout);
        await cache().set(key, clip, { ttl: 86400 * 30 });
      }
      // Check the public media route from outside the generating function. A
      // local-only cache, deployment protection or a cache miss must not block dialing.
      const check = await fetch(url, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(1800) });
      if (check.ok && check.headers.get('content-type') === 'audio/wav') {
        node.play(url);
        return;
      }
    } catch {
      console.warn('Using the backup wake-up voice.');
    }
  }
  node.say({ voice: 'Google.en-US-Neural2-F' }, script);
}
