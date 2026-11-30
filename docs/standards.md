# Standards

What the app implements today, on its current engine (JsSIP and
react-native-webrtc).

| | |
| --- | --- |
| SIP | RFC 3261 over UDP, TCP and TLS; WebSocket per RFC 7118 |
| Authentication | Digest, MD5 (RFC 3261) |
| Registration | RFC 5626 outbound parameters (`+sip.instance`, `reg-id`) |
| Media | WebRTC: ICE, DTLS-SRTP, Opus, G.722, G.711 |
| DTMF | RFC 4733 when negotiated, else SIP INFO; either can be forced per account |
| Transfer | Blind, via REFER (RFC 3515) |
| TLS | TLS 1.2 and 1.3; verifies against the system store plus ISRG Root X2 (which Android trusts only from 14), or the account's CA; accepts the server's RSA or ECDSA certificate |

## Known gaps

- No plain RTP. Media is always WebRTC, so a server that offers plain
  RTP/AVP registers the phone and then gets a 488 on each call.
- No DNS SRV or NAPTR (RFC 3263), and no failover.
- No keep-alives or flow recovery (RFC 5626 sections 4.4 and 4.5).
- The Contact is WebSocket-shaped on every transport, and there is no
  `rport`.
- No switch to TCP for a request too large for UDP.
- No push (RFC 8599).
- In-band DTMF.

The move to the PJSIP engine is meant to close the first five; see the
[roadmap](../TODO/ACTIVE.md).
