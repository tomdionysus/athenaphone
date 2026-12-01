//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// SIP over WebSocket (RFC 7118) for PJSIP, which has no such transport: the
// client side of RFC 6455, carrying one SIP message per WebSocket message,
// as the transports "WS" and "WSS".
//
// The protocol is kept apart from PJSIP so it can be tested on its own: the
// URI (RFC 6455 section 3), the opening handshake (4.1, 4.2.2), framing
// (5.2, 5.3) and what a client must refuse from a server (5.1, 5.4, 5.5,
// 8.1). The transport below it connects, verifies a WSS server's certificate
// and name as PJSIP's TLS transport does, queues what is sent while the
// connection opens, answers pings and sends its own as keep-alives.

#pragma once

#include <pjsip.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace athenaphone::engine::websocket {

// ws://host[:port][/path][?query] or wss://...; the port defaults to 80 or
// 443, the path to "/". A fragment is not allowed (RFC 6455 section 3).
struct Uri {
  bool secure = false;
  std::string host;  // without brackets for an IPv6 literal
  int port = 0;
  std::string path;  // with the query, as sent in the request line
};
std::optional<Uri> parse_uri(std::string_view text);

// Sec-WebSocket-Accept for a Sec-WebSocket-Key (RFC 6455 section 4.2.2).
std::string accept_for(std::string_view key);

// A fresh Sec-WebSocket-Key: 16 random bytes, base64 (section 4.1).
std::string new_key();

// The client's opening handshake for `uri`, asking for the "sip"
// subprotocol (RFC 7118 section 4).
std::string opening_request(const Uri& uri, std::string_view key);

// The server's answer to the opening handshake, judged as section 4.1 has a
// client judge it, and requiring the "sip" subprotocol (RFC 7118 section 4).
struct Opening {
  enum class Outcome { incomplete, accepted, refused };
  Outcome outcome = Outcome::incomplete;
  std::size_t length = 0;  // bytes of the response; what follows is frames
  std::string reason;      // why it was refused
};
Opening check_opening(std::string_view response, std::string_view key);

enum class Opcode : std::uint8_t { continuation = 0x0, text = 0x1, binary = 0x2, close = 0x8, ping = 0x9, pong = 0xA };

// One frame from client to server: final, masked with `mask` (section 5.3).
std::string encode_frame(Opcode opcode, std::string_view payload, std::array<std::uint8_t, 4> mask);

// The same, masked with a fresh key from a strong source (section 10.3).
std::string encode_frame(Opcode opcode, std::string_view payload);

// What a client reads from a server: whole messages, reassembled from their
// fragments, and the control frames, in order. The first protocol error
// ends the stream: nothing is read after it.
struct Event {
  enum class Kind { message, ping, pong, close, error };
  Kind kind;
  std::string data;        // the message, the ping's payload, the error's description
  std::uint16_t code = 0;  // a close frame's status code; 1005 when it has none
};

class Reader {
 public:
  explicit Reader(std::size_t max_message) : _max_message(max_message) {}
  std::vector<Event> feed(std::string_view bytes);

 private:
  std::size_t _max_message;
  std::string _buffer;
  std::string _message;
  bool _in_message = false;
  bool _message_is_text = false;
  bool _failed = false;
};

// A SIP message received over WebSocket with a Content-Length added when it
// has none: RFC 7118 section 5 lets a WebSocket peer leave it out, since the
// message's frame bounds it, and PJSIP's parser needs it on a stream.
std::string with_content_length(std::string_view message);

// The transport types, once register_types() has run: "WS" and "WSS",
// both reliable, WSS secure.
pjsip_transport_type_e ws_type();
pjsip_transport_type_e wss_type();

// Registers the transport types with PJSIP (once per process) and the
// factories that open connections with this endpoint's transport manager.
// Call once per endpoint, after it has started.
void register_transports(pjsip_endpoint* endpoint);

// The account now running: its WebSocket server and the CA that server's
// certificate must chain to. The client keeps one connection there and
// sends every request over it, wherever the request is addressed (RFC 7118
// section 5); a request that finds it closed opens it again, never a
// connection to an address a message named. A new target never reuses the
// last one's connection.
void set_target(const Uri& uri, const std::string& ca_pem);

}  // namespace athenaphone::engine::websocket
