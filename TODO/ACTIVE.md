# Active

The plan: open work, highest priority first. When something lands, move it
to [`COMPLETED.md`](COMPLETED.md) under the release that shipped it.

## Resume here

**Handoff: development is shelved on the maintainer's word; testing only,
until the PJSIP fault below is settled.** Branch `develop`. Start fresh;
write a handoff here and ask for a /clear before the context passes about
200k tokens.

- **Proven: PJSIP 2.17 crashes when a call is hung up while video is being
  added to it.** `call_add_video` creates the video's ICE transport
  synchronously; while ICE gathers candidates, `create_ice_media_transport`
  lets go of the dialog and PJSUA locks and runs `pjsua_handle_events` in a
  loop (`pjsua_media.c` 1377-1400). A hang-up or BYE handled in that loop
  ends the call, and `reset_call` zeroes the call's slot, `media_prov`
  included. The fix PJSIP made for its ticket #1759 then returns
  `PJ_ECANCELLED` (line 1402), and the caller's error path,
  `pjsua_call_media_init` line 2202, calls `pjsua_set_media_tp_state`,
  which reads `call_med->call->hanging_up` through the zeroed pointer:
  SIGSEGV at address 0x532c (`pjsua_media.c` 1916).
  - Forced on every run by `native/engine/test/add_video_race_test.cpp`
    (uncommitted): its own STUN server goes quiet once the audio call is
    up, video is added, and the test hangs up during PJSIP's wait. It dies
    with signal 11 on the first run, in a gtest death-test child, so the
    rest of the suite runs on. `ENGINE_TEST_IN_PROCESS=1` runs the scenario
    in the test process, for a debugger.
  - A source-level trace (PJSIP built `-O0 -g` in `build/pjsip/host-debug`,
    the engine against it in `build/native-debug`, lldb attached, since it
    cannot launch here) shows the same frames, address and status as the
    crash that showed up in `VideoTest.VideoAddedToAnAudioCallFlows` (2 of
    8 full runs): `status = PJ_ECANCELLED`, `call_med->call == NULL`,
    `call_med->tp == NULL`, on the timer path from our `apply_wanted`.
  - In the suite, something ends the call during that wait: not yet
    identified, and not needed to establish the fault.
  - The transfer work had no part in it: the scenario runs no transfer code.
- **Next: the maintainer said that if PJSIP is at fault, a C++20 port
  follows.** It is. Ask the maintainer what the port covers and how it is
  planned before writing any of it (see Decisions). Nothing is reported to
  PJSIP without the maintainer's word.
