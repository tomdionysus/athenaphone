# Active

The plan: open work, highest priority first. When something lands, move it
to [`COMPLETED.md`](COMPLETED.md) under the release that shipped it.

## Resume here

**Handoff (step 7 under way: transfer in the engine done, its bindings
next; step 5 still owes a phone check).** Branch
`develop`. Start fresh; write a handoff here and ask for a /clear before
the context passes about 200k tokens.

- Done and pushed: steps 3, 4 and 6 of the engine swap, and the lost-resume
  fix (e0c55b1).
- Step 5 (video), committed on the maintainer's word once the host build,
  `engine_tests` (118 of 120, the two host-networking skips), `npm run
  check` (939, 4 todo) and `format:check` passed. Since then `npm run
  test:pjsip` (12 of 12), the Android PJSIP build and `tools/ci.sh
  android` passed. Not yet run on it: a phone (camera, both windows):
  - Build: libvpx 1.17.0 pinned (checksum matches the v1.17.0 tag's
    tree), `PJMEDIA_HAS_VIDEO`, VP9 built but not offered (PJSIP's vpx.c
    links it regardless), the AVI device kept (pjsua_vid links it). The
    Android build installs `org.pjsip.PjCamera2`/`PjCameraInfo2` to
    `build/pjsip/android-<abi>/java`, which `android/engine` compiles
    (consumer keep rules added). Both builds done on the Mac; the Android
    one needs `ANDROID_NDK_ROOT` set to the SDK's NDK (`docs/building.md`),
    since `tools/build-pjsip.sh ndk` fetches the Linux NDK only.
  - Engine: `place_call`/`answer` take video; `add_video` (a re-INVITE,
    queued like hold), `set_video_sending`, `switch_camera`;
    `CallStatus.video_offered/video/video_sending`; `media_stats(id,
    Media::video)`; `set_remote_window`/`set_preview_window` (an
    ANativeWindow on Android; PJSIP's renderer takes over the reference
    it is handed, so the engine hands it one of its own); each call keeps
    its own media setting, since PJSIP's defaults offer video to every
    call. `null_video` option: color bars and `native/engine/null_video.cpp`,
    a counting renderer, so tests run without a camera or display.
  - Tests: `native/engine/test/video_test.cpp` (8), inbound video tests in
    `inbound_test.cpp`, engine-probe `--video on`. Bindings: Node, JNI,
    Kotlin module, `PjsipVideoView` (Kotlin and `src/components`),
    `PjsipClient` and `CallScreen` (`Engine.drawsVideo`).
- Found and fixed (the abort that blocked the commit):
  `InboundTest.AVideoOfferAnsweredWithoutVideoGoesOnInAudio` aborted about
  one run in two. Cause: our answer agreed to `a=rtcp-mux`, so PJSIP cut
  the audio ICE transport down to one component; Asterisk's re-offer
  then left `a=rtcp-mux` off the audio line (a component 2 candidate),
  and building the answer, DTLS asked ICE for component 2's default
  candidate: `pj_ice_strans_get_def_cand` asserts `comp_id <= comp_cnt`.
  Any far end could abort the app this way. Fix (the maintainer's
  choice): `SipCall::onCallRxOffer` answers such a re-offer 488, which
  keeps the call's session (RFC 3261 section 14.2).
  `InboundTest.AVideoReofferAfterAnsweringWithoutVideoStaysInAudio` forces
  it on every run (engine-probe `--reinvite on`); 4 of 4 aborted before
  the fix. To report to PJSIP later, on the maintainer's word only.
- Found and fixed in the gate: `VideoTest.ThePreviewShowsTheCameraWhile
  ItHasAWindow` failed every run. A stream not sending names no camera
  (`cap_dev` is `PJMEDIA_VID_INVALID_DEV`), so the preview neither started
  nor stopped; and a preview started anew used the default renderer
  rather than the engine's (on the Mac that hung the test). The engine
  now keeps the camera its calls last sent from (or switched to) for the
  preview, and starts it on its own renderer.
- BUNDLE, measured: Asterisk (`webrtc = yes`) offers `a=group:BUNDLE`
  with audio and video on one port; PJSIP answers without the group, each
  stream on its own port, and Asterisk accepts that answer (inbound video
  test passes at the signalling level). Media both ways on such a call
  needs the fixture with host networking (Linux,
  `InboundTest.AnAnsweredVideoCallCarriesVideoBothWays`). An offer of ours
  carries no group; Asterisk's echo answers it, VP8 both ways (probe).
