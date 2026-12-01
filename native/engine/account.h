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

struct AccountSettings {
  std::string username;
  std::string domain;
  std::string authorization_user;  // empty: the username
  std::string display_name;
  Transport transport = Transport::udp;
  std::string server;  // empty: the domain
  int port = 0;        // 0: the transport's default
  std::string outbound_proxy;
  unsigned register_expires = 300;
  unsigned keep_alive_interval = 0;  // seconds; 0: PJSIP's default
  std::vector<IceServer> ice_servers;
};

// 5060 for UDP and TCP, 5061 for TLS (RFC 3261 19.1.2); WebSocket ports come
// from the URI.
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
// the domain itself.
std::string route_uri(const AccountSettings& settings);

// The PJSIP account configuration for these settings. Throws
// std::invalid_argument for settings no request could be built from, or a
// transport the engine does not carry yet.
pj::AccountConfig account_config(const AccountSettings& settings, const std::string& password);

}  // namespace athenaphone::engine
