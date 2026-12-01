//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// An account as the app describes it, and the PJSIP account configuration it
// becomes. The mapping is pure so it can be tested without a SIP stack: the
// address of record and the registrar (RFC 3261 10.2), the transport
// parameter and default ports (19.1.2), the route through a server or an
// outbound proxy (loose routing, 16.12.1.1), digest credentials (22), and an
// RFC 5626 outbound registration with its reg-id and keep-alives.

#pragma once

#include <pjsua2.hpp>
#include <string>
#include <vector>

namespace athenaphone::engine {

enum class Transport { udp, tcp, tls, ws, wss };

struct IceServer {
  std::string uri;  // stun:host:port or turn:host:port?transport=udp
  std::string username;
  std::string credential;
};

// How media is protected. required: DTLS-SRTP only, so a server that refuses
// it gets no call. preferred: DTLS-SRTP offered, plain RTP accepted and, when
// the offer is refused with 488, tried once instead (the call reports it is
// not encrypted). off: plain RTP.
enum class MediaEncryption { required, preferred, off };

struct AccountSettings {
  std::string username;
  std::string domain;
  std::string authorization_user;  // empty: the username
  std::string display_name;
  Transport transport = Transport::udp;
  // ws://host[:port]/path or wss://...: where a WebSocket account connects.
  // Required for ws and wss, unused otherwise.
  std::string websocket_uri;
  std::string server;  // empty: the domain
  int port = 0;        // 0: the transport's default
  std::string outbound_proxy;
  unsigned register_expires = 300;
  unsigned keep_alive_interval = 0;  // seconds; 0: PJSIP's default
  std::vector<IceServer> ice_servers;
  MediaEncryption media_encryption = MediaEncryption::preferred;
};

// 5060 for UDP and TCP, 5061 for TLS (RFC 3261 19.1.2); 80 and 443 for WS
// and WSS, their URI schemes' (RFC 6455 section 3), since RFC 7118 gives
// SIP none of its own.
int default_port(Transport transport);

// The address of record, with the display name when there is one:
// "Name" <sip:user@domain>.
std::string address_of_record(const AccountSettings& settings);

// The REGISTER Request-URI: the domain, with no user part (RFC 3261 10.2),
// and a transport parameter for anything but UDP.
std::string registrar_uri(const AccountSettings& settings);

// The loose route every request takes to the server: the outbound proxy if
// set, else the server, at its port, with the transport and lr parameters.
// Empty when neither a server, a port nor a proxy is set, so requests follow
// the domain itself. A WebSocket account without a proxy routes to its
// WebSocket URI's host and port (RFC 7118 section 5).
std::string route_uri(const AccountSettings& settings);

// The PJSIP account configuration for these settings. Throws
// std::invalid_argument for settings no request could be built from: no
// username or domain, or a WebSocket account without a ws:// or wss:// URI
// matching its transport.
pj::AccountConfig account_config(const AccountSettings& settings, const std::string& password);

// The STUN servers among the account's ICE servers, as host:port (the port
// 3478 when none is given, RFC 5389 9): stun:host[:port] entries.
std::vector<std::string> stun_servers(const AccountSettings& settings);

// The same account for a preferred-encryption call's plain-RTP retry: the
// same identity, route and credentials, plain RTP, and no registration of its
// own.
pj::AccountConfig plain_media_config(const AccountSettings& settings, const std::string& password);

}  // namespace athenaphone::engine
