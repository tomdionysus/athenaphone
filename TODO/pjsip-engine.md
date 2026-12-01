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
5. **Video** on PJSIP, with its native view.
6. **Trace, media stats, end reasons, the 488-before-ringing check.**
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
