# Completed

What each release shipped, newest first.

## Unreleased, on develop

- Builds signed with EC P-256 keys; ISRG Root X2 trusted alongside the
  system roots. On a test phone: registered over TLS (REGISTER, 401,
  REGISTER, 200).
- A Code of Conduct, a changelog, quieter CI.
- Unit coverage from 39% to 99.7% of lines and 25% to 95.7% of branches, in
  35 new test files written from the RFCs and the design, with a floor in
  `jest.config.js`.
- The 21 disagreements those tests found, fixed one commit each: in the SIP
  client (a delayed halt closes the UA; Retry-After waits for calls to end;
  unregister removes only this binding; answering until the ACK; the
  answer time kept; media failures recorded as errors; held while either
  side holds; video only once negotiated; a transfer only once its NOTIFY
  succeeds), in the call services (a cancel reported as local; a waiting
  call keeps ringing; the proximity sensor, speaker-on-video and vibrate
  settings honoured; tones silenced before audio starts; the critical-action
  lock kept), and in the UI (Answer guarded against a second press;
  HTTPS-only configuration URL; WS offered; the Ringtone switch usable;
  missed calls stay missed after Recents is opened).
- By the maintainer's decision: a declined call reads Declined, and deleting
  an account or a contact asks first.

Verified: `tools/ci.sh check` clean; 816 tests passed, 4 todo (waiting for
PJSIP), lines 99.67%, branches 95.71%. Not yet on a phone.

### The PJSIP engine so far (not yet the app's default)

- Steps 1 and 2: PJSIP 2.17 with OpenSSL, Opus and libvpx builds for
  Android, macOS and Linux (`tools/build-pjsip.sh`); `engine_probe` proved
  plain RTP and DTLS-SRTP against Asterisk, a provider and AthenaSIP.
- Step 3, `native/engine/`: registration over UDP, TCP and verified TLS;
  calls placed, answered, rejected, held, muted and ended; DTMF both ways
  (RFC 4733, SIP INFO); the media encryption policy per account
  (preferred, with one plain-RTP retry on 488; required; off); STUN for
  media's public address; a halted registration on 401, 407 and 403 with
  Retry-After. Found and fixed: a resume lost behind pjsua's codec-lock
  UPDATE (holds and resumes now go from PJSIP's timer, one offer at a
  time).
- Step 4, `native/engine/websocket.cpp`: an RFC 7118 WS and WSS transport
  of our own (PJSIP's verifies no certificate), every request over the
  account's one connection. On a phone against AthenaSIP over WSS: four
  calls, both directions, DTLS-SRTP and plain, Opus both ways.
- Step 6, the bindings: Node (`native/node/`, `npm run test:pjsip`), JNI
  and the `android/engine` library, the `PjsipEngine` module,
  `src/services/PjsipEngine.ts` and `src/sip/PjsipClient.ts`, chosen in
  Settings, Diagnostics. The SIP trace, media stats and end reasons as on
  JsSIP; the account form's media encryption choice. On a phone over TLS
  to AthenaSIP (after AthenaSIP fixed its Service-Route for TLS): four
  calls, Opus both ways, DTLS-SRTP and plain.
- Step 5, video: VP8 from libvpx, `add_video`, `set_video_sending`,
  `switch_camera`, the remote and preview windows, `PjsipVideoView`, a
  null camera and renderer for tests. Found and fixed: an abort when a
  re-offer leaves out `a=rtcp-mux` after we agreed to it (now answered
  488), and the preview not starting. BUNDLE measured: PJSIP answers
  without the group, and Asterisk accepts it. Not yet seen on a phone.
- Step 7 so far: the Asterisk registration suite runs each test on JsSIP
  and PJSIP (`test/pjsip/liveEngines.ts`). PJSIP passes three of the four
  `it.todo` gaps on the wire (`test/integration/routing.test.ts`): the
  outbound proxy (RFC 3261 8.1.2, 12.2.1.1), CRLF keep-alives at the
  account's interval (RFC 5626 4.4.1, fixed: streams kept PJSIP's 90 s),
  and a request over 1300 bytes by TCP (RFC 3261 18.1.1, fixed: a UDP
  account sent it by UDP).

Verified on the engine: `engine_tests` 118 of 120 (two skips need the
fixture with host networking), `npm run test:pjsip` 12 of 12, `npm run
check` 939 with 4 todo, `tools/ci.sh android`.

Open, unproven: once in five full runs, early on, the wrong-password test
saw 503 instead of 401 after the CA-switching test; not seen since.

## 0.6.0

Work that was on `develop` but missed 0.5.1.

- **Stop guessing.** A wrong stored password was re-sent on every
  reconnect, and ten wrong answers ban the phone's address on AthenaSIP for
  15 minutes. A 401 or 407 after credentials now halts registration until
  the account is edited; a 403 waits out its Retry-After.
- **ICE servers from the server's configuration.** An account's optional
  server configuration URL: before each call the phone fetches
  `GET /api/v1/subscriber/{realm}/config` with MD5 HTTP Digest
  (`qop=auth`) and uses its ICE servers, with live TURN credentials, falling
  back to the account's own list after 4 s or any failure. It must be HTTPS
  with a certificate the phone trusts.
- **Hold and resume.** A resume pressed while the hold was still being
  answered was dropped; the wanted hold state is now kept and applied when
  the dialog can take it.
- The badges, links and `package.json` point at the repository's current
  owner.

