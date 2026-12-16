import { OpenAIRealtimeWS } from 'openai/realtime/ws';

// Attach to the accepted SIP call only long enough to start the first turn.
// Closing this control socket leaves audio and turn detection on the SIP leg.
export async function greetCaller(client, callID) {
  const control = new OpenAIRealtimeWS({ callID, options: { handshakeTimeout: 2500 } }, client);
  let timeout;
  try {
    await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Greeting timed out')), 4000);
      control.on('error', reject);
      control.socket.once('close', () => reject(new Error('Greeting connection closed')));
      control.on('response.created', resolve);
      control.on('input_audio_buffer.speech_started', resolve);
      control.socket.once('open', () => {
        control.send({
          type: 'response.create',
          response: {
            output_modalities: ['audio'],
            instructions: 'In a warm, natural voice, say exactly: “Hey, it’s Aegis, your AI assistant. What’s on your mind?” Then wait for the caller.'
          }
        });
      });
    });
  } finally {
    clearTimeout(timeout);
    control.close();
  }
}