- Step 5 waits on a phone (camera, both windows), with the maintainer at
  the phone. The engine builds with `cmake -S native -B
  build/native -DENGINE_BUILD_TESTING=ON -DENGINE_BUILD_NODE=ON
  -DENGINE_WARNINGS_AS_ERRORS=ON`, in a fresh build directory, since
  pkg-config results are cached.
- Step 7 (the live suites on PJSIP), done so far:
  - `test/pjsip/binding.ts` dresses the Node build as `PjsipBinding`;
    `test/pjsip/liveEngines.ts` runs each live test on JsSIP and PJSIP
    (both decisions below). The Asterisk registration suite runs on both:
    15 of 15, wss on PJSIP only.
  - `test/integration/relay.ts` (a TCP relay standing in for an outbound
    proxy) and `routing.test.ts`, PJSIP only, proved three of the four
    `it.todo` gaps on the wire, and found two engine bugs, fixed:
    keep-alives on streams stayed at PJSIP's 90 s (3d5575f), and a UDP
    account sent a 2 kB INVITE by UDP (a106047). The outbound proxy
    carries requests outside a dialog; inside one they follow the route
    set (RFC 3261 12.2.1.1, the maintainer's choice). The JsSIP `it.todo`
    texts now point at these tests.
  - `InboundTest.AVideoReofferAfterAnsweringWithoutVideoStaysInAudio` now
    checks our answers to the re-offer, not the caller's leg, which
    followed Asterisk's glare timing (2b5e543, the maintainer's choice).
  - Transfer in the engine: `Engine::transfer` (REFER, RFC 3515) and
    `transfer_to_call` (Replaces, RFC 3891); `CallStatus.transfer`
    (none, pending, succeeded, failed) and `transfer_status`; on a final
    2xx NOTIFY the engine ends the call (RFC 5589 6). Native tests:
    blind to 110 and attended, with engine-probe answering as 1002 (the
    echo extension has no bridge, so Asterisk answers its REFER 400), and
    a busy target that fails and keeps the call.
- **First, before committing the transfer work** (uncommitted in the tree:
  `native/engine/engine.cpp`, `engine.h`, `test/calls_test.cpp`; its
  three transfer tests pass, and so did integration 18, `test:pjsip` 12,
  check 939 and format): the full `engine_tests` run crashed once with
  SIGSEGV (exit 139) in `VideoTest.VideoAddedToAnAudioCallFlows`. That
  test passed in the run before, and alone. lldb in batch mode cannot
  launch here (lldb-argdumper fails), so get a backtrace another way (an
  AddressSanitizer build in its own directory, or a SIGSEGV handler that
  prints one) and find the cause deterministically; the transfer change
  touches no video path, but that is to be shown, not assumed.
- Next in step 7: transfer through the bindings (Node `transfer`,
  `transferToCall`, the call's `transfer`/`transferStatus`; JNI; Kotlin;
  `src/services/PjsipEngine.ts`; `PjsipBinding`; `pjsipTypes`), then
  `PjsipClient.blindTransfer`/`attendedTransfer` (end reason
  `transferred`; a failure emits "The transfer failed", as JsSIP's
  does) with unit tests, and a live test for the RFC 5589 `it.todo`.
  Then the AthenaSIP suite on both engines, needing a node (its
  credentials only from the maintainer), with the second PJSIP party as
  a Node child process (`test/pjsip/party.ts`, not yet written).
- Then step 8 (remove JsSIP and react-native-webrtc),
  step 9 (phone checks, including hold, mute, DTMF and a provider by ear).
  Gaps: TURN unproven on the engine, IPv6 for the WebSocket transport,
  x86_64 Android build.
- Owed: nothing to other sessions. AthenaSIP fixed both server findings
  (Service-Route over TLS, the WSS Origin). The phone is on TLS and JsSIP.
- Rules learned: never repeat a test more than 10 times; force a flake's
  cause deterministically. Never commit past a failed gate.

Current release **0.6.0**: the October work (registration halts on refused
credentials, ICE servers from the server's configuration URL, a hold and
resume fix) on top of 0.5.1, which brought the project up to the group's
standards on React Native 0.88.1.

