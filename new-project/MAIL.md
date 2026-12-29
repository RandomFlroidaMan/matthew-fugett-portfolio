# Private inbox setup

Each provider works independently. AEGIS needs its existing production dashboard, stable HTTPS production domain, private storage, and the owner's access key. Anyone with this key can read both connected inboxes. Do not share it. Connect a managed mailbox only with your organization's permission. Register dedicated apps for this project, separate from any company inventory assistant.

## Microsoft 365

1. Unlock the production /chats/ page. Under Email, open Microsoft sign-in setup and copy the redirect URI. This is the exact production origin followed by /api/microsoft with no trailing slash.
2. Register a Web application in Microsoft Entra ID. For work or school accounts use the organization's directory, with IT approval. Add the copied Web redirect. Remove default User.Read. Select Microsoft Graph delegated Mail.Read. AEGIS also requests offline_access for sign-in renewal. No application permissions or send permissions are needed.
3. Save the Application (client) ID as MICROSOFT_CLIENT_ID and Directory (tenant) ID as MICROSOFT_TENANT_ID in Vercel Production. For a personal Microsoft account register the appropriate personal account type and use consumers as the tenant.
4. Create a client secret and save its **Value** as MICROSOFT_CLIENT_SECRET in Vercel Production as a Secret. Note its expiry and rotate it before it expires.

## Personal Gmail

1. Open Gmail setup on the dashboard. Copy the redirect URI ending in /api/gmail.
2. Create a Google Cloud project and enable Gmail API. Complete branding in Google Auth Platform. Choose External and add your own Gmail under Audience → Test users. Choose the desired sign-in modes under Data Access. Each scope below starts with https://www.googleapis.com/auth/ in Google Cloud.
   - Read-only sign-in requests gmail.readonly.
   - Enable filing requests gmail.messages.readonly, gmail.messages.modify, gmail.labels.readonly and gmail.labels.create. Select all four at sign-in.
   - Enable Gmail Trash adds gmail.messages.delete for Trash and restore.
   - Remove unused scopes in the dedicated project. If you already granted unnecessary access, revoke the app at https://myaccount.google.com/connections and reconnect. Changing the consent screen alone does not change existing grants.
3. Create a Web application client. Use the exact copied URI under Authorized redirect URIs. Save GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Vercel Production. Set the secret type for the latter.
4. Testing mode normally expires this grant in seven days. Follow Google's verification requirements if changing audiences or publishing.

## Activate and verify

Redeploy the latest production build after saving the settings. Never commit secrets or paste them in chat. Refresh /chats/, unlock, then choose Sign in with Microsoft, Connect read-only or Enable filing. Confirm the account and permissions on the provider's site. Cancel if prompted for unexpected permissions, such as sending email. The redirect returns to the locked page. Unlock and choose Read inbox. Open a non-sensitive message and confirm its read status is unchanged in your mail app. Repeat with the second account.

OAuth scopes allow reading an entire mailbox. The dashboard shows Gmail in pages of 25 and the latest ten messages from the Microsoft inbox. It displays plain text only. HTML-only messages may show a short preview. Optional inbox texts allow requested summaries through OpenAI. Refresh grants are encrypted in Twilio Sync. Do not log request bodies, authorization headers, sign-in callback query strings or tokens.

Disconnect clears the stored grant for that provider. Also revoke consent in the provider's connected apps if you want to remove access there. Disconnect before changing the AEGIS access key or phone settings because these determine storage identity and encryption. After a key loss, revoke both grants at the providers.

Run npm test for offline tests. These use fake accounts and do not verify actual provider configuration.

## Verify optional Gmail filing

Use a harmless message. Open it in Read inbox, select Bills Management and confirm Add label only. Verify that it stays in Inbox in Gmail. Move it from Inbox to Check First and verify it appears under Check First in Gmail with the same read status. Open Check First and move it back to Inbox. Individual filing creates named user labels on first use and preserves unrelated labels. Switching to read-only requires a new sign-in. Revoke prior grants separately in Google Account connections.


## Browse and count Gmail

Open Inbox and the filing labels show Gmail's label total when available. Use Next and Previous to change pages. All mail and search include archived and sent messages and exclude drafts, spam and trash. Search accepts Gmail operators, for example `from:shop@example.org older_than:1y`. The promotion shortcut excludes starred and important messages.

For large results without a label total, Count matches walks the message IDs in groups of up to 500. Stop counting abandons the count after the current batch. Incoming mail and mailbox changes while counting can affect totals. Gmail's conversation view may group multiple messages in a single thread.

