# Architecture

React Native and TypeScript, with JsSIP for SIP and react-native-webrtc for
media. State lives in Zustand stores.

## Layout

| Path | What it is |
| --- | --- |
| `src/sip` | The SIP stack: `SipClient` wraps JsSIP; `transports/` carries SIP over UDP, TCP and TLS with framing per RFC 3261 section 7.5; `SipTrace` is the diagnostic trace. Knows nothing of the platform or the UI. |
| `src/store` | Plain state (accounts, calls, history, contacts, settings, dialogs). Knows nothing of SIP. |
| `src/services/CallController.ts` | Joins the two. Every call action the UI takes goes through it. Screens never import `sipClient`. |
| `src/services` | The rest of the platform side: CallKeep (Android's call UI), audio routing, permissions, the keystore, the registration notice. |
| `src/screens`, `src/components` | The UI. |
| `src/theme` | The design tokens. |
| `android/app/src/main/java` | Native modules: the foreground service that keeps the app online, the key-tone player, and the PJSIP engine's module. |
| `native/engine` | The PJSIP engine that replaces JsSIP: C++ on pjsua2, with `native/android` (JNI, built by `android/engine`) and `native/node` (for the live suites) in front of it. `websocket.cpp` is its SIP over WebSocket transport (RFC 7118), which PJSIP lacks. `src/services/PjsipEngine.ts` is its face in the app. |
| `__tests__` | Unit tests, run by `npm test` and in CI. |
| `test/integration`, `test/athenasip` | The SIP stack against live servers, from Node. See [testing](testing.md). |
| `test/asterisk` | The disposable Asterisk fixture. |

The SIP stack takes its sockets from `src/sip/transports/sockets.ts`. The
app uses React Native's TCP and UDP sockets; the tests swap in Node's, so the
same transports and framing run against real servers without a phone.

## Patches

`patches/` is applied by `patch-package` on `npm install`.

- `react-native-callkeep`: makes it load under the current React Native.
- `jssip`: fixes a timer that made it answer a quick re-INVITE with 482.
- `react-native-webrtc`: gives it a DTMF sender, for RFC 4733 digits.

## Design

- Dark only. The accent marks where you are, never approval; green, amber and
  red mean state and nothing else.
- Answer and hang up stay green and red, in fixed positions. In a video call
  the controls become one small draggable bar.
- Dialogs are the app's own (`dialogStore`), never `Alert`.
- The tokens are in [`src/theme`](../src/theme/index.ts).