Since 0.6.0, on `develop`: builds are signed with EC P-256 keys (the
release key outside the repository), and the app trusts ISRG Root X2, which
Android 7 to 13 lack. A release build of that is on a test phone and
registers over TLS to a node with a Let's Encrypt ECDSA chain (REGISTER,
401, REGISTER, 200 in the trace). Still to check on the phone: a call each
way, and hold.

Unit coverage went from 39% to 99.7% of lines and 25% to 95.7% of branches
(floor enforced in `jest.config.js`). The tests found 21 places where the
code disagreed with the RFCs or the design, and all 21 are fixed on
`develop`, as are a declined call reading Declined and confirmations
before deleting an account or contact. 816 tests pass; 4 todo wait for
PJSIP (section 1). None of it has been on a phone yet.

**No release until PJSIP replaces JsSIP.** The engine swap follows
[`pjsip-engine.md`](pjsip-engine.md). Steps 1 and 2 are done: PJSIP builds for
Android, macOS and Linux (`tools/build-pjsip.sh`), and `native/tools/engine_probe.cpp`
proved plain RTP (Asterisk, and a commodity provider), DTLS-SRTP (Asterisk,
and through AthenaSIP over TLS); the app drives an `Engine` interface.

Step 3 is under way: `native/engine/` registers over UDP, TCP and verified
TLS, places, holds, mutes and ends calls, and applies the maintainer's media
encryption policy (per account, default preferred: DTLS-SRTP, falling back
once to plain RTP on 488 under the same call id; required; off), each call
reporting whether it is encrypted. It answers and rejects inbound calls,
sends DTMF (RFC 4733, SIP INFO, automatic) and reports DTMF received. A hold
during the DTLS handshake waits for the keys; an account's connections are
shut when it stops, so a change of trusted CA takes effect at once; the
plain-RTP retry runs from PJSIP's timer. `engine_tests`: 47 of 47 against the
Asterisk fixture, three runs. An answered inbound call's DTLS-SRTP media
needs the fixture without Docker Desktop's NAT; against the fixture with
host networking on a build machine it passes.

Finding: a resume can be lost. After an answer naming several codecs,
pjsua sends its own UPDATE to keep one ("lock codec"). A hold or resume
asked for while that UPDATE is outstanding is dropped by pjsip
("pjsip_inv_reinvite: already have an offer, new offer is ignored"): the
re-INVITE goes out with the pending SDP, still `a=sendonly`, and the call
stays held though the app is told it resumed. `engine_tests`'
AHoldRightAfterAnsweringStillLeavesMediaOnResuming caught it about once in
twenty runs. It is any offer of ours still out, not only that UPDATE, and
asking for the resume while the hold's own re-INVITE was out threw and then
aborted in pjsip ("Unable to send ACK!"). Fixed: a hold or resume is applied
from PJSIP's timer once no INVITE or UPDATE of ours is unanswered and DTLS
has its keys, the latest request winning.
AResumeAskedForWhileTheHoldIsOutStillResumes forces the case on every run:
it asks for the resume from the message trace as the hold's re-INVITE is
sent.

Open, unproven: once in five full runs (before reports from stopped
accounts were dropped), the wrong-password test saw 503 instead of 401 right
after the CA-switching test. Not reproduced since, with or without logging;
its cause is unknown.

Media takes its public address from the account's STUN servers (tested against a
STUN server of the test's own); an account without one uses none.
`engine_tests`: 52 of 52.

The engine is built for Node too (`native/node/`), and `npm run test:pjsip` runs
the integration scenarios on it: 11 of 11.

Step 4 is in: `native/engine/websocket.cpp` is an RFC 7118 transport, WS
and WSS, written on PJSIP's own sockets (PJSIP 2.17's experimental
WebSocket client verifies no certificate and allows one send at a time, so
it is not used). It asks for the `sip` subprotocol and refuses a server
that does not choose it, verifies a WSS server's certificate and name as
PJSIP's TLS transport does, masks every frame with a fresh key, fails the
connection on anything RFC 6455 says a client must, answers pings and sends
its own as keep-alives, and adds the Content-Length RFC 7118 lets a peer
leave out. Every request goes over the account's one connection to its
WebSocket server, whatever the request's target: the fixture's Asterisk
answers an INVITE with a Contact the client cannot reach, and the ACK and
BYE still go over that connection. The account's `wsUri` reaches the engine
through every binding. `engine_tests`: 100 of 100, one skip (the inbound
media test, as before); RFC 6455's examples are among them.

