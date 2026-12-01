# Testing

## Unit tests and checks: `npm run check`

Typecheck, lint and the unit tests in `__tests__`. Run it before every
commit. `npm run format:check` is the Prettier check CI also runs.

The unit tests need `openssl` on the path: `rsaServer.test.ts` makes a
throwaway RSA CA and server certificate under `build/`, to prove the TLS
client connects to servers that present RSA certificates.

## Hosted CI

Every push to `develop` or `main`, and every pull request, runs
`tools/ci.sh` on GitHub:

- `check`: the header block on every source file, Prettier, ESLint and the
  typecheck;
- `test`: the unit tests with coverage, uploaded to Codecov;
- `android`: a release APK for arm64-v8a, with the PJSIP engine, building
  PJSIP for it first unless the cached build is there;

plus CodeQL for JavaScript and TypeScript. Each step runs the same way
locally: `tools/ci.sh check`, `tools/ci.sh test`, `tools/ci.sh android`.

The suites below need live servers and are run by hand.

## The native engine: `engine_tests`

The PJSIP engine in `native/` has its own GoogleTest binary. It needs PJSIP
built for the host first (`tools/build-pjsip.sh host`, about ten minutes),
and GoogleTest installed (MacPorts or Debian's `libgtest-dev`):

```bash
tools/build-pjsip.sh host
cmake -S native -B build/native -DENGINE_BUILD_TESTING=ON
cmake --build build/native -j4
build/native/engine_tests
```

The account tests, and the WebSocket protocol tests (RFC 6455's examples:
the handshake, framing, and what a client must refuse), need nothing else.
The registration, call and WebSocket connection tests use the Asterisk
fixture below and skip when it is not running; `ENGINE_TEST_SERVER` names its
address (default 127.0.0.1) and `ENGINE_TEST_CA` its CA (default
`test/asterisk/tls/ca.crt`). An answered inbound call's media test also needs the fixture without Docker
Desktop's NAT, which drops the engine's DTLS handshake when it answers: run
the fixture with host networking on a Linux machine
(`docker compose -f docker-compose.yml -f docker-compose.host.yml up -d`,
with that machine's address as `ASTERISK_EXTERNAL_IP`) and name it with
`ENGINE_TEST_SERVER`. The test skips, saying so, otherwise.
`build/native/engine-probe` registers one account
and places or answers one call against any server, printing the SDP, the
codec and the RTP packet counts.

## The PJSIP engine from Node: `npm run test:pjsip`

The engine built for Node (`native/node/engine_node.cpp`) runs the
`test:integration` scenarios against the Asterisk fixture: registration on
UDP, TCP, verified TLS, WS and verified WSS, a 401, an unreachable server and unregistering,
and calls with encrypted Opus, busy and hold. Build it first:

```bash
cmake -S native -B build/native -DENGINE_BUILD_NODE=ON
cmake --build build/native --target engine_node
npm run test:pjsip
```

It skips, saying so, when the module or the fixture is missing.

## The SIP stack against live servers

Both suites run the app's own SIP stack from Node: the shipping `SipClient`,
transports and framing, with Node's `dgram`, `net` and `tls` swapped in for
the React Native sockets. No phone, emulator or Metro. Each skips itself,
rather than failing, when its server is not reachable.

### Asterisk: `npm run test:integration`

Registration over UDP, TCP, TLS and WS against the fixture in
[`test/asterisk`](../test/asterisk/README.md), plus a bad password, an
unreachable server and a clean unregister.

```bash
test/asterisk/scripts/generate-certs.sh 127.0.0.1
cd test/asterisk && docker compose up -d && cd -
npm run test:integration
```

The fixture's certificates are EC P-256, and its TLS accepts only ECDHE-ECDSA
with AES-GCM or ChaCha20-Poly1305.

### AthenaSIP: `npm run test:athenasip`

AthenaPhone's part of the combined suite in the AthenaSIP repository
(`test/suite/run.sh`), which starts a node and exports its details as
`ATHENA_INTEROP_*`. The script never starts or stops a server, and it
expects the AthenaSIP checkout beside this one (`../athenasip`), whose test
CA it trusts.

- Registration over UDP, TCP, TLS, WS and WSS; TLS refused against the wrong
  CA; RFC 5626 outbound parameters; 401 on a bad password; unregister; the
  node's 555 for RFC 8599 push parameters; re-registration after a node
  restart (when `ATHENA_SUITE_RESTART_CMD` is set).
- Calls between two subscribers through the node: media both ways, hold and
  resume, DTMF over INFO, BYE from each end, CANCEL, and 486 reported as
  busy.

Against a deployed node rather than the runner's, describe the node in the
environment before `npm run test:athenasip`:

| Variable | Meaning |
| --- | --- |
| `ATHENA_INTEROP_PUBLIC_ADDRESS`, `ATHENA_INTEROP_REALM` | The host to dial and the SIP domain |
| `ATHENA_INTEROP_TRANSPORTS` | The transports it offers, such as `tls,wss`; tests for the others are skipped, and TLS stands in for TCP |
| `ATHENA_INTEROP_TLS_PORT`, `ATHENA_INTEROP_WSS_PORT` | Its ports |
| `ATHENA_INTEROP_API_URL` | Its API's base URL, such as `https://node.example.com`; the fixture's plain HTTP port by default |
| `ATHENA_INTEROP_CA` | A PEM file its certificate chains to, or `system` for a public certificate |
| `ATHENA_INTEROP_OWN_SUBSCRIBERS`, `ATHENA_INTEROP_PASSWORD` | The two subscribers to register as, and their password |

Calls use [werift](https://github.com/shinyoshiaki/werift-webrtc) as WebRTC
and a fake microphone that sends RTP; `test/athenasip/media.ts` covers the
three things werift needs that the phone's libwebrtc does not. RFC 4733 DTMF
is not covered, as werift has no DTMF sender.

Results go to `$ATHENA_SUITE_RESULTS/phone/`: `summary.json`, the SIP traces
and the Jest reports. The script exits 0 only if nothing failed.

## On a phone

What only a phone can show (audio heard at both ends, ringing with the
screen off, the call UI, Bluetooth) is tested by hand on a release build:
register, check a fresh REGISTER 200 in the SIP trace, then call in and out.