Verified: `tools/ci.sh check` clean; unit tests 104 of 104. Earlier, against
AthenaSIP's develop fixture from Node: `test:athenasip` 121 passed, none
failed, with the configuration fetch proven by `test/athenasip/config.test.ts`.
Not yet run on a phone.

## 0.5.1

No change to what the app does. The project brought up to the group's
standards, and React Native moved on a release.

- React Native 0.88.1 and React 19.3 (from 0.87.1 and 19.2). The iOS
  template moves to a scene delegate. The unused
  `@react-native/new-app-screen` is gone.
- The Android `versionName` and `versionCode` come from `package.json`; the
  app reported 1.0 before.
- Hosted CI on every push: header blocks, Prettier, ESLint, the typecheck,
  the unit tests with coverage to Codecov, and a release APK. CodeQL and
  Dependabot.
- `__tests__/rsaServer.test.ts` proves the TLS client connects to servers
  that present RSA certificates (ECDHE-RSA over TLS 1.2, and TLS 1.3), and
  still refuses one whose CA it does not trust.
- The Asterisk fixture's certificates are EC P-256, and its TLS and WSS
  accept only ECDHE-ECDSA with AES-GCM or ChaCha20-Poly1305.
- The README covers getting the app built, installed and online; use,
  standards, architecture, building, testing, releasing and the principles
  and laws each have a document under `docs/`. `CONTRIBUTING.md` added.
- Every source file carries the header block; Prettier covers the tests.
  Tags are now `x.y.z`, with the earlier releases retagged.
- No test phone, account, address or hostname is named in the repository.
- `npm run test:athenasip` runs against a deployed node too: which
  transports it offers, a CA file or the system roots, and its own test
  accounts come from the environment.
- The tooling's dependencies are past their advisories; `npm audit` is clean.

Verified: `tools/ci.sh check` clean; unit tests 78 of 78; the Asterisk suite
7 of 7 over UDP, TCP, TLS and WS on the P-256 fixture; a release APK built
on React Native 0.88.1.

## 0.5.0

- DTMF is sent for real: RFC 4733 when the answer negotiates
  `telephone-event`, SIP INFO otherwise, through a patch that gives
  react-native-webrtc a DTMF sender. A per-account setting forces RFC 4733,
  INFO or (not yet working) in-band. Incoming INFO DTMF is reported.
- A key tone plays on the phone for each digit pressed during a call.
- A failed call no longer leaves its media stats poller running.
- The PJSIP spike: plain-RTP calls to a commodity provider from PJSIP's sample app; write-up
  in `TODO/pjsip-spike.md`. Presence scope agreed with AthenaSIP.

Verified: the first commodity-carrier calls through AthenaSIP, inbound with
audio both ways, and RFC 4733 digits driving the carrier's voicemail; key tones
heard on the test phone. AthenaSIP 0.12.0 passed the suite 93 of 93.

## 0.4.1

No app change. Recorded two defects found in live testing.

## 0.4.0

- A call's outcome stays on screen until dismissed: Busy, No answer,
  Declined, Unavailable, Could not connect, Connection lost, or Call ended
  with its length, with the server's response; Close or Call again.
- Contacts: separate name and number fields, and editing.
- **Remain in background** (default on): a foreground service with a
  notification keeps the app online off screen.
- In a video call the controls are one small, draggable, translucent bar.
- `npm run test:athenasip`: registration on every transport and calls
  between two copies of the SIP stack through a live AthenaSIP node, with
  werift as WebRTC, in direct and TURN-relayed media.
- README rewritten for Android. Every dash is a plain hyphen.

Verified: registration over TLS and TCP from the internet to a public
AthenaSIP node behind NAT, and inbound video through rtpengine.

## 0.3.0

- An offer the phone cannot answer (plain RTP) is refused with 488 before it
  rings, instead of ringing and leaving a missed call.
- A JsSIP patch stops it answering a quick re-INVITE with 482.
- A hot reload no longer leaves the old SIP client registered.
- The CA certificate field holds a PEM, so TLS works with a private CA.
- A release build that runs without Metro.
- The SIP trace (Settings, Diagnostics): every message as sent and
  received, plus per-call media state.
- Android rings for inbound calls; outbound calls no longer wait ~40 s for
  ICE gathering.

Verified on the test phone: registration over UDP, TCP and TLS; inbound and
outbound calls with two-way audio against AthenaSIP; the first inbound video
call; the 407 challenge on UDP.

## 0.2.1

The shared AthenaSIP dark palette, with the rule that the accent marks
position, never approval. Two text colours lifted to pass 4.5:1 contrast.

## 0.2.0

The first release to complete a call: two-way Opus over DTLS-SRTP against
Asterisk, with the system call UI, hang-up and history.

- `test/asterisk`, a disposable fixture serving every transport with
  single-purpose test extensions and AMI.
- `test/integration`, the real SIP stack against it from Node.
- Dial, answer, hang up and transfer ignore repeated presses.
- Fixed: a crash on the first outbound call (a runtime permission
  CallKeep needs), one tap placing two calls, and a stop that returned
  before the socket closed.

## 0.1.0

The initial build: React Native 0.87, TypeScript, JsSIP and
react-native-webrtc. SIP over UDP, TCP, TLS and WebSocket; audio and video
calls, hold, mute, DTMF, blind and attended transfer; CallKeep for the
system call UI; passwords in the keychain; dialler, call screen, recents,
contacts, settings and account editor; app-drawn dialogs only. A
`patch-package` fix lets `react-native-callkeep` load under RN 0.87.