On the phone (release build, PJSIP on, the account switched to WSS for the
test and back after), against an AthenaSIP node over WSS with its
certificate verified: REGISTER 200, and four calls with a far end on WSS
too, each way with DTLS-SRTP and each way in plain RTP, Opus flowing both
ways in all four. One WebSocket connection carried the whole session.

Found on the way: the JsSIP engine's WSS connection to that node is refused
at the upgrade, "Expected HTTP 101 response but was '403 Forbidden'", where
the PJSIP engine's, which sends no Origin, is accepted. The node allowed
only its bare origin and refused the one React Native's WebSocket sends
(with the port); AthenaSIP has fixed it.

The engine is in the app for Android: `native/android/engine_jni.cpp` (JNI,
events as JSON), the `android/engine` library that builds it with the SDK's
CMake against `tools/build-pjsip.sh android arm64-v8a`, the
`PjsipEngine` native module, and `src/services/PjsipEngine.ts` in front of
it (unit-tested against a mocked module). `tools/ci.sh android` builds
PJSIP first when it is missing; CI installs the NDK and caches PJSIP. The
release APK builds with it, and on a phone the library loads and PJSIP's
threads attach to the JVM. The engine is arm64-v8a only; the module rejects with
`E_PJSIP_UNAVAILABLE` elsewhere. x86_64 (the emulator) comes with
`tools/build-pjsip.sh android x86_64`.

`src/sip/PjsipClient.ts` is the app's `Engine` on it (translation in
`pjsipMapping.ts`, end reasons grouped as the JsSIP engine's), and
Settings, Diagnostics, "PJSIP engine" selects it at the next start. ICE servers come from the account's configuration URL as
for JsSIP, but once, when the account starts. Gaps against `SipClient`: TURN
(the engine uses STUN only), video and transfer. The SIP trace is the
JsSIP engine's: the engine hands every message over while "Verbose SIP
logging" is on and `sipTrace` keeps and logs it, digest responses redacted;
PJSIP's own log stays below the level that prints messages unredacted.
While tracing, each call with media up gets a `[media]` line every two
seconds, as on JsSIP: codec, packets out, in and lost, jitter, and the
address the SDP published. A
Required account refuses a plain-RTP offer with 488 before it rings (the
JsSIP engine's 488 check), proven against the fixture. A registration refused (401, 407, 403) halts as on JsSIP: the
engine reports a 403's Retry-After, and PjsipClient drops the engine's
account, which PJSIP would otherwise keep retrying, until the account is
edited or the Retry-After runs out; a call up is never cut off.

The account form has the media encryption choice (Preferred, Required,
Off; stored accounts read as Preferred), which the PJSIP engine applies.

On a phone (A85, release build, setting on): the engine loads, trusts the
system roots plus ISRG Root X2 (read from Android's store into PEM by the
module, for a TLS account without its own CA), and registers over TLS to
an AthenaSIP node with a Let's Encrypt ECDSA chain: REGISTER, 401,
REGISTER, 200 in its trace. PJSIP's own log goes to logcat as
`AthenaPhoneSip`.

The first outbound call there failed, and correctly: the node's 200 to
REGISTER carried a Service-Route naming a bare IP address over TLS, PJSIP
routes the INVITE by it (RFC 3608), and a certificate cannot be verified
against a bare IP address (RFC 5922), so the TLS connection was refused
and the call ended 503. JsSIP ignores Service-Route and so never saw it.
AthenaSIP fixed it (0.14.1): on a TLS or WSS flow its Service-Route and
Record-Route name a host the certificate covers.

With that fix, on the phone on the PJSIP engine over TLS, four calls
against a far end running the Node engine, each with Opus flowing both
ways and every Route naming the server's host: phone to far end and far
end to phone with DTLS-SRTP, and both again with the far end set to plain
RTP, where the phone (Preferred) fell back to plain. No TLS verification
errors. The phone is back on JsSIP.

Still to check on the phone with PJSIP: hold, mute, DTMF, audio heard at
both ends by a person, and a provider.

## Principles

- A standards-compliant SIP softphone for Android that works with any SIP
  server or provider. No proprietary components and no hosted service in
  the middle.
- As capable as Linphone, easier to use, and standards-based. Work with
  commodity providers: UDP or TLS, plain RTP or SDES-SRTP, G.711, NAT.
- AthenaSIP is a sister project and one test server among several. It never
  sets a default or a behaviour.
- iOS is targeted but secondary.
- Nothing we run or serve uses RSA. Servers the phone connects to are
  external systems: the phone accepts their RSA certificates and suites, and
  `__tests__/rsaServer.test.ts` proves it.

## Decisions

Not reopened without asking the maintainer.

- Engine: PJSIP (pjsua2, GPLv2 or later) replaces JsSIP and
  react-native-webrtc. Liblinphone is ruled out. The spike passed:
  [`pjsip-spike.md`](pjsip-spike.md); the design is
  [`pjsip-engine.md`](pjsip-engine.md).
- The engine core is C++ on pjsua2, with thin bindings: JNI for Android,
  later Obj-C++ for iOS, and a Node binding so the live suites test the
  shipping engine. (Replaces the earlier plan of a Kotlin module.)
- PJSIP, OpenSSL and Opus for Android are built on the workstation with the
  app's own NDK: the build cluster is aarch64 and Google ships the Linux NDK
  for x86_64 only. The host builds (Linux, for the engine core and its tests)
  run on the cluster.
- Video codecs on PJSIP: VP8 from libvpx (built from source, on every
  build) and H.264 through Android's MediaCodec (PJSIP's `and_media`,
  Android only). No OpenH264.
