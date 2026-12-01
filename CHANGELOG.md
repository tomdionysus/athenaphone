# Changelog

What each release changed for someone using or building AthenaPhone, newest
first. `TODO/COMPLETED.md` has the working record behind each.

## Unreleased

- Builds are signed with EC P-256 keys; a release key is read from the
  gitignored `android/keystore.properties`. The signature differs from
  earlier builds, so uninstall an earlier build before installing.
- The app trusts ISRG Root X2 alongside the system roots, so Android 7 to 13
  can verify servers whose Let's Encrypt chain is ECDSA throughout.
- `npm run test:athenasip` can reach a deployed node's HTTPS API.
- A Code of Conduct and this changelog.
- Unit coverage from 39% to 99.7% of lines, and 21 bugs those tests found fixed: among them an answer time overwritten by the ACK, a refused transfer recorded as transferred, unregister signing out every device, a second ringing call silenced, missed calls shown as not connected, and the Speaker for video calls and Vibrate on ring settings ignored.
- A declined call reads Declined in Recents. Deleting an account or a contact asks first. WS is offered as a transport, and the server configuration URL must be HTTPS.

## 0.6.0

- A 401 or 407 after credentials halts registration until the account is
  edited, and a 403 waits out its Retry-After, instead of retrying a wrong
  password into a ban.
- An optional server configuration URL: before each call the phone fetches
  ICE and TURN servers from the server, falling back to the account's own.
- A resume pressed while a hold was still being answered is no longer lost.

## 0.5.1

No change to what the app does.

- React Native 0.88.1 and React 19.3.
- The Android version comes from `package.json`.
- Hosted CI (checks, unit tests with coverage, a release APK), CodeQL and
  Dependabot.
- A test proves the TLS client accepts servers with RSA certificates.
- The Asterisk test fixture uses EC P-256 certificates.
- The README covers building and installing; the rest is under `docs/`.
- Tags are `x.y.z`, without a `v`.

## 0.5.0

- DTMF is sent for real: RFC 4733 when negotiated, SIP INFO otherwise, or
  either forced per account.
- A key tone plays for each digit pressed during a call.

## 0.4.1

No app change.

## 0.4.0

- A call's outcome (Busy, No answer, Declined and so on) stays on screen
  until dismissed, with Call again.
- Contacts have separate name and number fields, and can be edited.
- Remain in background keeps the app online off screen.
- In a video call the controls are one draggable bar.

## 0.3.0

- An offer the phone cannot answer (plain RTP) is refused with 488 before it
  rings.
- TLS works with a private CA pasted as PEM.
- A release build runs without Metro.
- A SIP trace under Settings, Diagnostics.
- Android rings for inbound calls; outbound calls no longer wait for ICE
  gathering.

## 0.2.1

The dark palette shared with AthenaSIP, with higher-contrast text.

## 0.2.0

The first release to complete a call: two-way Opus over DTLS-SRTP, with the
system call UI, hang-up and history.

## 0.1.0

The first build: SIP over UDP, TCP, TLS and WebSocket; audio and video
calls, hold, mute, DTMF and transfer; dialler, call screen, recents,
contacts, settings and account editor.
