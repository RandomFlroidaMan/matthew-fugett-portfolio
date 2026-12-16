# Private inbox setup

Each provider works independently. AEGIS needs its existing production dashboard, stable HTTPS production domain, private storage, and the owner's access key. Anyone with this key can read both connected inboxes. Do not share it. Connect a managed mailbox only with your organization's permission. Register dedicated apps for this project, separate from any company inventory assistant.

## Microsoft 365

1. Unlock the production /chats/ page. Under Read-only email, open Microsoft setup and copy the redirect URI. This is the exact production origin followed by /api/microsoft with no trailing slash.
2. Register a Web application in Microsoft Entra ID. For work or school accounts use the organization's directory, with IT approval. Add the copied Web redirect. Remove default User.Read. Select Microsoft Graph delegated Mail.Read. AEGIS also requests offline_access for sign-in renewal. No application permissions or send permissions are needed.
3. Save the Application (client) ID as MICROSOFT_CLIENT_ID and Directory (tenant) ID as MICROSOFT_TENANT_ID in Vercel Production. For a personal Microsoft account register the appropriate personal account type and use consumers as the tenant.
4. Create a client secret and save its **Value** as MICROSOFT_CLIENT_SECRET in Vercel Production as a Secret. Note its expiry and rotate it before it expires.

## Personal Gmail

1. Open Gmail setup on the dashboard. Copy the redirect URI ending in /api/gmail.
2. Create a Google Cloud project and enable Gmail API. Complete branding in Google Auth Platform. Choose External and add your own Gmail under Audience → Test users. Add only https://www.googleapis.com/auth/gmail.readonly in Data Access.
3. Create a Web application client. Use the exact copied URI under Authorized redirect URIs. Save GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in Vercel Production. Set the secret type for the latter.
4. Testing mode normally expires this grant in seven days. Follow Google's verification requirements if changing audiences or publishing.

## Activate and verify

Redeploy the latest production build after saving the settings. Never commit secrets or paste them in chat. Refresh /chats/, unlock, then choose Connect for one account. Confirm the account and permissions on the provider's site. If prompted for write or send access, cancel and check the registration. The redirect returns to the locked page. Unlock and choose Read inbox. Open a non-sensitive message and confirm its read status is unchanged in your mail app. Repeat with the second account.

OAuth scopes allow reading an entire mailbox. The dashboard currently lists the latest ten inbox messages and displays plain text only. HTML-only messages may show a short preview. It ignores attachments, does not load images and does not feed mail into voice, text, or AI. Refresh grants are encrypted in Twilio Sync. Do not log request bodies, authorization headers, sign-in callback query strings or tokens.

Disconnect clears the stored grant for that provider. Also revoke consent in the provider's connected apps if you want to remove access there. Disconnect before changing the AEGIS access key or phone settings because these determine storage identity and encryption. After a key loss, revoke both grants at the providers.

Run npm test for offline tests. These use fake accounts and do not verify actual provider configuration.
