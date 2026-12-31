# AEGIS for iPhone

This is a private owner app for iOS 17 or newer. It connects to the same
AEGIS service as the dashboard. It is source code for Xcode, unsigned.

## Install on your iPhone

1. Open the .tar.gz file on your Mac. Open AEGIS.xcodeproj in a current Xcode.
2. In Xcode Settings, add the Apple Account with your developer membership.
3. Select the AEGIS target, Signing & Capabilities, and your team. Keep automatic signing enabled. If the bundle identifier is already taken, choose your own unique identifier.
4. Connect and trust your iPhone. Enable Developer Mode on the phone if Xcode requests it. Choose it as the run destination and press Command-R.
5. Verify the service address in Alerts.swift matches your AEGIS dashboard domain. Use the private dashboard key in the app only. Never put credentials in the project or share the owner key. The app locks on backgrounding.
6. For your own TestFlight build, register the bundle ID and matching app in App Store Connect, then use Product → Archive → Distribute App → App Store Connect. Select the processed build in TestFlight. Builds expire after 90 days. The current app has owner access only. Separate accounts are needed before sharing it with other people.

## Check delivery

Use a one-time test on your own number when you are awake. Set a check-in a few minutes ahead with a five-minute wait. Reply OK before the call, then refresh to verify acknowledgment. For a second test, leave it unanswered and verify one call. These use your live Twilio account and charges apply. No medication name is needed. No response is a reminder, never evidence of a missed dose.

For appointments, connect Google Calendar in the dashboard. Pick the desired city and enter the appointment and earlier call in its local time. Verify the receipt and check the event and pending call separately. If Google Calendar already syncs to your phone, skip the calendar file. Keep an independent backup for time-critical reminders.

## Google and Apple Calendar together

On your iPhone, go to Settings → Apps → Calendar → Calendar Accounts. Add or select the same Google account you linked to AEGIS. Turn on Calendars. In the Apple Calendar app, tap Calendars and select your primary Google calendar. On iOS 17, use Settings → Calendar → Accounts. One Google event then appears in both apps without a separate iCloud copy. Skip the file import when sync is on.

For newly scheduled appointments, refresh AEGIS while the call is still pending and select Check Google & Apple Calendar. AEGIS rereads Google first. If you consent to calendar access, EventKit compares the event identifier and time locally. iOS requires full calendar access to read events. No iPhone calendar records leave the device. Disabled sync, delayed updates or differing identifiers can prevent a match. If so, open Apple Calendar and check the event manually. Verification never writes events or reschedules the call.
