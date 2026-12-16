# AEGIS incoming calls

This is a short conversational call test. Twilio rings until OpenAI answers over SIP.
After authorization and acceptance, a short-lived control connection asks the
live voice to greet the caller first.
Audio flows between providers, so no long-running Vercel connection is needed.
The app does not record calls or save transcripts. The providers process the
call and may retain data under their own policies.

## Setup

Use the AEGIS Vercel project with root `new-project`, branch `aegis` and output
directory `public`. Keep the existing TwiML Bin selected during setup. Use the
stable production domain for both webhook URLs, without trailing slashes or
query strings. Leave the SMS settings alone.

1. In the OpenAI **AEGIS** project create a webhook for
   `realtime.call.incoming` pointing to `https://YOUR-DOMAIN/api/realtime`.
   Save its signing secret privately. Use a project API key with Realtime
   request access. If a key expires, replace it and redeploy before expiration.
2. In this Vercel project's Production environment set the following server
   variables. Store secrets and phone numbers as sensitive. Never check values
   into Git or add them to client-side code.

   | Name | Value |
   | --- | --- |
   | OPENAI_API_KEY | AEGIS project key |
   | OPENAI_PROJECT_ID | AEGIS project ID beginning with proj_ |
   | OPENAI_WEBHOOK_SECRET | Signing secret of the OpenAI webhook |
   | TWILIO_AUTH_TOKEN | Auth Token for the account that owns the number |
   | AEGIS_CALLERS | Comma-separated personal caller numbers in international format, e.g. +12025550123,+12025550124 |

3. Deploy the voice commit with these settings. Visit `/api/voice` on the
   production domain in an incognito window. “Voice settings present” checks
   configuration presence and basic format only. It cannot verify credentials,
   permissions, call routing or credit. A 503 means setup is incomplete.
4. In Twilio's US1 voice configuration, set the primary handler for incoming
   calls to **Use Webhooks**, POST to `https://YOUR-DOMAIN/api/voice`. Save.
   Use the exact production URL. Both providers need access without a browser login.
5. Call from an allowed number. Wait silently for ringing to stop and
   Aegis to greet you. Ask “Give me two ideas for breakfast.” Ask a follow-up to verify
   two-way audio and context. Hang up when finished. Calls incur Twilio and
   OpenAI charges. The SIP leg is capped at five minutes per call. Total usage
   is not capped. Leave the previous TwiML Bin available as a rollback.

## Troubleshooting

- Switch the primary handler back to **Use TwiML Bins** and select
  **AEGIS - Incoming Voice** to restore the test greeting.
- If you hear silence after pickup, say “Hello.” If Aegis responds, check
  Vercel logs for a greeting failure. Caller turn detection works independently.
- If the call never connects, check Twilio call logs, the exact HTTPS URL, the
  account token, and the incoming caller number. Withheld numbers are rejected.
- If the call ends during setup, check the SIP leg in Twilio's call logs,
  OpenAI webhook deliveries, and Vercel function logs. A 400 on the OpenAI
  webhook suggests a signature issue. A 502 means the Realtime call request
  failed. Confirm the project, permissions, model access and billing.
- A valid Twilio signature proves the request came from Twilio. Caller ID can
  still be spoofed. Keep this test conversational. Add independent user
  authentication before allowing access to private records or actions.
- This version has no outbound dialing, SMS responses, reminders or memory
  across calls. It leaves the compliance pages public.

## Local verification

Run `npm ci` and `npm test` from `new-project` with Node 22 or newer.
Tests use simulated provider requests and never place phone calls.
