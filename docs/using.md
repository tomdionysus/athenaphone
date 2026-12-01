# Using the app

## Accounts

**Settings, Add account**, then tap the account to make it active. Only the
active account registers.

| Field | Notes |
| --- | --- |
| Transport | UDP, TCP, TLS, WS or WSS. Choose it first: it sets the default port. |
| Server, port | The host to connect to, if it is not the domain. Ports default to 5060 for UDP and TCP and 5061 for TLS. |
| Domain | The SIP domain, the right-hand side of your address. |
| Username, password | The digest credentials. The password is kept in the Android Keystore. |
| WebSocket URI | For WS and WSS, such as `wss://pbx.example.com:8089/ws`. |
| CA certificate | A PEM for a server whose certificate comes from a private CA. |
| Server configuration URL | Optional, for a server that tells its clients what to use, such as AthenaSIP's API (`https://<node>:8443`). Before each call the phone asks it for ICE and TURN servers, signed with the account's password, and falls back to the account's own list. It must be HTTPS with a certificate the phone trusts. |
| DTMF | Auto sends RFC 4733 when the call negotiates it and SIP INFO otherwise. RFC 4733 behaves the same, falling back to SIP INFO so no digit is lost. INFO always uses SIP INFO. In-band is offered, but this engine cannot make the tones yet, so it is sent as Auto. |

TLS verifies the server against the system trust store, or against the
account's CA when one is given. There is no way to skip verification.

## Staying online

**Remain in background** (Settings, on by default) runs a foreground service
with a notification while an account is online, so calls arrive when the app
is not on screen. Some phones still kill it:

- exempt AthenaPhone from battery optimisation;
- on phones with an app locker, lock it in the recent-apps view.

## Calls

Inbound calls ring through Android's own call screen. The in-call screen
offers mute, hold, speaker, the keypad, video and blind transfer. A call that
ends shows its outcome, such as Busy, Declined or Call ended with its length,
until you close it or call again.

An offer the phone cannot answer, such as plain RTP, is refused with 488
before the phone rings.

## Security

- Passwords live in the Android Keystore through `react-native-keychain`,
  never in app storage.
- Prefer TLS or WSS. UDP, TCP and `ws://` send signalling in the clear.
- Media is encrypted (DTLS-SRTP). On the PJSIP engine the account's
  **Media encryption** choice applies: Preferred (encrypted, plain RTP only
  when the far end cannot encrypt), Required (encrypted or no call), or Off.

## SIP trace

**Settings, Diagnostics, Verbose SIP logging** writes every SIP message, as
sent and received, and each call's media state, to the console. Capture it
with:

```bash
adb logcat -s ReactNativeJS
```

## The PJSIP engine

**Settings, Diagnostics, PJSIP engine** runs calls on the engine that is
replacing JsSIP, from the next time the app starts. It is for trying that
engine while it is built: it has no video or transfer yet. Its SIP messages
are in the trace above, as JsSIP's are, digest responses redacted; the
engine's own log is under `adb logcat -s AthenaPhoneSip`. It needs a 64-bit
ARM phone; elsewhere the app stays on JsSIP.