With filing enabled, open a result in All mail or search to add a label or move the message. A move there clears Inbox when applicable and preserves unrelated labels. AEGIS reads the message back from Gmail to verify individual changes. Use Copy Gmail search to review a large set of matches in Gmail.

## Email by text

Previously selected Microsoft 365 mail is paused for texts. To resume, explicitly select Microsoft 365 in Calendar, contacts & inbox texts and save. Gmail keeps its existing permission. Ask “Read my latest Gmail” or “Read my latest Microsoft 365 email” for a summary. AEGIS preserves the message’s read status. It skips summaries for recognized security messages.

Gmail texts default to Primary in the inbox, including recent mail, unread mail and topic searches. AEGIS uses Gmail’s category filter and does not move or reclassify messages. A follow-up stays in the same view unless you ask to change it. A new routine check starts in Primary again.

Ask naturally. “Check Promotions” selects that tab. “Check all inbox tabs” includes other categories but stays in the inbox. “Search all mail for my flight” also includes archived and sent messages and excludes spam, drafts and Trash. The dashboard’s inbox, filing labels and cleanup tools still cover their original scopes. Microsoft mail remains paused until explicitly re-enabled.

AEGIS keeps your original question across clarifications and corrections. Try “Search Primary for mail from team@example.org or about the launch in the past four months, read and unread.” A follow-up such as “Check back six months” restarts the search with a new Gmail date filter. If the sender is unclear, AEGIS asks for the address.

You can extend a recent search by saying “Keep only the senders I listed and add pat@example.org.” AEGIS merges up to six distinct addresses, starts at the beginning of the filtered results and checks each From address before opening the email. An earlier topic can no longer admit other senders. If you explicitly allow sender **or** topic, a message from another address must contain the topic together in its subject, text or a filename. If the old list is unavailable, AEGIS asks for the missing addresses.

Lists show up to five messages at a time. For a question, AEGIS can initially inspect up to three pages of five messages, try fewer search words once and compare up to 10,000 characters per email. Gmail searches its index across the requested period. AEGIS can read text from HTML-only messages. It compares excerpts from long threads, favoring sections with the search terms. A follow-up to check more results resumes the saved Gmail search and reports progress.

If you think the email had an attachment, AEGIS looks for messages with attachments first. It can check the remaining mail separately. Asking for only emails with attachments keeps that filter in place. AEGIS uses filenames and message dates as clues. It does not open file contents. If it cannot verify the exact email it can show likely matches. Ask to read one by number. The encrypted conversation that includes mail expires after 15 minutes of inactivity. FORGET clears current references and recent SMS context.

For a public business address, AEGIS looks for a literal passage and checks a requested highway number. When email does not establish the address, it can try a separate public web search using keywords from your texts. AEGIS identifies the source and reports a failed lookup separately from a search with no results. Ask for Gmail only to keep a search in your mailbox.

An incomplete Gmail list is retried without the partial field selection, keeping the same search and page limit. A failed lookup is reported separately from valid zero results and from matches whose headers could not be retrieved.

Ask about access, your latest mail or a particular result in your own words. Optional shortcuts include #mail status, #inbox, #read 1 and #folder Personal. Text “move 1 to Personal” or “label 1 Bills” to file from the latest numbered Gmail list. The list expires after 15 minutes and is tied to the enrolled phone and connected mailbox. With the separate Trash grant enabled, #trash 1 moves the referenced message to Trash. Gmail removes messages from Trash after 30 days. Restore from the Trash view.

## Sort the Gmail inbox

Under Folders → Edit, set the Gmail label names and optional work sender domains. AEGIS reuses matching labels including the older Should Delete and Bills Management names. It creates missing labels on first use. Changing a destination leaves existing messages and labels in place.

Select Read / sort my inbox and keep the dashboard open. This starts filing. The sorter checks Gmail search results, sender, subject, headers and labels. No message body goes to a model for sorting.

- Bills covers recognized automated bills and receipts. Work covers senders from your chosen domains. Read messages move out of Inbox. Unread, important and starred messages keep their Inbox label.
- Looks personal flags likely personal messages and leaves them in Inbox. Only you file into Personal.
- Recommended to Delete holds likely marketing offers over 30 days old. Starred, important and sensitive-looking messages are excluded. Messages with uncertain classifications are left alone.

AEGIS checks eligibility again before changing each batch and reads Gmail back before counting a change. Review the results by folder. For repeat promotional senders, Opt out in Gmail opens a message where Gmail may offer Unsubscribe. Choose No to keep recommendations or Yes to move only eligible recommendations from this sort to Trash. Gmail permanently deletes messages after 30 days in Trash.

