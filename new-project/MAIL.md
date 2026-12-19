# Private inbox setup

Each provider works independently. AEGIS needs its existing production dashboard, stable HTTPS production domain, private storage, and the owner's access key. Anyone with this key can read both connected inboxes. Do not share it. Connect a managed mailbox only with your organization's permission. Register dedicated apps for this project, separate from any company inventory assistant.

## Microsoft 365

1. Unlock the production /chats/ page. Under Email, open Microsoft setup and copy the redirect URI. This is the exact production origin followed by /api/microsoft with no trailing slash.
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

Redeploy the latest production build after saving the settings. Never commit secrets or paste them in chat. Refresh /chats/, unlock, then choose Connect Microsoft 365, Connect read-only or Enable filing. Confirm the account and permissions on the provider's site. If prompted for write or send access, cancel and check the registration. The redirect returns to the locked page. Unlock and choose Read inbox. Open a non-sensitive message and confirm its read status is unchanged in your mail app. Repeat with the second account.

OAuth scopes allow reading an entire mailbox. The dashboard shows Gmail in pages of 25 and the latest ten messages from the Microsoft inbox. It displays plain text only. HTML-only messages may show a short preview. Optional inbox texts allow requested summaries through OpenAI. Refresh grants are encrypted in Twilio Sync. Do not log request bodies, authorization headers, sign-in callback query strings or tokens.

Disconnect clears the stored grant for that provider. Also revoke consent in the provider's connected apps if you want to remove access there. Disconnect before changing the AEGIS access key or phone settings because these determine storage identity and encryption. After a key loss, revoke both grants at the providers.

Run npm test for offline tests. These use fake accounts and do not verify actual provider configuration.

## Verify optional Gmail filing

Use a harmless message. Open it in Read inbox, select Bills Management and confirm Add label only. Verify that it stays in Inbox in Gmail. Move it from Inbox to Check First and verify it appears under Check First in Gmail with the same read status. Open Check First and move it back to Inbox. Individual filing creates named user labels on first use and preserves unrelated labels. Switching to read-only requires a new sign-in. Revoke prior grants separately in Google Account connections.


## Browse and count Gmail

Read inbox and the three filing labels show Gmail's label total when available. Use Next and Previous to change pages. All mail and search include archived and sent messages and exclude drafts, spam and trash. Search accepts Gmail operators, for example `from:shop@example.org older_than:1y`. The promotion shortcut excludes starred and important messages.

For large results without a label total, Count matches walks the message IDs in groups of up to 500. Stop counting abandons the count after the current batch. Incoming mail and mailbox changes while counting can affect totals. Gmail's conversation view may group multiple messages in a single thread.

With filing enabled, open a result in All mail or search to add a label or move the message. A move there clears Inbox when applicable and preserves unrelated labels. AEGIS reads the message back from Gmail to verify individual changes. Use Copy Gmail search to review a large set of matches in Gmail.

## Gmail by text

Enable Gmail under Calendar, contacts & inbox texts. Text #mail status to check live access, #inbox to list messages, or #folder Check First to list that label. Text “move 1 to Check First” or “label 1 Bills Management” to file a message from the latest numbered list. The list expires after 15 minutes and is tied to the enrolled phone and connected mailbox. With the separate Trash grant enabled, #trash 1 moves the referenced message to Trash. Gmail removes messages from Trash after 30 days. Restore from the Trash view.

## Gmail inbox cleanup

With Gmail filing enabled, choose an age under Inbox cleanup and select Preview cleanup. This searches Inbox alone. Starred, important, sent and draft messages are excluded. The default age is older than seven days. The preview counts individual messages and shows up to three examples per group. It sends Gmail search queries and reads IDs, senders and subjects. It uses no AI and stores no mailbox copy.

- Bills Management takes precedence for likely invoices, receipts and related subjects.
- Should Delete is a review label for unread promotions without attachments, with exclusions for billing and sensitive subject words. Classification can miss important messages.
- Check First covers the rest of the eligible inbox, including read and personal messages. Uncheck any groups to leave them in Inbox.

Move selected groups asks once for the whole selection. Keep the dashboard open. A second scan excludes messages absent from the preview or now in another group. Mailbox changes during or after this scan can affect results. Each batch uses a short-lived ticket tied to its Gmail connection, group and page of up to 500 IDs. Gmail batchModify adds one label and removes only INBOX. AEGIS reads back the first and last message of each batch and reports how many samples it verified. Other labels and unread status are preserved.

Stop takes effect between requests. Completed batches stay filed. On failure the last batch may have gone through. Check the labels in Gmail and run a fresh preview before retrying. If needed, select the affected messages in Gmail and choose Move to Inbox. Returning messages to Inbox does not automatically remove the user labels.
