//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

#include "engine/account.h"

#include <stdexcept>

#include "engine/websocket.h"

namespace athenaphone::engine {
namespace {

const char* transport_param(Transport transport) {
  switch (transport) {
    case Transport::tcp:
      return ";transport=tcp";
    case Transport::tls:
      return ";transport=tls";
    case Transport::ws:
      return ";transport=ws";
    case Transport::wss:
      return ";transport=wss";
    default:
      return "";
  }
}

// An IPv6 literal goes in brackets in a SIP URI's host (RFC 3261 25.1).
std::string host(const std::string& name) { return name.find(':') != std::string::npos && name.front() != '[' ? "[" + name + "]" : name; }

// A host with a port already given ("proxy.example.com:5070", "[::1]:5070").
bool has_port(const std::string& name) {
  auto colon = name.rfind(':');
  if (colon == std::string::npos) return false;
  if (name.front() == '[') return colon > name.find(']');
  return name.find(':') == colon;
}

std::string quoted(const std::string& text) {
  std::string out = "\"";
  for (char c : text) {
    if (c == '"' || c == '\\') out += '\\';
    out += c;
  }
  return out + "\"";
}

void validate(const AccountSettings& settings) {
  if (settings.username.empty()) throw std::invalid_argument("account has no username");
  if (settings.domain.empty()) throw std::invalid_argument("account has no domain");
  if (settings.transport == Transport::ws || settings.transport == Transport::wss) {
    auto uri = websocket::parse_uri(settings.websocket_uri);
    if (!uri) throw std::invalid_argument("a WebSocket account needs a ws:// or wss:// URI");
    if (uri->secure != (settings.transport == Transport::wss)) throw std::invalid_argument("the WebSocket URI's scheme does not match the transport");
  }
}

// turn:host:port?transport=tcp, the form ICE servers arrive in from the app.
void apply_turn(const IceServer& server, pj::AccountNatConfig& nat) {
  std::string rest = server.uri.substr(server.uri.find(':') + 1);
  auto query = rest.find('?');
  nat.turnServer = rest.substr(0, query);
  nat.turnConnType = rest.find("transport=tcp", query == std::string::npos ? rest.size() : query) != std::string::npos ? PJ_TURN_TP_TCP : PJ_TURN_TP_UDP;
  nat.turnUserName = server.username;
  nat.turnPasswordType = 0;  // plain text
  nat.turnPassword = server.credential;
  nat.turnEnabled = true;
}

}  // namespace

int default_port(Transport transport) {
  switch (transport) {
    case Transport::tls:
      return 5061;
    case Transport::ws:
      return 80;
    case Transport::wss:
      return 443;
    default:
      return 5060;
  }
}

std::string address_of_record(const AccountSettings& settings) {
  std::string uri = "sip:" + settings.username + "@" + settings.domain;
  return settings.display_name.empty() ? uri : quoted(settings.display_name) + " <" + uri + ">";
}

std::string registrar_uri(const AccountSettings& settings) { return "sip:" + settings.domain + transport_param(settings.transport); }

std::string route_uri(const AccountSettings& settings) {
  if (!settings.outbound_proxy.empty()) {
    if (settings.outbound_proxy.rfind("sip:", 0) == 0 || settings.outbound_proxy.rfind("sips:", 0) == 0) return "<" + settings.outbound_proxy + ">";
    std::string proxy =
        has_port(settings.outbound_proxy) ? settings.outbound_proxy : host(settings.outbound_proxy) + ":" + std::to_string(default_port(settings.transport));
    return "<sip:" + proxy + transport_param(settings.transport) + ";lr>";
  }
  if (settings.transport == Transport::ws || settings.transport == Transport::wss) {
    auto uri = websocket::parse_uri(settings.websocket_uri);
    if (!uri) return {};
    return "<sip:" + host(uri->host) + ":" + std::to_string(uri->port) + transport_param(settings.transport) + ";lr>";
  }
  if (settings.server.empty() && settings.port == 0) return {};
  std::string name = settings.server.empty() ? settings.domain : settings.server;
  int port = settings.port ? settings.port : default_port(settings.transport);
  return "<sip:" + host(name) + ":" + std::to_string(port) + transport_param(settings.transport) + ";lr>";
}

pj::AccountConfig account_config(const AccountSettings& settings, const std::string& password) {
  validate(settings);

  pj::AccountConfig config;
  config.idUri = address_of_record(settings);
  config.regConfig.registrarUri = registrar_uri(settings);
  config.regConfig.timeoutSec = settings.register_expires;
  if (std::string route = route_uri(settings); !route.empty()) config.sipConfig.proxies.push_back(route);

  std::string user = settings.authorization_user.empty() ? settings.username : settings.authorization_user;
  config.sipConfig.authCreds.push_back(pj::AuthCredInfo("digest", "*", user, 0, password));

  config.natConfig.sipOutboundUse = 1;
  config.natConfig.sipOutboundRegId = "1";
  if (settings.keep_alive_interval) config.natConfig.udpKaIntervalSec = settings.keep_alive_interval;

  // Media takes its public address from STUN, where the account names a
  // server; SIP relies on rport and the registrar's view (RFC 3581, 5626).
  config.natConfig.mediaStunUse = stun_servers(settings).empty() ? PJSUA_STUN_USE_DISABLED : PJSUA_STUN_USE_DEFAULT;
  config.natConfig.sipStunUse = PJSUA_STUN_USE_DISABLED;
  config.natConfig.iceEnabled = true;
  for (const IceServer& server : settings.ice_servers) {
    if (server.uri.rfind("turn:", 0) == 0) {
      apply_turn(server, config.natConfig);
      break;
    }
  }

  // DTLS-SRTP is offered first; SDES is kept so an inbound SDES offer can be
  // answered encrypted. Optional SRTP answers a plain offer in plain RTP.
  config.mediaConfig.rtcpMuxEnabled = true;
  if (settings.media_encryption == MediaEncryption::off) {
    config.mediaConfig.srtpUse = PJMEDIA_SRTP_DISABLED;
  } else {
    config.mediaConfig.srtpUse = settings.media_encryption == MediaEncryption::required ? PJMEDIA_SRTP_MANDATORY : PJMEDIA_SRTP_OPTIONAL;
    config.mediaConfig.srtpSecureSignaling = 0;
    config.mediaConfig.srtpOpt.keyings = {PJMEDIA_SRTP_KEYING_DTLS_SRTP, PJMEDIA_SRTP_KEYING_SDES};
  }
  return config;
}

std::vector<std::string> stun_servers(const AccountSettings& settings) {
  std::vector<std::string> servers;
  for (const IceServer& server : settings.ice_servers) {
    if (server.uri.rfind("stun:", 0) != 0) continue;
    std::string host = server.uri.substr(5, server.uri.find('?') == std::string::npos ? std::string::npos : server.uri.find('?') - 5);
    servers.push_back(has_port(host) ? host : host + ":3478");
  }
  return servers;
}

pj::AccountConfig plain_media_config(const AccountSettings& settings, const std::string& password) {
  pj::AccountConfig config = account_config(settings, password);
  config.regConfig.registerOnAdd = false;
  config.mediaConfig.srtpUse = PJMEDIA_SRTP_DISABLED;
  return config;
}

}  // namespace athenaphone::engine
