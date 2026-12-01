# The PJSIP engine

The design for replacing JsSIP and react-native-webrtc with PJSIP. No
release ships before it is in. The spike that chose PJSIP is
[`pjsip-spike.md`](pjsip-spike.md).

## What it must do

Everything `SipClient` does today, through the same surface, so
`CallController`, the stores, CallKeep and the UI keep working:

- register, re-register, unregister, with the halts on 401/407/403;
- place, answer, decline, hang up, cancel; hold and resume; mute;
- DTMF by RFC 4733 or SIP INFO; blind and attended transfer;
- add and drop video; switch camera;
- the events the app consumes: registration state, call state, ended
  calls with their reason and final response, received DTMF, MESSAGE;
- the SIP trace, and per-call media state.

And what JsSIP cannot, which is why it is being replaced: plain RTP and
SDES-SRTP to commodity providers; `rport` and a Contact shaped for its
transport; STUN or NAT rewriting for media; RFC 5626 keep-alives and flow
recovery; DNS SRV and NAPTR (RFC 3263) with failover; a large request moved
to TCP (RFC 3261 18.1.1); the outbound proxy as the route; BYE after a
transfer. The unit suite holds `it.todo` tests for four of these.

## Facts it rests on

- PJSIP 2.17 (current; the spike built it for arm64 Android with its
  pjsua2 Java bindings, see the spike's recipe).
- DTLS-SRTP keying exists since 2.7, off by default
  (`PJMEDIA_SRTP_HAS_DTLS`), and needs the OpenSSL backend. Outgoing offers
  use SDES first unless the keying order is changed.
- PJSIP has no SIP over WebSocket transport; a custom transport is the known
  way (Asterisk writes its own).
- Not yet verified, settled in step 1: whether PJSIP negotiates BUNDLE, which
  browser-facing WebRTC servers may insist on; how video renders into a React
  Native view on Android.

## Measured in step 1

With `native/tools/engine_probe.cpp` (PJSIP 2.17, OpenSSL 3.5.9, Opus 1.6.1,
macOS build, null audio device), against the Asterisk fixture and an
AthenaSIP node:

- **Plain RTP** to the fixture's non-WebRTC endpoint over TCP: registered,
  answered, PCMU, 254 RTP packets out and 250 echoed back.
- **DTLS-SRTP** to the fixture's `webrtc = yes` endpoint over TCP: ICE,
  rtcp-mux and DTLS (`a=setup`, SHA-256 fingerprints) negotiated, Opus at
  48 kHz, 192 packets each way. PJSIP offers `UDP/TLS/RTP/SAVP`, not
  `SAVPF`, and Asterisk accepts it.
- **BUNDLE**: an audio-only call carries no `a=group:BUNDLE` either way, so it
  does not arise until video is offered. Measured again with video (step 5).
- PJSIP offers a text stream (`m=text`, T.140) by default; the engine turns
  it off.
- **TLS to a node with a Let's Encrypt ECDSA chain**: macOS's
  `/etc/ssl/cert.pem` lacks ISRG Root X2, as Android 7 to 13 does; with X2
  given as the CA, registration succeeds. The engine trusts X2 beside the
  system roots, as the app does today.
- **An INVITE relayed by AthenaSIP (rtpengine)** is 4985 bytes, past
  PJSIP's default `PJSIP_MAX_PKT_LEN` of 4000, and was refused with
  `PJSIP_ERXOVERFLOW`. The build sets 16384. Its first attempt still
  compiled 4000 in, because PJSIP puts the `--with-ssl` prefix's include
  directory ahead of its own and a previous install's headers sat there; the
  script now installs OpenSSL and Opus into their own prefix and builds from
  an empty tree, and the compiled limit is checked in the binary
  (`otool -tV`: `cmpq $0x4000` in `pjsip_tpmgr_receive_packet`).
- **A call through AthenaSIP**, PJSIP to PJSIP over TLS with DTLS-SRTP
  through rtpengine: answered, 155 RTP packets out and 168 in.
- PJSIP's default codec order chose Speex at 16 kHz; the engine sets the
  order (Opus first, then G.722 and G.711).
- **A commodity provider over UDP behind NAT**, plain RTP: registered, the
  voicemail call answered with PCMA, 405 RTP packets sent and 381 received
  from the provider. That the provider received ours is not shown (voicemail
  plays either way); the phone check in step 9 settles it by ear. The offer
  carried the private address (`c=IN IP4` of the LAN), which worked only
  because the provider answers to the source of our RTP: the engine needs
  STUN or NAT rewriting for media.

Step 1 is settled except BUNDLE and video rendering, which move to step 5.

## Media encryption, measured

Against the fixture's WebRTC endpoint (`webrtc = yes`) and its plain one:

| Offer | WebRTC endpoint | Plain endpoint |
| --- | --- | --- |
| Plain RTP (`RTP/AVP`) | answered | answered |
| DTLS-SRTP (`UDP/TLS/RTP/SAVP`) | answered, Opus both ways | 488 |
| SDES (`RTP/SAVP`) | 488 | 488 |
| PJSIP "optional" with DTLS first | answered | 488 |

PJSIP's optional SRTP with DTLS keying still offers `UDP/TLS/RTP/SAVP`, so
it is not optional to a plain-RTP server. No single offer is both encrypted
and accepted everywhere; the policy is the maintainer's decision.

## Shape

```
React Native (TypeScript)  CallController, stores, UI           unchanged
        |
src/sip/Engine.ts          the SipClient surface, as an interface
        |                  two implementations: JsSIP (until removed), PJSIP
        |
native bridge              Android: JNI module; later iOS (Obj-C++); Node (tests)
        |
engine core (C++)          the account, call and transport logic on pjsua2
        |
PJSIP + OpenSSL + Opus     built from pinned sources
```

`SipClient`'s public methods and events become an interface, `Engine`, and
the current class its JsSIP implementation. The app takes an `Engine`, so the
two run side by side until PJSIP passes everything, then JsSIP is removed.

## Build

PJSIP, OpenSSL 3 and libopus are built from pinned release sources, each
checked against a SHA-256 recorded in the repository, by one script
(`tools/build-pjsip.sh`) into `build/`. Nothing prebuilt is committed. Targets:
Android arm64-v8a and x86_64 (the emulator), and the host (macOS, Linux) for
the test suites. Settings that matter: TLS on OpenSSL, DTLS-SRTP on, SDES on,
Opus, G.722, G.711, video with the platform codecs, no RSA in anything we
configure.

## Steps

Each step ends with tests passing and its own commit.

1. **Settle the unknowns.** Build PJSIP with OpenSSL and Opus for the host and
   arm64; (done: Android arm64-v8a on the workstation, Linux aarch64 on
   the cluster, both with SSL and Opus detected) prove DTLS-SRTP against the Asterisk fixture (`webrtc = yes`) and
   plain RTP against a provider; find out about BUNDLE and video rendering.
   Record the answers here.
2. **`Engine` interface.** Extract it from `SipClient`; the JsSIP
   implementation and every test keep passing unchanged.
3. **Engine core and the native module**: registration first, then calls,
   then the rest of the surface, each with its tests, behind a per-account or
   build-time switch.
4. **SIP over WebSocket** for PJSIP (RFC 7118), so WS and WSS accounts work.
   (Done: `native/engine/websocket.cpp`, against the fixture and, on the
   phone, against AthenaSIP over WSS.)
5. **Video** on PJSIP, with its native view.
6. **Trace, media stats, end reasons, the 488-before-ringing check.**
   (Done: messages into `sipTrace`, redacted; `[media]` lines while
   tracing; end reasons grouped as JsSIP's; 488 before ringing under
   Required, proven against the fixture.)
7. **The live suites on PJSIP**: `test:integration` and `test:athenasip`
   drive the PJSIP engine; the four waiting `it.todo` tests pass.
8. **Remove JsSIP and react-native-webrtc**, and their patches.
9. **On a phone**: registration on every transport, calls each way with a
   commodity provider heard at both ends, hold, transfer, video.

Then the release.

## Decisions

Recorded in `ACTIVE.md` under "Decisions":

- The engine core is C++ on pjsua2 with thin bindings (JNI, later Obj-C++,
  and Node for the live suites).
- The Android builds run on the workstation with the app's NDK (the cluster
  is aarch64; the Linux NDK is x86_64 only); host builds run on the cluster.
- BUNDLE is measured in step 1, then decided.
