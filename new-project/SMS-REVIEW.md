# AEGIS texting review

## Why a straightforward search failed

An incoming message used to pass through several separate decision points. The office router relied on specific wording. A miss could go to general chat, which had wake-up tools, or project chat, which had no account tools. Those paths could answer questions about access without checking an account. A match still depended on a model interpreting even a straightforward search. The inbox reader could search just one inbox, with Gmail treating all the keywords as one quoted phrase. An archived match could never appear there.

The previous office error handler returned exception text directly. Empty or cut-off JSON in an upstream response can produce the exact parser error seen by SMS. The screenshot alone cannot identify the upstream service. The interpreter already had a separate catch, so a later service or storage failure is a plausible source. Production traces would be needed to identify which one.

## What changed

| Area | Result |
| --- | --- |
| Routing | Ordinary SMS reaches a structured conversation planner before the older matchers. It can answer, ask one focused question, or delegate to a tool. Reserved carrier controls, diagnostics and explicit shortcuts stay independent. |
| Scope | The agent uses Primary in the SMS-enabled Gmail inbox by default. Explicit requests can select a tab, all inbox tabs or All Mail. A change of scope discards the old page token. Microsoft mail remains paused unless explicitly re-enabled. The original account-specific search path remains available. Search terms may match joined or separated names. Broader candidates are identified when additional terms could not be matched. A failed provider is reported separately. |
| Follow-ups | Short-lived, encrypted references remember the query, page, provider, connection and selected message. A fresh search clears the old numbers first. A question about a selected message reads it again. A mailbox change or expired reference blocks reuse. |
| Errors | Empty or malformed mail reads can retry once. Some throttled Gmail reads have a separate bounded backoff. Token exchanges and writes are never replayed on a parsing failure. Errors have fixed guidance. Invalid model arguments cannot trigger an action. |
| Model and cost | The default is gpt-6.3-astra. VOICE.md lists the full-model preference order and pinning behavior. Each conversational turn uses the API. Reading evidence, project answers and cited public searches can cost extra. |
| Replies | The app strips the repeated sender prefix and unsubscribe footer, including on timeout. It also removes routine project tags. Enrollment and opt-out processing stay in place. Twilio may independently generate service messages. |
| Wake-ups | ALARM reports the last attempt for the saved schedule, including missed queue deadlines, failed requests and available Twilio status. A completed call does not establish that a person woke up. |

## Evidence and follow-ups

The SMS planner sends the owner’s current text and eligible conversation history to the configured OpenAI API model. This session is separate from ChatGPT history. The planner can request multiple checks in one turn. For example, “Check tomorrow’s alarm and my calendar for the first meeting” can use both saved wake status and calendar data. Commute estimates and cited public searches are also available. The application binds these read operations before the reviewer sees any returned material. A public lookup only receives validated public terms from the owner’s texts.

The task loop shows the model the observations, failed reads and remaining options. It can request another page, propose a shorter query using original topic words, use another requested check, answer from evidence, or ask for clarification. It checks supporting quotes against returned material and rejects numbers absent from the results. This checks provenance and cannot guarantee that every conclusion is correct. Provider responses never authorize a write. Existing handlers retain control over reminders, alarms, calendar changes and filing.

Each interactive task has a budget of seven read steps and a 90-second cutoff for starting additional work. Each step can involve another paid model call. The reviewer uses transient inputs with storage disabled. Follow-up references retain the Gmail connection, tab, relative time window, read status, senders and topic for up to 15 minutes. The Gmail cursor stays in encrypted storage with progress counters and up to 96 recent message references. An unfinished search can advance even when the planner restates the sender. A new time range, tab or attachment filter starts a fresh query. A tentative attachment clue uses separate Gmail searches for messages with and without attachments. Only filenames, dates and text excerpts serve as evidence. Ranked suggestions preserve their displayed order for follow-up reads.

## Remaining limits

- The handoff between mail, alarms, general chat and project memory still has boundaries. Mail content stays out of long-term project notes and paid alarm tools. Mail references expire after 15 minutes. Free-form wording can still be ambiguous.
- The search uses provider indexes. The page size is five in total. Scanning every body, reading attachments and searching inside images are outside this flow. The first interactive pass can compare up to three pages of five excerpts, with at most one shorter search using the original terms. The last page remains available for follow-ups. A separate web request can use public keywords from owner texts to look up a business address. It requires a completed search and an HTTPS citation. Citations do not establish that a particular branch is the correct one.
- The SMS webhook checks the signature, owner and enrollment. Sync stores the delivery key before background processing. A crash after acknowledgment or an outgoing Twilio failure can leave the user without a reply. Blindly replaying the request could duplicate an action. Background replies use a bounded queue and depend on Sync availability.
- A delayed wake job more than one minute late is skipped. Later attempts remain independent. Saved schedule receipts prove storage only. A replaced schedule no longer holds the previous call ID. Historical investigation requires Twilio call logs and Vercel worker logs for the specific Tampa time.
- For production diagnosis, correlate the inbound Twilio message time with the SMS function and the outbound message status. Check the project model permission if the API rejects the request. Keep tokens, message bodies, phone numbers and email content out of logs.

## Evidence

Run `npm test` in `new-project`. The regression suite sends signed local HTTP requests through the actual SMS handler and waits for the deferred work. It checks provider query parameters, page navigation, cross-account selection, summaries, partial success, authorization changes, broken responses, filing readback, duplicate deliveries, opt-out, model access errors and wake-up outcomes. External services are simulated. These tests do not establish production mailbox contents, live model entitlement or carrier delivery.

## Background Gmail worker

The signed gmail-research job carries a random ID, sequence number and proof. Encrypted Sync state holds the original filters, connection and enrollment, opaque cursor, seen IDs, counts and up to three ranked leads. Each invocation checks authorization, inspects one page, and can ask the evidence reviewer a factual question. Reviewers have no tools or write access. Background jobs cannot query the public web. A conditional update claims the result before sending a single text. Ambiguous SMS failures are reported as unconfirmed. Newer interactive selections take precedence over late results.

The authenticated desk exposes mail-diagnostics, mail-probe and mail-research-cancel. The allowlisted diagnostic event history expires after 24 hours and keeps at most 30 events. The owner can share the report without sharing mailbox credentials. The report cannot reconstruct historical events from before this deployment. Encrypted numbered references expire after 15 minutes. A completed job drops its private search state and keeps a short status summary.
