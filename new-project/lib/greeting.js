import { handleReminderCalls } from './reminder-voice.js';
import { waitUntil } from '@vercel/functions';
import { capture } from './history.js';
import { storage } from './private.js';
import { OpenAIRealtimeWS } from 'openai/realtime/ws';

export async function greetCaller(client, callID, history, owner) {
  const control = new OpenAIRealtimeWS({ callID, options: { handshakeTimeout: 2500 } }, client);
  let listening = false;
  let timeout;
  const greeting = history?.projectTag
    ? 'Hey, it’s Aegis, your AI assistant. I’m saving this transcript in your ' + history.projectTag + ' project. What’s on your mind?'
    : history
    ? 'Hey, it’s Aegis, your AI assistant. I’m transcribing this call for your private history. What’s on your mind?'
    : 'Hey, it’s Aegis, your AI assistant. What’s on your mind?';
  try {
    await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Greeting timed out')), 4000);
      control.on('error', reject);
      control.socket.once('close', () => reject(new Error('Greeting connection closed')));
      control.on('response.created', resolve);
      control.on('input_audio_buffer.speech_started', resolve);
      control.socket.once('open', () => {
        if (owner) {
          waitUntil(handleReminderCalls(control, owner));
          listening = true;
        }
        if (history) {
          waitUntil(capture(control, history, storage(history)).catch(() => {
            console.warn('Transcript unavailable.');
          }));
          listening = true;
        }
        control.send({
          type: 'response.create',
          response: {
            output_modalities: ['audio'],
            instructions: 'In a warm, natural voice, say exactly: “' + greeting + '” Then wait for the caller.'
          }
        });
      });
    });
  } finally {
    clearTimeout(timeout);
    if (!listening) control.close();
  }
}
