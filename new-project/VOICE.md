# AEGIS incoming calls

This is a short conversational call test. Twilio rings until OpenAI answers over SIP.
A control connection asks the live voice to greet the caller first. Audio flows
between providers. The app does not save audio. Optional text history keeps
the control connection open during the call. Providers may retain data under
their own policies.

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
- Live voice can schedule reminder calls and Gmail alerts. Morning schedules are managed by dashboard or text. PIN-protected project calls can use selected prior context. Direct owner SMS
  can update the schedule immediately. The compliance pages stay public.

## Private page and optional outbound calls

Use Production only. Keep the owner's personal US cell first in AEGIS_CALLERS.
Set TWILIO_ACCOUNT_SID to the owning account SID, TWILIO_NUMBER to the purchased
US number in +1 format, and AEGIS_ACCESS_KEY to a new random 32-character
password (24–128 printable ASCII characters, no spaces). Save these as secrets
and redeploy. The production domain from VERCEL_PROJECT_PRODUCTION_URL must
accept public Twilio webhooks. Twilio Sync is required. Delayed calls also require Vercel Queues. Authenticated unlock looks up the default Sync service by
its SID. When there is no default it provisions an access-controlled AEGIS
service on the first unlock and reuses it on later requests. No changes to the existing Twilio routes are needed.

Open /chats/ with the access key and check the last four digits. Choose
“Call me now” and confirm one paid test to check Twilio directly. Say “I'm up”
or press 1. Use Refresh to verify “Awake confirmed”. Then repeat with “Test in
1 minute” to check the same Vercel queue and worker used for mornings. Each
test calls once. Wait two minutes before repeating an immediate test.
If no call arrives, check Vercel queue delivery for delayed calls, along with
Twilio Sync and Twilio call logs before enabling a schedule. Keep a separate
alarm. Voice calls, speech recognition, storage, queue and transcription usage
may incur charges. Delivery and recognition are best effort.

Incoming calls and scripted wake-ups use the OpenAI Marin voice. Only fixed
assistant lines are rendered over Realtime and cached for playback as WAV.
The public media route only reads those clips. If generation, script matching
or the media check fails, Twilio reads the line with the previous voice.
The test status identifies the introductory voice selected. No audio from
the caller is stored. Wake-ups and tests never enter the call transcript path.
Queued jobs stay on the deployment that accepted them. Review and replace
existing schedules to apply a new deployment to future wake-ups.

Review the proposed Tampa dates, choose Schedule calls and confirm. Each date
has six attempts five minutes apart. Say “I’m up” or press 1 to stop.
Unconfirmed calls keep the remaining attempts. There is no snooze command. Acknowledgement ends only that morning. Stop all
mornings invalidates future jobs. A call already in flight can still ring.
Dashboard scheduling replaces the prior schedule. Test calls are independent.
Vercel limits queue retention to seven days. When the final attempt would
leave under five minutes of retention, a signed job runs after 6.5 days to
queue that morning's six attempts. This job rechecks the active schedule ID
and never places a call itself. A failed job can prevent those attempts. Late
jobs over one minute behind are skipped. Requests are claimed before dialing,
so a network failure can skip an attempt. The test and latest schedule state
are replaced on the next test or schedule.

Choose Save my incoming calls only with consent from everyone present. Calls
with saving enabled have a 275-second SIP limit within the 300-second worker
budget. Twilio Sync holds ordinary encrypted transcripts for 30 days. A dropped control
connection or abrupt hangup can cause incomplete transcripts. Use Refresh
history and open a call. Continue this chat sends up to 30,000 characters of
recent context to OpenAI and appends the exchange to the same encrypted map
with its original expiration date. Copy for ChatGPT exports the conversation
for manual pasting. The API cannot add a chat to the ChatGPT sidebar. Deleting the
AEGIS copy does not delete exports. Saving will not recover older calls.

Stop schedules and delete or export transcripts before changing the access
key, Twilio account, or either phone number. These settings bind the encrypted
data and pending jobs. Changing them can make old data inaccessible and
invalidate pending jobs. Do not share secrets or put them in source control.