- BUNDLE: measured in step 1 of the engine work (what PJSIP does, what
  Asterisk and AthenaSIP accept), then decided.
- Dark only. The accent marks position, never approval; green, amber and red
  mean state only.
- Answer green, hang up red, in fixed positions; in a video call the controls
  become one draggable bar.
- No `Alert`; all dialogs are the app's own.
- A missing `Content-Length` on a stream is read as an empty body.
- Tags are `x.y.z`, annotated, no `v`, cut from `main`; the tag,
  `package.json` and the Android `versionName` are one number.
- No release until the PJSIP engine replaces JsSIP: the transport gaps
  below are not shipped again.
- The live suites run each test on both engines until step 8 removes JsSIP
  (`test/pjsip/liveEngines.ts`); PJSIP skips when `engine.node` is not
  built.
- A process holds one PJSIP engine (pjsua is a singleton), so a second
  party on PJSIP in the live suites is a Node child process holding its
  own engine and `PjsipClient`, driven over IPC.

## Waits on the maintainer

- [ ] A call each way and hold on a test phone: someone has to place and
      answer them.

## Where things stand

Works on Android 12 against servers that offer WebRTC media (Asterisk with
`webrtc = yes`, AthenaSIP): registration over UDP, TCP, TLS and WS; inbound
and outbound audio calls; inbound video; hold, mute, DTMF (RFC 4733 and
INFO), blind transfer, history, contacts. Fails with commodity SIP
providers, which offer plain RTP; that is section 1. Through AthenaSIP as a
trunk, a commodity carrier's calls already work, with rtpengine converting
between plain RTP and WebRTC after the phone's 488.

Never run: iOS, outbound video, a completed call over UDP, and staying
registered unattended for hours (it did not).

## 1. Work with commodity SIP providers

- [ ] **Engine swap.** A Kotlin module exposing what `SipClient` exposes
      today (register, call, answer, hang up, hold, mute, DTMF, transfer,
      events), behind `CallController`. Build PJSIP with OpenSSL (TLS,
      DTLS-SRTP) and Opus. UI, stores, CallKeep and the background service
      stay. Turn on STUN or NAT rewriting for media: the spike's offer
      carried the phone's private address.
- [ ] **Prove audio both ways with a provider**: a call from a mobile to a
      provider number, heard at both ends. The spike only showed RTP
      arriving.
- [ ] **SIP over WebSocket for PJSIP.** PJSIP has none; write an RFC 7118
      transport before removing JsSIP, so WS and WSS accounts keep working.
      Written, passing against the fixture, and proven on the phone
      against AthenaSIP over WSS (see "Resume here"). IPv4 only for now:
      the transport types are registered without IPv6 variants.
- [ ] **WebRTC servers keep working** via PJSIP's ICE and DTLS-SRTP.
- [ ] **Rebuild on PJSIP:** video and its native view, the SIP trace and
      media stats, the 488-before-ringing check and end reasons.
- [ ] **Tests on PJSIP.** Build it for macOS and Linux so
      `test:integration` and `test:athenasip` drive the shipping engine
      again; add device runs.
