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

## Sort the Gmail inbox

With Gmail filing enabled, select Preview inbox sort. AEGIS uses Gmail search and message headers to identify a short list of candidates. The preview makes no changes.

- Needs attention adds Gmail’s Check First label to likely automated invoices, receipts and deadline notices. These messages stay in Inbox.
- Old promotions includes unread Gmail Promotions messages over 30 days old with recognizable marketing signals. Trash requires its own grant and starts unselected. Review the individual messages before applying.
- Messages outside those groups stay untouched. The sorter skips replies, sent mail, already labeled messages and uncertain senders. It also protects starred and important messages from Trash.

AEGIS rechecks each selected message against the rules before changing it and reads each one back from Gmail afterward. Keep the dashboard open during the operation. Restore a message from Gmail Trash within 30 days, or remove Check First to undo review labeling.

## Address books

Open Calendar, contacts & inbox texts and connect Google or Microsoft 365 for access to the account’s saved contacts. For iPhone contacts, export the desired list as a vCard and use Import or replace iPhone contacts. Import a fresh copy when the iPhone list changes. Remove imported copy clears the copy from AEGIS.

Use Find a contact to search all the linked sources or pick one. The enrolled phone can text “#contact Avery Lee” or specify iPhone, Gmail or 365 after #contact. Calendar invitations use an exact contact name and one unique email address across the connected address books. You can give an email address directly when several matches appear.
