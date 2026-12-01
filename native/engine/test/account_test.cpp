//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// What an account becomes in PJSIP, from RFC 3261 and RFC 5626:
//   10.2      REGISTER's Request-URI is the domain, without a user part
//   16.12.1.1 a route through a server or proxy is a loose route (lr)
//   19.1.2    transport parameter; default ports 5060, and 5061 for TLS
//   22        digest credentials, for any realm the server challenges with
//   25.1      a display name is a quoted-string, its quotes escaped
//   RFC 5626  an outbound registration: reg-id 1, and keep-alives

#include "engine/account.h"

#include <gtest/gtest.h>

#include <stdexcept>

namespace athenaphone::engine {
namespace {

AccountSettings settings(Transport transport = Transport::udp) {
  AccountSettings s;
  s.username = "1001";
  s.domain = "example.com";
  s.transport = transport;
  return s;
}

TEST(Account, DefaultPortsAre5060And5061ForTls) {
  EXPECT_EQ(default_port(Transport::udp), 5060);
  EXPECT_EQ(default_port(Transport::tcp), 5060);
  EXPECT_EQ(default_port(Transport::tls), 5061);
}

TEST(Account, AddressOfRecordIsUserAtDomain) { EXPECT_EQ(address_of_record(settings()), "sip:1001@example.com"); }

TEST(Account, AddressOfRecordQuotesTheDisplayName) {
  AccountSettings s = settings();
  s.display_name = "Front \"Desk\" \\ Two";
  EXPECT_EQ(address_of_record(s), "\"Front \\\"Desk\\\" \\\\ Two\" <sip:1001@example.com>");
}

TEST(Account, RegistrarIsTheDomainWithoutAUserPart) {
  EXPECT_EQ(registrar_uri(settings(Transport::udp)), "sip:example.com");
  EXPECT_EQ(registrar_uri(settings(Transport::tcp)), "sip:example.com;transport=tcp");
  EXPECT_EQ(registrar_uri(settings(Transport::tls)), "sip:example.com;transport=tls");
}

TEST(Account, NoRouteWhenRequestsFollowTheDomain) { EXPECT_EQ(route_uri(settings()), ""); }

TEST(Account, RoutesThroughTheServerAtItsDefaultPort) {
  AccountSettings s = settings(Transport::tcp);
  s.server = "pbx.example.com";
  EXPECT_EQ(route_uri(s), "<sip:pbx.example.com:5060;transport=tcp;lr>");
  s.transport = Transport::tls;
  EXPECT_EQ(route_uri(s), "<sip:pbx.example.com:5061;transport=tls;lr>");
}

TEST(Account, RoutesThroughTheDomainWhenOnlyAPortIsGiven) {
  AccountSettings s = settings(Transport::udp);
  s.port = 5080;
  EXPECT_EQ(route_uri(s), "<sip:example.com:5080;lr>");
}

TEST(Account, BracketsAnIpv6Server) {
  AccountSettings s = settings();
  s.server = "2001:db8::1";
  EXPECT_EQ(route_uri(s), "<sip:[2001:db8::1]:5060;lr>");
}

TEST(Account, AnOutboundProxyTakesPrecedenceOverTheServer) {
  AccountSettings s = settings(Transport::tcp);
  s.server = "pbx.example.com";
  s.outbound_proxy = "proxy.example.com:5070";
  EXPECT_EQ(route_uri(s), "<sip:proxy.example.com:5070;transport=tcp;lr>");
}

TEST(Account, AnOutboundProxyGivenAsAUriIsKept) {
  AccountSettings s = settings();
  s.outbound_proxy = "sip:proxy.example.com;lr";
  EXPECT_EQ(route_uri(s), "<sip:proxy.example.com;lr>");
}

TEST(Account, ConfigurationCarriesTheIdentityRegistrarAndRoute) {
  AccountSettings s = settings(Transport::tcp);
  s.server = "pbx.example.com";
  s.register_expires = 120;
  pj::AccountConfig config = account_config(s, "secret");
  EXPECT_EQ(config.idUri, "sip:1001@example.com");
  EXPECT_EQ(config.regConfig.registrarUri, "sip:example.com;transport=tcp");
  EXPECT_EQ(config.regConfig.timeoutSec, 120u);
  ASSERT_EQ(config.sipConfig.proxies.size(), 1u);
  EXPECT_EQ(config.sipConfig.proxies[0], "<sip:pbx.example.com:5060;transport=tcp;lr>");
}

TEST(Account, CredentialsAnswerAnyRealmWithTheAuthorizationUser) {
  AccountSettings s = settings();
  pj::AccountConfig config = account_config(s, "secret");
  ASSERT_EQ(config.sipConfig.authCreds.size(), 1u);
  EXPECT_EQ(config.sipConfig.authCreds[0].scheme, "digest");
  EXPECT_EQ(config.sipConfig.authCreds[0].realm, "*");
  EXPECT_EQ(config.sipConfig.authCreds[0].username, "1001");
  EXPECT_EQ(config.sipConfig.authCreds[0].data, "secret");

  s.authorization_user = "auth-1001";
  EXPECT_EQ(account_config(s, "secret").sipConfig.authCreds[0].username, "auth-1001");
}

TEST(Account, RegistersAsAnOutboundClientWithRegIdOne) {
  pj::AccountConfig config = account_config(settings(), "secret");
  EXPECT_EQ(config.natConfig.sipOutboundUse, 1);
  EXPECT_EQ(config.natConfig.sipOutboundRegId, "1");
}

TEST(Account, KeepsTheBindingAliveAtTheAccountsInterval) {
  AccountSettings s = settings();
  s.keep_alive_interval = 25;
  EXPECT_EQ(account_config(s, "secret").natConfig.udpKaIntervalSec, 25u);
}

TEST(Account, UsesTheFirstTurnServerWithItsCredentials) {
  AccountSettings s = settings();
  s.ice_servers = {{"stun:stun.example.com:3478", "", ""}, {"turn:turn.example.com:3478?transport=tcp", "user", "pass"}};
  pj::AccountConfig config = account_config(s, "secret");
  EXPECT_TRUE(config.natConfig.iceEnabled);
  EXPECT_TRUE(config.natConfig.turnEnabled);
  EXPECT_EQ(config.natConfig.turnServer, "turn.example.com:3478");
  EXPECT_EQ(config.natConfig.turnConnType, PJ_TURN_TP_TCP);
  EXPECT_EQ(config.natConfig.turnUserName, "user");
  EXPECT_EQ(config.natConfig.turnPassword, "pass");
}

TEST(Account, StunServersAreTheStunIceServersWithTheDefaultPort) {
  AccountSettings s = settings();
  s.ice_servers = {{"stun:stun.example.com", "", ""}, {"turn:turn.example.com:3478", "u", "p"}, {"stun:stun2.example.com:3479", "", ""}};
  EXPECT_EQ(stun_servers(s), (std::vector<std::string>{"stun.example.com:3478", "stun2.example.com:3479"}));
}

TEST(Account, MediaUsesStunWhereTheAccountNamesAServerAndSipUsesRport) {
  AccountSettings s = settings();
  s.ice_servers = {{"stun:stun.example.com", "", ""}};
  pj::AccountConfig config = account_config(s, "secret");
  EXPECT_EQ(config.natConfig.mediaStunUse, PJSUA_STUN_USE_DEFAULT);
  EXPECT_EQ(config.natConfig.sipStunUse, PJSUA_STUN_USE_DISABLED);
}

// Not an earlier account's servers: the engine's STUN list is shared.
TEST(Account, MediaUsesNoStunWhereTheAccountNamesNone) { EXPECT_EQ(account_config(settings(), "secret").natConfig.mediaStunUse, PJSUA_STUN_USE_DISABLED); }

TEST(Account, RefusesAnAccountWithoutAUserOrDomain) {
  AccountSettings s = settings();
  s.username.clear();
  EXPECT_THROW(account_config(s, "secret"), std::invalid_argument);
  s = settings();
  s.domain.clear();
  EXPECT_THROW(account_config(s, "secret"), std::invalid_argument);
}

TEST(Account, RefusesAWebSocketAccountWithoutAWebSocketUri) {
  EXPECT_THROW(account_config(settings(Transport::ws), "secret"), std::invalid_argument);
  EXPECT_THROW(account_config(settings(Transport::wss), "secret"), std::invalid_argument);
}

// RFC 7118: the transport parameter is "ws" or "wss" (section 7), and a
// client sends everything over its one WebSocket connection, so requests
// route to the WebSocket server's host and port.
AccountSettings websocket(Transport transport, const std::string& uri) {
  AccountSettings s = settings(transport);
  s.websocket_uri = uri;
  return s;
}

TEST(Account, DefaultPortsAre80And443ForWebSocket) {
  EXPECT_EQ(default_port(Transport::ws), 80);
  EXPECT_EQ(default_port(Transport::wss), 443);
}

TEST(Account, AWebSocketAccountRegistersWithTheTransportParameter) {
  EXPECT_EQ(registrar_uri(websocket(Transport::ws, "ws://pbx.example.com:8088/ws")), "sip:example.com;transport=ws");
  EXPECT_EQ(registrar_uri(websocket(Transport::wss, "wss://pbx.example.com/ws")), "sip:example.com;transport=wss");
}

TEST(Account, AWebSocketAccountRoutesToItsWebSocketServer) {
  EXPECT_EQ(route_uri(websocket(Transport::ws, "ws://pbx.example.com:8088/ws")), "<sip:pbx.example.com:8088;transport=ws;lr>");
  EXPECT_EQ(route_uri(websocket(Transport::wss, "wss://pbx.example.com/ws")), "<sip:pbx.example.com:443;transport=wss;lr>");
  EXPECT_EQ(route_uri(websocket(Transport::wss, "wss://[2001:db8::1]:7443/")), "<sip:[2001:db8::1]:7443;transport=wss;lr>");
}

TEST(Account, AnOutboundProxyTakesPrecedenceOverTheWebSocketServer) {
  AccountSettings s = websocket(Transport::wss, "wss://pbx.example.com/ws");
  s.outbound_proxy = "proxy.example.com:7443";
  EXPECT_EQ(route_uri(s), "<sip:proxy.example.com:7443;transport=wss;lr>");
}

TEST(Account, RefusesAWebSocketUriWhoseSchemeIsNotTheTransports) {
  EXPECT_THROW(account_config(websocket(Transport::wss, "ws://pbx.example.com/ws"), "secret"), std::invalid_argument);
  EXPECT_THROW(account_config(websocket(Transport::ws, "wss://pbx.example.com/ws"), "secret"), std::invalid_argument);
  EXPECT_THROW(account_config(websocket(Transport::wss, "https://pbx.example.com/ws"), "secret"), std::invalid_argument);
  EXPECT_NO_THROW(account_config(websocket(Transport::wss, "wss://pbx.example.com/ws"), "secret"));
}

// Media encryption (the maintainer's policy, TODO/pjsip-engine.md): DTLS-SRTP
// keying (RFC 5763/5764) offered first whenever encryption is wanted.
TEST(Account, RequiredEncryptionOffersAndAcceptsOnlySrtp) {
  AccountSettings s = settings();
  s.media_encryption = MediaEncryption::required;
  pj::AccountConfig config = account_config(s, "secret");
  EXPECT_EQ(config.mediaConfig.srtpUse, PJMEDIA_SRTP_MANDATORY);
  ASSERT_FALSE(config.mediaConfig.srtpOpt.keyings.empty());
  EXPECT_EQ(config.mediaConfig.srtpOpt.keyings.front(), PJMEDIA_SRTP_KEYING_DTLS_SRTP);
}

TEST(Account, PreferredEncryptionOffersDtlsFirstAndAcceptsPlainRtp) {
  AccountSettings s = settings();
  s.media_encryption = MediaEncryption::preferred;
  pj::AccountConfig config = account_config(s, "secret");
  EXPECT_EQ(config.mediaConfig.srtpUse, PJMEDIA_SRTP_OPTIONAL);
  ASSERT_FALSE(config.mediaConfig.srtpOpt.keyings.empty());
  EXPECT_EQ(config.mediaConfig.srtpOpt.keyings.front(), PJMEDIA_SRTP_KEYING_DTLS_SRTP);
}

TEST(Account, PreferredIsTheDefault) { EXPECT_EQ(AccountSettings{}.media_encryption, MediaEncryption::preferred); }

TEST(Account, EncryptionOffMeansPlainRtp) {
  AccountSettings s = settings();
  s.media_encryption = MediaEncryption::off;
  EXPECT_EQ(account_config(s, "secret").mediaConfig.srtpUse, PJMEDIA_SRTP_DISABLED);
}

TEST(Account, ThePlainMediaAccountIsTheSameIdentityWithoutRegistrationOrSrtp) {
  AccountSettings s = settings(Transport::tcp);
  s.server = "pbx.example.com";
  pj::AccountConfig plain = plain_media_config(s, "secret");
  pj::AccountConfig main = account_config(s, "secret");
  EXPECT_EQ(plain.idUri, main.idUri);
  EXPECT_EQ(plain.sipConfig.proxies, main.sipConfig.proxies);
  ASSERT_EQ(plain.sipConfig.authCreds.size(), 1u);
  EXPECT_EQ(plain.sipConfig.authCreds[0].username, "1001");
  EXPECT_FALSE(plain.regConfig.registerOnAdd);
  EXPECT_EQ(plain.mediaConfig.srtpUse, PJMEDIA_SRTP_DISABLED);
}

}  // namespace
}  // namespace athenaphone::engine