## Address books

Open Calendar, contacts & inbox texts and connect Google or Microsoft 365 for access to the account’s saved contacts. For iPhone contacts, export the desired list as a vCard and use Import or replace iPhone contacts. Import a fresh copy when the iPhone list changes. Remove imported copy clears the copy from AEGIS.

Use Find a contact to search all the linked sources or pick one. The enrolled phone can text “#contact Avery Lee” or specify iPhone, Gmail or 365 after #contact. Calendar invitations use an exact contact name and one unique email address across the connected address books. You can give an email address directly when several matches appear.

## Gmail alerts

Enable texting and Gmail inbox replies, then use **Gmail alerts** on the unlocked dashboard, call from your enrolled phone or text “Text me when Apple replies to case 123456789” with your own case ID. You can also ask “Alert me when I get an email about flight changes”, “List my Gmail alerts” or “Cancel my Gmail alert for flight changes”. A setup link with a fragment such as /chats/#gmail-watch?sender=apple.com only fills in the form. Avoid sharing links that contain private filters.

- Each alert watches new mail from activation for up to 14 days. AEGIS checks all Gmail tabs and archived messages about every five minutes. Everyday inbox requests still default to Primary. Alerts exclude sent mail, drafts, spam and trash. An email address matches that address. A domain includes its subdomains. A case ID must match exactly and every topic word must appear in the subject or body. Attachments are ignored. Receipt filtering for cases is best effort. The filter looks for receipt language in the new text and ignores common quoted blocks while checking for the case ID across the full message.
- Activation checks Gmail search access and schedules a signed job before confirming. Up to five alerts share an encrypted Sync document. Checks run on the existing aegis-wake queue, stay on the production deployment that accepted the alert and do not require an open browser. Each alert can use around 288 checks per day plus pagination and retries. Provider usage charges may apply. No model calls run on each poll.
- The first match triggers one SMS to the enrolled owner. Twilio acceptance does not guarantee delivery. The dashboard shows the last successful check, a delay after 15 minutes without a check, and any unconfirmed send. AEGIS avoids retrying an ambiguous paid send. Check Gmail directly for time-sensitive mail.
- To apply the updated receipt filter to an older active case alert, repeat its exact sender, case ID and topic filters. This replaces its job and rechecks from its original start without extending its expiry. Repeating a current watch leaves it unchanged. Different filters create separate alerts.
- Alerts stop when the worker detects disabled Gmail texts, changed sign-in, a new SMS enrollment or opt-out. Refresh alerts to view status. Cancel and start a new watch if needed. A text already submitted to Twilio may still arrive.

## Longer searches and private diagnostics

Text “Search all my Gmail thoroughly for the lease renewal over the past four months and text me what you find.” You can also ask how the search is going or cancel it. Mention Primary or another tab if you want a narrower search. Security messages may be skipped. AEGIS can identify filenames but cannot read the contents of attachments.

A single-source factual lookup can continue automatically when three pages leave the question unresolved and Gmail has more results. Ask for a quick check to keep it in the initial conversation. A background search has a budget of 20 pages of five messages or 30 minutes. It ends earlier for a supported answer, the last page, a cancellation or a failure. A search can return up to three leads. Each batch can incur queue, storage and OpenAI charges, and the result text uses Twilio. One background search runs at a time. FORGET clears the active search. SMS opt-out, a changed Gmail connection or a changed project prevents further use of the old search.

Open /chats/#research and unlock the dashboard. **Test Gmail access** checks inbox listing, message access by ID and a separate Primary query with header retrieval. The test makes no mailbox changes and sends no SMS. Use **Refresh status** for a running search. **Copy diagnostic report** copies the visible checks, search counters and recent event history so you can choose where to share them. Never paste an access key or provider token into chat. Twilio acceptance alone cannot prove that a phone received a text.

### Locating a numbered Gmail result

After receiving a list, ask “Give me a Gmail link for number 2.” AEGIS checks that the selected message is still accessible in the same mailbox. It builds a link from Gmail’s thread ID and supplies a Gmail search using the message’s Message-ID header when available. If the link opens another Google account, switch to your connected mailbox and paste the search into Gmail. The link opens a conversation and the search identifies a message. The references expire after 15 minutes in AEGIS. Your SMS history may retain the reply.

When a sender list is missing, a reply consisting of the replacement addresses can resume that request with the earlier mailbox view and time range. Pasted mailto and sendto prefixes are removed before interpreting the request.