- [ ] **TLS client policy on PJSIP.** Keep accepting RSA certificates and
      ECDHE-RSA from providers, and prove it again with the RSA server test.

The swap should close these, which are open in the current stack: a Contact
that is WebSocket-shaped on every transport; no `rport`; no keep-alives or
flow recovery (RFC 5626 4.4, 4.5); no DNS SRV or NAPTR (RFC 3263) or
failover; no switch to TCP for large messages; OPTIONS answered with no
capabilities; one registration at a time; codec ordering; digest edge cases.
Check each once the engine is in.

Four of these have `it.todo` tests waiting in the unit suite; turn each into
a passing test on PJSIP:

- the outbound proxy address is used for the route (RFC 3261 8.1.2), not
  only as a flag (`sipClientRegistration.test.ts`);
- CRLF keep-alives at the account's interval (RFC 5626 4.4.1)
  (`sipClientRegistration.test.ts`);
- a request over 1300 bytes moves to TCP (RFC 3261 18.1.1)
  (`udpTransport.test.ts`);
- after a successful transfer the phone leaves the call with BYE
  (`sipClientInCall.test.ts`).

## 2. Keep up with AthenaSIP

What AthenaSIP's `develop` asks of a client. Only `test/interop/up.sh
--rtpengine` in that repository runs it so far. The current engine already
copes with its Digest: two
challenges, SHA-256 then MD5, of which JsSIP keeps only the last and
answers MD5 (so MD5 must stay last there); one answer per nonce, a
`stale=true` re-challenge answered once, 423 Min-Expires retried, one
Call-ID with a rising CSeq across refreshes. Its connection limits (a
message within 30 s of connecting, idle unregistered connections closed,
64 KB messages) are met too.

- [ ] **The configuration URL needs HTTPS the phone trusts.** A release
      build forbids plain HTTP, and `fetch` trusts only the system store,
      so a node with AthenaSIP's snakeoil certificate cannot be asked.
      That is right for release: a real node has a publicly trusted
      certificate (AthenaSIP's `docs/certificates.md`, Let's Encrypt), and
      AthenaSIP plans nothing server-side. For the fixture:
      a debug-only network security config (`<debug-overrides>` trusting
      user CAs, or snakeca.crt bundled into debug builds). It only helps a
      debug build on the phone; decide.
- [ ] **The rest of the configuration**: where to signal (`websocket_uris`,
      `transports`, `nodes`), the realm's registration lifetime and
      minimum, conference prefixes and push services.
- [ ] **Failover**: register through the next node when one stops, and two
      flows with reg-id 1 and 2 on a cluster. JsSIP always sends reg-id=1
      (the console shims the second), so probably with PJSIP.
- [ ] **Conferences (RFC 4579)**: a room is `sip:<prefix><name>@realm`,
      dialled as an ordinary call; a join screen from the config's prefixes.
      Only under its Lua policy; the builtin one routes no rooms.
- [ ] **MESSAGE** (RFC 3428) sent and received; 480 shown as not delivered.
- [ ] **Presence, BLF and PUBLISH**: under Features, after the engine swap.

## 3. Stay registered

- [ ] **Vendor app killers.** Some vendors' app lockers (Blackview's
      `BvApplockService`) kill the app through its foreground service, and
      the restarted process never re-registered. Prompt for
      battery-optimisation exemption, point users at vendor whitelists,
      re-register after a reboot, and find out why the restart did not
      register.
- [ ] **Network changes**: re-register on Wi-Fi to cellular.

## 4. Defects

Those marked (current engine) belong to JsSIP or react-native-webrtc and
should be rechecked, not fixed, once PJSIP is in.

- [ ] **The whole app works over the lock screen** (`showWhenLocked` on
      `MainActivity`). Only the call screen should.
- [ ] **The call screen is invisible to `uiautomator`**, and so probably to
      TalkBack.
- [ ] **The mic is near-silent on outbound calls**: audio starts before
      Telecom settles, and focus is lost 130 ms later. Start audio on
      Telecom's audio-state callback. Seen on carrier calls. (current engine)
- [ ] **In-band DTMF** is offered in the account form but sends nothing
      in-band yet; it waits for PJSIP.
- [ ] **Every account defaults to Google's STUN server**, which discloses the
      phone's public addresses. Drop the default, or say so in the account
      form. Decide again for PJSIP, which needs STUN or NAT rewriting.
- [ ] The Bluetooth permission prompt interrupts the first call; ask at setup.
- [ ] Adding an account does not make it active.
- [ ] A long registration error crowds out the account name.
- [ ] `startVideoMuted`, `autoSpeakerOnVideo` and `vibrateOnRing` are shown
      in Settings but never used.
- [ ] No way to drop video from a call once added.
- [ ] Only a contact's first number is dialable.
- [ ] Bluetooth is offered as an audio route even when nothing is paired.
- [ ] **Answering or declining one of two ringing calls silences the other**:
      `CallController.answerCall` and `rejectCall` stop the ringtone
      outright (law 2).
- [ ] **Nothing listens to `SipClient`'s `error` event**, so a far end
      refusing video, or a transfer that failed, is never shown to the user.
- [ ] A transfer whose BYE arrives before its 2xx NOTIFY is recorded as a
      remote hang-up, not a transfer.
- [ ] The account form saves WSS with a `ws://` URI (and WS with `wss://`),
      and the WebSocket URI placeholder always shows `wss://`.