## Optional owner texting

On the private page choose **Check texting**. This reads the purchased line,
its Messaging Service sender pool, live A2P campaign and inbound routing.
If the number is missing from the sender pool, add it in the Messaging
Service linked to the approved campaign. Do not register another campaign.

**Connect incoming SMS** changes only a blank or Twilio demo number-level
SMS URL to POST /api/sms. It leaves custom routes, TwiML applications,
service-wide settings and voice untouched. If the Messaging Service controls
routing, review its integration before changing anything. Use number-level
routing for a dedicated line. Avoid routing other senders to this app.

After the owner gives explicit verbal consent using the published script,
record consent on the private page. This sends a billed confirmation to
the first personal number only. Wait for it, then text PING for a fixed
reply that uses no AI. Text a question separately to test OpenAI Responses
access. Set request access for /v1/responses on the server key if needed.
The private page can turn replies off. Keep Twilio opt-out handling enabled.
Twilio may intercept reserved keywords before they reach AEGIS.

Only direct messages from the enrolled owner are supported.
The SMS worker acknowledges the webhook and uses Vercel waitUntil to send
a reply via the approved service. It checks enrollment again before sending.
Long responses can be billed as multiple SMS segments. Group chats,
scheduled texts and automatic call summaries are unsupported.

Ordinary owner texts go through a contextual OpenAI Responses request with
storage disabled. The default model is gpt-6.3-astra. If the API explicitly
reports that model missing or denied, SMS tries gpt-6.2-astra, gpt-6-astra,
gpt-5.5 and gpt-5.4 in order. The first fallback in a conversation is disclosed.
An explicit OPENAI_TEXT_MODEL pins the deployment. Pinned requests, timeouts,
quota errors and credential failures do not trigger model substitution.
Ask which model is answering for the API response model. The optional #model
diagnostic only shows the configured preference. Project permissions and model
support for structured output, images and web search can vary.

The agent can ask a follow-up and resume a request from the answer.
Calendar and wake-up handlers receive only owner-written details for actions.
Phone enrollment, carrier controls, diagnostics and explicit shortcuts stay
outside the planner. Photos go to the project's image handler. This uses the
deployment's API credentials and project, separate from ChatGPT history.

Normal replies have no brand prefix, project tag or unsubscribe footer.
The one-time enrollment notice and Twilio opt-out handling are separate.
By default SMS context is separate from call history. Up to 20 exchanges fit in an
encrypted Sync document, depending on message length. It expires after 24 hours
of inactivity. Account and cross-tool context expires after 15 minutes of
inactivity. Text FORGET to clear the context without changing the schedule. Providers can retain operational
records under their policies.

Text ALARM for the schedule and the last recorded attempt on it. If a call
was requested, AEGIS checks that call's status with Twilio. A completed call
can include voicemail. Only a spoken acknowledgment or pressing 1 confirms
a wake-up. Replacing the schedule also replaces this last-attempt information.
A clear request from the enrolled owner, such
as “Wake me tomorrow at 4 AM”, takes effect immediately. Tampa is the default.
Name Pensacola or Central time to use that clock. For 30 minutes following a
named Pensacola wake request, short corrections use that clock too. Naming
Tampa switches back immediately. An explicit “today” never rolls into tomorrow.
“Cancel calls today” leaves later mornings scheduled. “Call me at 4 AM”
uses the next occurrence. A single date updates just that morning. SMS also accepts multiple dates and times in a
single request, up to 13 days ahead with one wake-up per local date. For
example, “Set alarms for tomorrow at 5 AM and Monday-Friday next week at
6 AM” on a Friday sets Saturday plus the following five weekdays. A question
about next week reads the saved dates. SMS checks the entire set before
saving. A daily series through Saturday or an explicit
full replacement replaces the entire schedule. Each morning can result in
up to six paid calls five minutes apart. STOP MORNINGS cancels all future
morning calls. STOP alone opts out of SMS and leaves wake-ups intact.