- Uncommitted in the tree, all held while development is shelved:
  - Transfer in the engine (`engine.cpp`, `engine.h`, `test/calls_test.cpp`):
    `Engine::transfer` (REFER, RFC 3515) and `transfer_to_call` (Replaces,
    RFC 3891); `CallStatus.transfer` and `transfer_status`; the engine ends
    the call on a final 2xx NOTIFY (RFC 5589 6). Three native tests pass
    (blind, attended, busy target), with engine-probe answering as 1002.
  - `VideoTest.VideoThatCannotBeSetUpLeavesTheAudioCallAsItWas` (holds the
    RTP ports so the video's transport cannot be made; passes).
  - `add_video_race_test.cpp` and its line in `native/CMakeLists.txt`
    (fails: the PJSIP crash).
  - The last full `engine_tests` on the debug build: 122 passed, 2 skipped.
- Scratch under `build/` for this: `native-asan` (AddressSanitizer dies in
  MacPorts googletest's startup, before any engine code: useless here),
  `native-debug`, `pjsip/host-debug` (its `deps` links to the host build's),
  `pjsip-read` (PJSIP sources unpacked for reading), and the run logs.
- Step 5 (video) still owes a phone check (camera, both windows), with the
  maintainer at the phone.
- When development resumes, step 7 goes on: transfer through the bindings
  (Node, JNI, Kotlin, `PjsipEngine.ts`, `PjsipBinding`, `pjsipTypes`), then
  `PjsipClient.blindTransfer`/`attendedTransfer` (end reason `transferred`;
  a failure emits "The transfer failed") with unit tests and a live test
  for the RFC 5589 `it.todo`; then the AthenaSIP suite on both engines,
  needing a node (credentials only from the maintainer), with the second
  PJSIP party as a Node child process (`test/pjsip/party.ts`). Then step 8
  (remove JsSIP and react-native-webrtc) and step 9 (phone checks: hold,
  mute, DTMF, a provider by ear). Gaps: TURN, IPv6 for the WebSocket
  transport, the x86_64 Android build.
- Owed: nothing to other sessions.
- Rules learned: never repeat a test more than 10 times; force a flake's
  cause deterministically. Never commit past a failed gate. lldb here only
  attaches (`lldb -p`); launching fails.

Current release **0.6.0**. **No release until PJSIP replaces JsSIP.** What
has landed on `develop` since is in [`COMPLETED.md`](COMPLETED.md); the
engine plan is [`pjsip-engine.md`](pjsip-engine.md).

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
- If PJSIP is at fault for the crash in adding video (it is, see "Resume
  here"), a C++20 port follows: the maintainer's word. What it covers and
  how it is planned are to be agreed with the maintainer before any of it
  is written. Development is shelved until then.

## Waits on the maintainer

- [ ] A call each way and hold on a test phone: someone has to place and
      answer them.

## Where things stand

The shipping engine is still JsSIP; the PJSIP engine is in the app behind a
setting (Settings, Diagnostics) and is described in "Resume here" and
`COMPLETED.md`. On JsSIP, it works on Android 12 against servers that offer WebRTC media (Asterisk with
`webrtc = yes`, AthenaSIP): registration over UDP, TCP, TLS and WS; inbound
and outbound audio calls; inbound video; hold, mute, DTMF (RFC 4733 and
INFO), blind transfer, history, contacts. Fails with commodity SIP
providers, which offer plain RTP; that is section 1. Through AthenaSIP as a
trunk, a commodity carrier's calls already work, with rtpengine converting
between plain RTP and WebRTC after the phone's 488.

Never run: iOS, outbound video, a completed call over UDP, and staying
registered unattended for hours (it did not).

## 1. Work with commodity SIP providers

- [ ] **Engine swap.** A C++ engine on pjsua2 with thin bindings (Node,
      JNI and Kotlin), behind the app's `Engine` interface and
      `CallController`, per [`pjsip-engine.md`](pjsip-engine.md). Steps
      1 to 6 are in; step 7 (the live suites on PJSIP) is under way; then
      step 8 (remove JsSIP and react-native-webrtc) and step 9 (phone
      checks). Held while the PJSIP fault in "Resume here" is settled.
- [ ] **Prove audio both ways with a provider**: a call from a mobile to a
      provider number, heard at both ends. The spike only showed RTP
      arriving.
- [ ] **SIP over WebSocket for PJSIP.** PJSIP has none; write an RFC 7118
      transport before removing JsSIP, so WS and WSS accounts keep working.
      Written, passing against the fixture, and proven on the phone
      against AthenaSIP over WSS (see `COMPLETED.md`). IPv4 only for now:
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

Four of these have `it.todo` tests waiting in the unit suite. PJSIP passes
the first three on the wire (`test/integration/routing.test.ts`):

- the outbound proxy carries every request outside a dialog, those inside
  following the route set (RFC 3261 8.1.2, 12.2.1.1)
  (`sipClientRegistration.test.ts`);
- CRLF keep-alives at the account's interval (RFC 5626 4.4.1)
  (`sipClientRegistration.test.ts`);
- a request over 1300 bytes moves to TCP (RFC 3261 18.1.1)
  (`udpTransport.test.ts`);
- open: after a successful transfer the phone leaves the call with BYE
  (RFC 5589 6) (`sipClientInCall.test.ts`); the engine does it, uncommitted,
  and a live test is still to be written.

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
should be rechecked, not fixed, once PJSIP is in. Those marked (PJSIP) are
in PJSIP 2.17 itself; neither is reported upstream without the
maintainer's word.

- [ ] (PJSIP) **A hang-up while video is being added crashes the app**
      (SIGSEGV): see "Resume here". Forced by
      `native/engine/test/add_video_race_test.cpp`. No workaround yet.
- [x] (PJSIP) A re-offer that leaves out `a=rtcp-mux` after we agreed to
      it aborts in `pj_ice_strans_get_def_cand`. Worked around: the engine
      answers such a re-offer 488 (RFC 3261 14.2), forced by
      `InboundTest.AVideoReofferAfterAnsweringWithoutVideoStaysInAudio`.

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