- [ ] "Clear saved password" removes the keychain password without asking.
- [ ] `docs/using.md` does not describe the Declined row in Recents.
- [ ] (current engine) JsSIP ends the whole call with 500 when a re-INVITE
      to add video gets an error response, instead of keeping the audio.
- [ ] A Jest worker fails to exit cleanly after the unit suite (with or
      without the RSA server test): a test leaves a handle open. The results
      are unaffected; find it with `--detectOpenHandles`.

## 5. Unverified

- [ ] The video-call toolbar has never been seen in a call.
- [ ] A call completed over UDP.
- [ ] The runtime permission prompts on a clean install.
- [ ] One ringing call was not auto-answered; probably a stale hot-reloaded
      copy, since fixed.

## 6. Features

- **Presence, busy-lamp field, SIP MESSAGE, message waiting**, all on PJSIP,
  after the engine swap. Scope agreed with AthenaSIP:
  - Presence (RFC 3856): subscribe per contact with pjsua2 `Buddy`, no
    resource lists (no RFC 4662 or XCAP on AthenaSIP). Publish our own
    status with PUBLISH (RFC 3903, `application/pidf+xml`, RPID kept). With
    nothing published, AthenaSIP shows open while registered.
  - Busy-lamp field (RFC 4235): `Buddy.subscribeDlgEvent`. AthenaSIP builds
    dialog state from its own call records, so the phone publishes nothing.
    Each dialog carries what call pickup with Replaces (RFC 3891) needs.
  - Message waiting (RFC 3842): AthenaSIP has no source and proxies
    `message-summary` to devices; test against a provider or Asterisk.
  - MESSAGE (RFC 3428): proxied, no store-and-forward; 480 when the other
    side has no registration, which the UI must show as not delivered.
  - Watchers must be in the same realm. Accept 200 or 202 to SUBSCRIBE
    (AthenaSIP sends 200), honour 423 Min-Expires, and expect NOTIFYs at
    most every 5 s.
  - Test against AthenaSIP's presence scenarios, and against at least one
    other server, so nothing is AthenaSIP-specific.
- Push (RFC 8599), attended transfer UI, call waiting, conferencing, an
  audio-route picker, device contacts, provisioning by URL or QR code, call
  recording, do not disturb.
- An in-app log viewer with a share sheet, and surfacing `SipClient` errors.

## 7. Release and platform

- [ ] A distributable release: see the signing key under "Waits on the
      maintainer".
- [ ] iOS: build it (needs Xcode and CocoaPods) and verify CallKit.
- [ ] Accessibility pass; a simplified mark for the notification icon;
      landscape and tablet layouts.

## Working notes

- The test phones, servers and accounts are in the gitignored
  `CLAUDE.local.md`.
- Release builds install without Metro; a debug build needs
  `adb reverse tcp:8081 tcp:8081` on every adb session, or it closes three
  seconds after launch. Over wireless adb an install takes minutes.
- Wireless debugging turns itself off after long sleep; find the port with
  `adb mdns services`.
- UDP does not survive Docker Desktop's NAT on macOS; test the fixture with
  TCP or TLS.
- One test phone also has PJSIP's sample app (`org.pjsip.pjsua2.app`) from
  the spike. Uninstall it once AthenaPhone runs on PJSIP; rebuild it from the
  spike's recipe if needed.