The backend checks enrollment, validates times and uses a conditional write
to avoid overwriting a concurrent change. It reads back the schedule before
sending a success receipt. Old confirmation codes no longer apply. The model
cannot select a recipient or access other settings. If a reply is missing,
check ALARM or the dashboard before retrying. Keep a separate backup alarm.
A saved schedule does not guarantee call delivery.

## Local verification

Run `npm ci` and `npm test` from `new-project` with Node 22 or newer.
Tests use simulated provider requests and never place phone calls.

## Opt-in projects

Unlock /chats/ and open Project memory. Select a notebook or create a short tag.
Save selected ChatGPT material as plain text, up to 6,000 characters and 10,000
encoded bytes per notebook. Draft project note copies a short AEGIS transcript
into the currently selected notebook editor for review. Saving creates an
independent copy. Erase notes by saving an empty notebook. No ChatGPT sync.

Choose Texts only or Calls and texts and apply settings. For Calls and texts,
choose a dedicated six-digit PIN and enable call history separately with
everyone’s consent. For inbound owner calls,
Twilio collects the PIN before bridging. AEGIS stores a keyed digest. Five
wrong attempts lock project access for the remainder of a 15-minute window.
Press # to skip. Twilio may log digits, so never reuse a banking or device PIN.
A short-lived signed invite binds the active settings. If project recall
fails during setup, the voice session can proceed without saving. Check the
greeting. Only a project greeting indicates a project session. Wake-up and
test calls never use project memory. Ordinary history expires at 30 days.
Project transcripts and notes are retained until manually deleted. Keep the
access key and account settings stable, since encryption keys derive from them.

The enrolled SMS owner can use all tags without the voice PIN. Text #projects
to list tags and #memory to see what is available for the current project.
Text #outfit to switch to that notebook. Follow-ups stay there until another
tag is used or after 24 hours of inactivity. Untagged alarm requests still use
a separate assistant. Project texts use notes and up to 20 recent exchanges
within the storage limit. The optional 30-day setting extends their inactivity
expiration. Calls and texts mode also uses the last 3,000 characters of each
of the latest three matching calls among the last 100 saved calls.
Text #remember #outfit I own a navy blazer to append a note. Replacing existing
notes clears previous text recall. Text #outfit FORGET to clear the recent texts.
Delete individual transcripts from Private call chats.
To pause retrieval turn off sharing. Explicitly erase notes and clear recent
texts separately when deleting private information.

For optional photos, enable MMS analysis in project settings. Send one JPEG,
PNG or WebP up to 5 MiB with a project tag or caption. Twilio carrier limits
may be lower. Image bytes go to OpenAI for a tool-free answer, never to Sync.
Twilio may retain media. Colors can be unreliable under artificial light.

## Optional Google Routes commute

1. In a billed Google Cloud project, enable Routes API. Create a server key restricted
   to Routes API, set usage quotas and save it as the Vercel Production secret
   `GOOGLE_ROUTES_API_KEY`. Redeploy the aegis branch. Gmail sign-in is separate.
2. Unlock `/chats/#commute`. Enter start and work addresses, arrival time, buffer,
   time to get ready and workdays. New profiles suggest 7 AM Tampa, a 10-minute
   buffer, 60 minutes to get ready and Monday through Friday. Adjust as needed.
3. Choose **Plan next workday** for a forecast or **Leave now** for a current ETA.
   Review the trip and select **Enable & save**. The page can open Google Maps
   directions without a server key. Maps recalculates and chooses the route on open.
4. To allow earlier calls, check **Wake me earlier for traffic** before saving,
   then schedule the wake-up. Saving a route alone does not schedule or rewrite
   alarms. Existing queued jobs use the deployment that scheduled them.
   Keep a separate alarm. Traffic and call delivery are estimates.

Each preview, traffic text, workday pre-check and first eligible morning call
uses up to two billable Google Routes requests. AEGIS compares driving options
at the planned departure and can refine the estimate once near an earlier
leave time. Without a scheduled wake-up it works back from the arrival goal.
Ask “When should I leave for work?” or “What if I need to arrive by 8:30 AM?”
Text estimates use the saved starting point. Optional SMS Maps links share
the work destination and let Maps use the phone as the starting point.

