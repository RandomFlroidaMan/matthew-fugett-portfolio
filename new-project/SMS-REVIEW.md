# AEGIS texting review

## Why a straightforward search failed

An incoming message used to pass through several separate decision points. The office router relied on specific wording. A miss could go to general chat, which had wake-up tools, or project chat, which had no account tools. Those paths could answer questions about access without checking an account. A match still depended on a model interpreting even a straightforward search. The inbox reader could search just one inbox, with Gmail treating all the keywords as one quoted phrase. An archived match could never appear there.

The previous office error handler returned exception text directly. Empty or cut-off JSON in an upstream response can produce the exact parser error seen by SMS. The screenshot alone cannot identify the upstream service. The interpreter already had a separate catch, so a later service or storage failure is a plausible source. Production traces would be needed to identify which one.

## What changed

| Area | Result |
| --- | --- |
| Routing | Common account searches run directly before chat, even with project memory active. Less conventional mail requests can use the structured office interpreter. |
| Scope | Generic keyword searches use all SMS-enabled mailboxes. A named mailbox limits the request. Search terms may match joined or separated names. Broader candidates are identified when additional terms could not be matched. A failed provider is reported separately. |
| Follow-ups | Short-lived, encrypted references remember the query, page, provider, connection and selected message. A fresh search clears the old numbers first. A question about a selected message reads it again. A mailbox change or expired reference blocks reuse. |
| Errors | Empty or malformed mail reads can retry once. Some throttled Gmail reads have a separate bounded backoff. Token exchanges and writes are never replayed on a parsing failure. Errors have fixed guidance. Invalid model arguments cannot trigger an action. |
| Model and cost | Default gpt-5.4 is configurable. A 403 or 404 used to trigger a silent gpt-4.1-mini request. The new path reports the error instead. Simple searches and status checks skip generation. Provider and SMS charges can still apply. |
| Replies | The app strips the repeated sender prefix and unsubscribe footer, including on timeout. It also removes routine project tags. Enrollment and opt-out processing stay in place. Twilio may independently generate service messages. |
| Wake-ups | ALARM reports the last attempt for the saved schedule, including missed queue deadlines, failed requests and available Twilio status. A completed call does not establish that a person woke up. |

## Remaining limits

- The handoff between mail, alarms, general chat and project memory still has boundaries. Mail content stays out of long-term project notes and paid alarm tools. Mail references expire after 15 minutes. Free-form wording can still be ambiguous.
- The search uses provider indexes. The page size is five in total. Scanning every body, reading attachments and searching inside images are outside this flow. Email questions use the selected message, which may only have a short text preview.
- The SMS webhook checks the signature, owner and enrollment. Sync stores the delivery key before background processing. A crash after acknowledgment or an outgoing Twilio failure can leave the user without a reply. Blindly replaying the request could duplicate an action. Background replies use a bounded queue and depend on Sync availability.
- A delayed wake job more than one minute late is skipped. Later attempts remain independent. Saved schedule receipts prove storage only. A replaced schedule no longer holds the previous call ID. Historical investigation requires Twilio call logs and Vercel worker logs for the specific Tampa time.
- For production diagnosis, correlate the inbound Twilio message time with the SMS function and the outbound message status. Check the project model permission if the API rejects the request. Keep tokens, message bodies, phone numbers and email content out of logs.

## Evidence

Run `npm test` in `new-project`. The regression suite sends signed local HTTP requests through the actual SMS handler and waits for the deferred work. It checks provider query parameters, page navigation, cross-account selection, summaries, partial success, authorization changes, broken responses, filing readback, duplicate deliveries, opt-out, model access errors and wake-up outcomes. External services are simulated. These tests do not establish production mailbox contents, live model entitlement or carrier delivery.
