# AEGIS at home

## Shared memory

Open /chats/#shared with the dashboard key. In Project memory select Texts only or Calls and texts. Voice also requires call history and the project PIN. In Shared memory add one preference per line, check the box and save. You can also text “Remember across projects that I prefer short morning updates.” from the enrolled phone.

Save up to 30 lines of 300 characters, subject to a combined 6,500-byte JSON limit. Only deliberately saved facts go into this list. Project answers can use them across tags. The tool planner does not receive the list as instructions. They cannot authorize actions. Keep financial data and secrets out of all cloud channels. The input filter only catches common patterns.

Uncheck and save to pause recall. Remove lines and save to erase preferences. Removing or replacing a fact or pausing recall resets recent project text context to keep stale answers out of new exchanges. It can interrupt follow-ups, so finish pending searches first. Independently saved notes, transcripts, previous texts and provider records have separate lifetimes.

## Watchdog

Open /chats/#watchdog and run one check. This reads service status without sending a text or making a test call. Enable issue texts if desired, then start monitoring. Refresh after the first scheduled check (about 15 seconds). Check the reported time again after five minutes to verify the queue is advancing. Restart after intentional disconnections or a change in texting enrollment to refresh the baseline and alert settings.

- A separate Vercel queue samples job and delivery status every five minutes. It flags missed or unconfirmed morning calls, overdue pending reminders, stalled Gmail jobs and recent SMS acceptance failures. It never reschedules calls or modifies mail.
- Every 30 minutes it checks inbound routing, connected Gmail message ID access and visibility of OpenAI models. A restricted API key can fail that probe even when inference works. These checks cannot prove that an actual reply or phone call reached the handset.
- Monitoring consumes queue, function and Twilio Sync resources. SMS may cost extra. Issue texts go only to the same enrolled owner and service. A one-hour cooldown limits new alerts, with separate priority for wake-up problems. A timeout can leave delivery unconfirmed. Check the dashboard before relying on a text.
- To detect an outage of AEGIS itself, use a separate uptime service and notification channel. Under Outside monitoring, copy the GET URL and authorization header into its private settings. Poll every five minutes. Expect HTTP 204. HTTP 503 indicates a problem, no initial reading, or a heartbeat older than 12 minutes. A timeout or unexpected status also needs attention. HTTP 401 means check the token. Restarting or stopping revokes it. Never give a monitor the dashboard key.
- If delayed, check Vercel queue delivery and Twilio service availability, then restart monitoring and replace the external token. Always keep a separate alarm.

## Local media

Open /media/index.html on the device with the files, or save the standalone HTML from /chats/#mediaHub. Pick files or a folder on a mounted drive. Reopen the folder each session. A browser can only play its supported codecs. The player provides no remote drive access or transcoding. Optional playback memory stores relative paths, file sizes, modification times and positions in local browser storage. Clear positions removes these records. Clearing the visible list leaves the original files intact.

## Future finance assistant — design only

Keep the ledger, transaction imports, question history and answers on a dedicated home machine behind the firewall. Use encrypted storage and backups, read-only account access and local Ollama without cloud fallback. No payment, transfer, card control or bank setting tools. Do not expose Ollama publicly.

1. Track expected bills and due dates locally. Compare posted transactions against expected amounts and payees using deterministic rules. Account for pending transactions, holidays and grace periods. Report stale bank data separately from a missed payment.
2. Flag missing auto-draft setup when supported by enrollment evidence. If evidence is absent, ask the owner to verify. Never set it up automatically.
3. Compare spending against category and period limits. Deduplicate threshold alerts, account for refunds, and send a generic text directing the owner to review locally. Limits are advisory.
4. For strict local-only history, use a private authenticated app over the home network or VPN. AEGIS/GPT can route a generic request to open that app. Submit the actual question and display the answer over the private channel. If using a relay, encrypt the payload end to end between the device and home. Keep plaintext out of cloud logs, analytics, queues, general memory and transcripts. Ordinary SMS and model APIs can retain content, so never use them for private questions or detailed answers.
5. Use a small allowlist of typed requests such as bill status, auto-draft review and spending summary. Authenticate the owner locally, reject replayed or expired requests and validate all parameters. Never execute generated code, shell commands or arbitrary SQL. Use local calculations as the source of truth and let Ollama explain the result.

Before connecting accounts, test with synthetic statements, stale feeds and duplicate alerts. Verify that no raw financial data crosses the firewall and no write path exists.