For an enabled workday, the signed queue job with attempt -1 checks about
65 minutes before wake-up, or shortly after scheduling for shorter lead times
over three minutes. It cannot dial. The worker can move that morning up to
one hour earlier, keeping the same Tampa date. For a 5 AM alarm, a 7 AM goal,
10 minutes of buffer and a 63-minute drive, it targets a 4:47 AM wake-up and
5:47 AM departure. The alarm cannot move later. The original jobs stay active
until all six replacements are queued and the saved start is updated. Old
jobs then fail the active schedule check. Turning off traffic or erasing the
route prevents future checks and leaves already adjusted alarms in place.
The first call can give a fresh estimate via Twilio speech. A failed lookup
does not block dialing or enable recording.

## One-time reminder calls

Call in or text the owner line and ask “Call me in 15 minutes and remind me to
buy toothpaste.” Ask for pending reminders or cancel one by task. If a project
PIN is requested, enter it for reminder access. Callers without the verified
owner flag cannot access reminders. Enabling transcript saving is optional.
The private dashboard also lists and cancels individual pending reminders.

A reminder calls the enrolled owner once. It may reach voicemail. Calls are
unrecorded and use Twilio speech without the wake-up confirmation loop.
Choose a time from one minute to five years ahead. Use Tampa (Eastern)
or Pensacola (Central). Name the zone when traveling. Each queue holds up
to 16 pending reminders, subject to storage limits. Keep tasks under 221
characters. The original request may remain in text or enabled call history.

The existing Vercel worker handles signed jobs. Short reminders stay in
encrypted Twilio Sync storage with a seven-day lifetime. Longer reminders
use separate encrypted storage and signed queue checkpoints at most six
days apart. Only IDs, times and proofs travel through the queue. The final
worker claims the task before dialing. Duplicate jobs, canceled jobs and
arrivals more than two minutes late cannot dial. Changing the access key,
owner, Twilio number or account can invalidate outstanding jobs. Enable
the watchdog to flag stalled checkpoints. Keep a separate backup.

### Appointments

In the dashboard, enter both dates and times. By text or owner call, try
“Remind me on January 7, 2028 at 1 PM that I have an appointment on
January 7 at 3:30 PM Eastern time.” The primary Google Calendar connection
must allow event writes. AEGIS schedules the call first, then reads back a
private event titled “Appointment” with your meeting length and no guests.
A calendar error leaves a confirmed call in place. Check both results.
Canceling a call leaves the event alone. Changing the event in a calendar
does not adjust the call. If Google is visible in Apple Calendar you only
need one event. Otherwise download the calendar file in the dashboard and
open it to import an event with a display alert. Downloading a file alone
does not schedule a call.

### Private check-ins

Use the dashboard or iPhone app to opt in with an enrolled phone. Choose
one time or daily, with one call after 5, 10, 15 or 30 minutes without an
acknowledgment. Reply OK or Got it by text, or refresh and use the check-in
button before the backup starts. This never logs a dose. A call already
in progress may still ring. Removing the check-in cancels future attempts.
Opting out of SMS stops check-ins. Re-enrollment requires a new schedule.
Six check-ins are supported. Daily reminders skip ambiguous or nonexistent
local times at clock changes. Delivery is best effort. Keep a backup.

## Gmail alerts by phone

Call from the enrolled owner number. If prompted, enter the project PIN.
Say “Watch for an email from Apple about case 123456789 and text me when
it arrives.” Use your own case number. You can also say “Text me when I
get an email about flight changes.” AEGIS reads the filters back after
scheduling. Speak long identifiers digit by digit. Wait for the spoken
result before hanging up.

Gmail and inbox texts must already be enabled. Call history is optional.
The alert checks all Gmail tabs and archived mail about every five minutes
for 14 days. All specified filters must match. One text goes to the enrolled
owner on the first new match. An identical active watch is reused. Review
or cancel watches by text or under Gmail alerts on the dashboard. Voice
cannot redirect a text, read the mailbox aloud or manage existing watches.
See MAIL.md for matching and delivery limits.
