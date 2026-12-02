//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// SIP over WebSocket, from the RFCs:
//   RFC 6455 3      ws and wss URIs, their default ports, no fragment
//   RFC 6455 4.1    the client's opening handshake, and what it must refuse
//                   in the server's answer
//   RFC 6455 4.2.2  Sec-WebSocket-Accept (the example in section 1.3)
//   RFC 6455 5      framing: client frames masked, server frames not; the
//                   examples in section 5.7; control frames; fragmentation
//   RFC 6455 8.1    a text message that is not UTF-8 fails the connection
//   RFC 7118 4      the "sip" subprotocol
//   RFC 7118 5      one SIP message per WebSocket message; Content-Length
//                   optional
// and, against the Asterisk fixture's WS (8088) and WSS (8089) listeners,
// registration and a call, WSS only with the server's certificate verified.

#include "engine/websocket.h"

#include <gtest/gtest.h>

#include <chrono>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <vector>

#include "engine/engine.h"
#include "engine/test/fixture.h"

namespace athenaphone::engine {
namespace {

using namespace websocket;
using namespace std::chrono_literals;

std::string bytes(std::initializer_list<int> values) {
  std::string out;
  for (int value : values) out += static_cast<char>(value);
  return out;
}

// ------------------------------------------------------------------ URIs

TEST(WebSocketUri, TakesTheSchemeHostPortAndPath) {
  auto uri = parse_uri("wss://pbx.example.com:7443/ws");
  ASSERT_TRUE(uri);
  EXPECT_TRUE(uri->secure);
  EXPECT_EQ(uri->host, "pbx.example.com");
  EXPECT_EQ(uri->port, 7443);
  EXPECT_EQ(uri->path, "/ws");
}

TEST(WebSocketUri, DefaultsToPort80Or443AndThePathSlash) {
  auto ws = parse_uri("ws://pbx.example.com");
  ASSERT_TRUE(ws);
  EXPECT_FALSE(ws->secure);
  EXPECT_EQ(ws->port, 80);
  EXPECT_EQ(ws->path, "/");
  auto wss = parse_uri("WSS://pbx.example.com?transport=sip");
  ASSERT_TRUE(wss);
  EXPECT_EQ(wss->port, 443);
  EXPECT_EQ(wss->path, "/?transport=sip");
}

TEST(WebSocketUri, TakesAnIpv6LiteralWithoutItsBrackets) {
  auto uri = parse_uri("ws://[2001:db8::1]:8088/ws");
  ASSERT_TRUE(uri);
  EXPECT_EQ(uri->host, "2001:db8::1");
  EXPECT_EQ(uri->port, 8088);
}

TEST(WebSocketUri, RefusesWhatIsNotAWebSocketUri) {
  EXPECT_FALSE(parse_uri("https://pbx.example.com/ws"));
  EXPECT_FALSE(parse_uri("pbx.example.com:8088"));
  EXPECT_FALSE(parse_uri("ws:///ws"));
  EXPECT_FALSE(parse_uri("ws://pbx.example.com/ws#part"));  // section 3: no fragment
  EXPECT_FALSE(parse_uri("ws://pbx.example.com:0/"));
  EXPECT_FALSE(parse_uri("ws://pbx.example.com:65536/"));
  EXPECT_FALSE(parse_uri("ws://pbx.example.com:80x/"));
  EXPECT_FALSE(parse_uri("ws://user@pbx.example.com/"));
  EXPECT_FALSE(parse_uri(""));
}

// ------------------------------------------------------------- handshake

TEST(WebSocketHandshake, AcceptIsTheSha1OfTheKeyAndTheGuid) {
  // RFC 6455 section 1.3's example.
  EXPECT_EQ(accept_for("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
}

TEST(WebSocketHandshake, AKeyIsSixteenRandomBytesInBase64) {
  std::string a = new_key(), b = new_key();
  EXPECT_EQ(a.size(), 24u);
  EXPECT_EQ(a.substr(22), "==");
  EXPECT_NE(a, b);
}

TEST(WebSocketHandshake, TheRequestAsksToUpgradeToTheSipSubprotocol) {
  std::string request = opening_request(*parse_uri("wss://pbx.example.com:7443/ws"), "dGhlIHNhbXBsZSBub25jZQ==");
  EXPECT_EQ(request.rfind("GET /ws HTTP/1.1\r\n", 0), 0u);
  EXPECT_NE(request.find("\r\nHost: pbx.example.com:7443\r\n"), std::string::npos);
  EXPECT_NE(request.find("\r\nUpgrade: websocket\r\n"), std::string::npos);
  EXPECT_NE(request.find("\r\nConnection: Upgrade\r\n"), std::string::npos);
  EXPECT_NE(request.find("\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"), std::string::npos);
  EXPECT_NE(request.find("\r\nSec-WebSocket-Version: 13\r\n"), std::string::npos);
  EXPECT_NE(request.find("\r\nSec-WebSocket-Protocol: sip\r\n"), std::string::npos);
  EXPECT_EQ(request.substr(request.size() - 4), "\r\n\r\n");
}

TEST(WebSocketHandshake, TheHostHeaderLeavesOutTheDefaultPortAndBracketsIpv6) {
  EXPECT_NE(opening_request(*parse_uri("wss://pbx.example.com/ws"), "k").find("\r\nHost: pbx.example.com\r\n"), std::string::npos);
  EXPECT_NE(opening_request(*parse_uri("ws://[2001:db8::1]:8088/"), "k").find("\r\nHost: [2001:db8::1]:8088\r\n"), std::string::npos);
}

const char kKey[] = "dGhlIHNhbXBsZSBub25jZQ==";

std::string answer(const std::string& extra = "Sec-WebSocket-Protocol: sip\r\n", const std::string& status = "HTTP/1.1 101 Switching Protocols") {
  return status + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n" + extra + "\r\n";
}

TEST(WebSocketHandshake, AcceptsA101WithTheRightAcceptAndSubprotocol) {
  std::string response = answer();
  Opening opening = check_opening(response + bytes({0x81, 0x00}), kKey);
  EXPECT_EQ(opening.outcome, Opening::Outcome::accepted) << opening.reason;
  EXPECT_EQ(opening.length, response.size());
}

TEST(WebSocketHandshake, ReadsHeaderNamesAndTokensWithoutRegardToCase) {
  std::string response =
      "HTTP/1.1 101 Switching Protocols\r\nupgrade: WebSocket\r\nCONNECTION: keep-alive, upgrade\r\n"
      "sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nsec-websocket-protocol: sip\r\n\r\n";
  EXPECT_EQ(check_opening(response, kKey).outcome, Opening::Outcome::accepted);
}

TEST(WebSocketHandshake, WaitsForTheWholeAnswer) {
  std::string response = answer();
  EXPECT_EQ(check_opening(response.substr(0, response.size() - 2), kKey).outcome, Opening::Outcome::incomplete);
}

TEST(WebSocketHandshake, RefusesAnythingButA101) {
  EXPECT_EQ(check_opening(answer("", "HTTP/1.1 200 OK"), kKey).outcome, Opening::Outcome::refused);
  EXPECT_EQ(check_opening(answer("", "HTTP/1.1 403 Forbidden"), kKey).outcome, Opening::Outcome::refused);
  EXPECT_EQ(check_opening(answer("", "HTTP/1.1 1010 Odd"), kKey).outcome, Opening::Outcome::refused);
}

TEST(WebSocketHandshake, RefusesAWrongAccept) { EXPECT_EQ(check_opening(answer(), "AAAAAAAAAAAAAAAAAAAAAA==").outcome, Opening::Outcome::refused); }

TEST(WebSocketHandshake, RefusesAnAnswerWithoutUpgradeOrConnection) {
  std::string no_upgrade =
      "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nSec-WebSocket-Protocol: sip\r\n\r\n";
  std::string no_connection =
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nSec-WebSocket-Protocol: sip\r\n\r\n";
  EXPECT_EQ(check_opening(no_upgrade, kKey).outcome, Opening::Outcome::refused);
  EXPECT_EQ(check_opening(no_connection, kKey).outcome, Opening::Outcome::refused);
}

TEST(WebSocketHandshake, RefusesAServerThatDidNotChooseSip) {
  EXPECT_EQ(check_opening(answer(""), kKey).outcome, Opening::Outcome::refused);
  EXPECT_EQ(check_opening(answer("Sec-WebSocket-Protocol: chat\r\n"), kKey).outcome, Opening::Outcome::refused);
}

TEST(WebSocketHandshake, RefusesExtensionsThatWereNotOffered) {
  EXPECT_EQ(check_opening(answer("Sec-WebSocket-Protocol: sip\r\nSec-WebSocket-Extensions: permessage-deflate\r\n"), kKey).outcome, Opening::Outcome::refused);
}

// --------------------------------------------------------------- framing

TEST(WebSocketFrame, AClientFrameIsMaskedAsSection57Shows) {
  // "A single-frame masked text message containing Hello".
  EXPECT_EQ(encode_frame(Opcode::text, "Hello", {0x37, 0xfa, 0x21, 0x3d}), bytes({0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58}));
}

TEST(WebSocketFrame, LengthsPast125TakeTwoOrEightMoreBytes) {
  std::string medium = encode_frame(Opcode::binary, std::string(256, 'x'), {0, 0, 0, 0});
  EXPECT_EQ(medium.substr(0, 4), bytes({0x82, 0xFE, 0x01, 0x00}));
  EXPECT_EQ(medium.size(), 4u + 4u + 256u);
  std::string large = encode_frame(Opcode::binary, std::string(65536, 'x'), {0, 0, 0, 0});
  EXPECT_EQ(large.substr(0, 10), bytes({0x82, 0xFF, 0, 0, 0, 0, 0, 0x01, 0x00, 0x00}));
}

TEST(WebSocketFrame, EachMaskIsFresh) {
  std::string a = encode_frame(Opcode::text, "Hello"), b = encode_frame(Opcode::text, "Hello");
  EXPECT_EQ(a.size(), 11u);
  EXPECT_EQ(static_cast<unsigned char>(a[1]), 0x85u);
  EXPECT_NE(a.substr(2, 4), b.substr(2, 4));
}

std::vector<Event> read(const std::string& data, std::size_t max = 65536) {
  Reader reader(max);
  return reader.feed(data);
}

TEST(WebSocketReader, ReadsAnUnmaskedTextMessage) {
  auto events = read(bytes({0x81, 0x05, 'H', 'e', 'l', 'l', 'o'}));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].kind, Event::Kind::message);
  EXPECT_EQ(events[0].data, "Hello");
}

TEST(WebSocketReader, ReassemblesAFragmentedMessage) {
  // Section 5.7: "Hel" then "lo".
  auto events = read(bytes({0x01, 0x03, 'H', 'e', 'l', 0x80, 0x02, 'l', 'o'}));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].data, "Hello");
}

TEST(WebSocketReader, TakesAControlFrameInTheMiddleOfAFragmentedMessage) {
  auto events = read(bytes({0x01, 0x03, 'H', 'e', 'l', 0x89, 0x01, 'p', 0x80, 0x02, 'l', 'o'}));
  ASSERT_EQ(events.size(), 2u);
  EXPECT_EQ(events[0].kind, Event::Kind::ping);
  EXPECT_EQ(events[0].data, "p");
  EXPECT_EQ(events[1].data, "Hello");
}

TEST(WebSocketReader, ReadsAFrameThatArrivesInPieces) {
  Reader reader(65536);
  std::string frame = bytes({0x81, 0x05, 'H', 'e', 'l', 'l', 'o'});
  for (std::size_t i = 0; i + 1 < frame.size(); ++i) EXPECT_TRUE(reader.feed(frame.substr(i, 1)).empty());
  auto events = reader.feed(frame.substr(frame.size() - 1));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].data, "Hello");
}

TEST(WebSocketReader, ReadsSixteenAndSixtyFourBitLengths) {
  std::string medium = bytes({0x82, 0x7E, 0x01, 0x00}) + std::string(256, 'a');
  std::string large = bytes({0x82, 0x7F, 0, 0, 0, 0, 0, 0x01, 0x00, 0x00}) + std::string(65536, 'b');
  auto events = read(medium + large, 1 << 20);
  ASSERT_EQ(events.size(), 2u);
  EXPECT_EQ(events[0].data.size(), 256u);
  EXPECT_EQ(events[1].data.size(), 65536u);
}

TEST(WebSocketReader, ReportsPingPongAndCloseWithItsCode) {
  auto events = read(bytes({0x89, 0x05, 'H', 'e', 'l', 'l', 'o', 0x8A, 0x00, 0x88, 0x02, 0x03, 0xE8}));
  ASSERT_EQ(events.size(), 3u);
  EXPECT_EQ(events[0].kind, Event::Kind::ping);
  EXPECT_EQ(events[0].data, "Hello");
  EXPECT_EQ(events[1].kind, Event::Kind::pong);
  EXPECT_EQ(events[2].kind, Event::Kind::close);
  EXPECT_EQ(events[2].code, 1000);
}

TEST(WebSocketReader, ACloseWithoutABodyHasNoStatus) {
  auto events = read(bytes({0x88, 0x00}));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].code, 1005);
}

TEST(WebSocketReader, ReadsNothingAfterAClose) {
  auto events = read(bytes({0x88, 0x00, 0x81, 0x01, 'x'}));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].kind, Event::Kind::close);
}

void expect_error(const std::string& data, std::size_t max = 65536) {
  Reader reader(max);
  auto events = reader.feed(data);
  ASSERT_FALSE(events.empty());
  EXPECT_EQ(events.back().kind, Event::Kind::error);
  EXPECT_TRUE(reader.feed(bytes({0x81, 0x01, 'x'})).empty()) << "read on after an error";
}

TEST(WebSocketReader, FailsOnAMaskedFrameFromTheServer) { expect_error(bytes({0x81, 0x85, 0x37, 0xfa, 0x21, 0x3d, 0x7f, 0x9f, 0x4d, 0x51, 0x58})); }

TEST(WebSocketReader, FailsOnReservedBitsOrAnUnknownOpcode) {
  expect_error(bytes({0xC1, 0x00}));
  expect_error(bytes({0x83, 0x00}));
  expect_error(bytes({0x8B, 0x00}));
}

TEST(WebSocketReader, FailsOnAFragmentedOrOversizedControlFrame) {
  expect_error(bytes({0x09, 0x00}));
  expect_error(bytes({0x89, 0x7E, 0x00, 0x7E}) + std::string(126, 'x'));
}

TEST(WebSocketReader, FailsOnAContinuationWithNoMessageOrANewMessageInsideOne) {
  expect_error(bytes({0x80, 0x01, 'x'}));
  expect_error(bytes({0x01, 0x01, 'x', 0x81, 0x01, 'y'}));
}

TEST(WebSocketReader, FailsOnAMessageLongerThanTheLimit) { expect_error(bytes({0x82, 0x7E, 0x01, 0x00}), 255); }

TEST(WebSocketReader, FailsOnACloseWithAOneByteBody) { expect_error(bytes({0x88, 0x01, 0x03})); }

TEST(WebSocketReader, FailsOnATextMessageThatIsNotUtf8) {
  expect_error(bytes({0x81, 0x02, 0xC3, 0x28}));              // a broken two-byte sequence
  expect_error(bytes({0x81, 0x02, 0xC0, 0xAF}));              // an overlong form
  expect_error(bytes({0x81, 0x03, 0xED, 0xA0, 0x80}));        // a surrogate
  expect_error(bytes({0x81, 0x01, 0xE2}));                    // cut short
  auto events = read(bytes({0x81, 0x03, 0xE2, 0x82, 0xAC}));  // the euro sign
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].kind, Event::Kind::message);
}

TEST(WebSocketReader, TakesABinaryMessageWhateverItsBytes) {
  auto events = read(bytes({0x82, 0x02, 0xC3, 0x28}));
  ASSERT_EQ(events.size(), 1u);
  EXPECT_EQ(events[0].kind, Event::Kind::message);
}

// --------------------------------------------------------- SIP messages

TEST(WebSocketSip, AddsAContentLengthWhereTheMessageHasNone) {
  std::string message = "SIP/2.0 200 OK\r\nVia: SIP/2.0/WSS x.invalid\r\n\r\nbody";
  EXPECT_EQ(with_content_length(message), "SIP/2.0 200 OK\r\nVia: SIP/2.0/WSS x.invalid\r\nContent-Length: 4\r\n\r\nbody");
  EXPECT_EQ(with_content_length("OPTIONS sip:a SIP/2.0\r\n\r\n"), "OPTIONS sip:a SIP/2.0\r\nContent-Length: 0\r\n\r\n");
}

TEST(WebSocketSip, KeepsAContentLengthInEitherForm) {
  std::string full = "SIP/2.0 200 OK\r\ncontent-length : 0\r\n\r\n";
  std::string compact = "SIP/2.0 200 OK\r\nl: 0\r\n\r\n";
  EXPECT_EQ(with_content_length(full), full);
  EXPECT_EQ(with_content_length(compact), compact);
}

// ------------------------------------------------ against the fixture

class Recorder : public Listener {
 public:
  void on_registration(const Registration& registration) override {
    std::lock_guard lock(_mutex);
    _registrations.push_back(registration);
    _changed.notify_all();
  }
  void on_call(const CallStatus& call) override {
    std::lock_guard lock(_mutex);
    _calls.push_back(call);
    _changed.notify_all();
  }

  std::optional<Registration> wait_for(Registration::State state, std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    std::optional<Registration> found;
    _changed.wait_for(lock, deadline, [&] {
      for (const Registration& seen : _registrations)
        if (seen.state == state) found = seen;
      return found.has_value();
    });
    return found;
  }

  std::optional<CallStatus> wait_for_call(CallStatus::State state, std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    std::optional<CallStatus> found;
    _changed.wait_for(lock, deadline, [&] {
      for (const CallStatus& seen : _calls)
        if (seen.state == state) found = seen;
      return found.has_value();
    });
    return found;
  }

 private:
  std::mutex _mutex;
  std::condition_variable _changed;
  std::vector<Registration> _registrations;
  std::vector<CallStatus> _calls;
};

AccountSettings over_websocket(bool secure, const std::string& user = "1001") {
  AccountSettings settings = fixture::account(secure ? Transport::wss : Transport::ws, user);
  settings.websocket_uri = std::string(secure ? "wss://" : "ws://") + fixture::server() + (secure ? ":8089/ws" : ":8088/ws");
  return settings;
}

class WebSocketLive : public ::testing::Test {
 protected:
  void SetUp() override {
    if (!fixture::reachable(8088)) GTEST_SKIP() << "the Asterisk fixture's WebSocket listener is not reachable at " << fixture::server();
  }
};

TEST_F(WebSocketLive, RegistersOverWs) {
  Recorder recorder;
  Engine engine(recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  engine.start(over_websocket(false), "athenaphone");
  auto registered = recorder.wait_for(Registration::State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(WebSocketLive, RegistersOverWssVerifyingTheServer) {
  std::string ca = fixture::ca();
  ASSERT_FALSE(ca.empty());
  Recorder recorder;
  Engine engine(recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  engine.start(over_websocket(true), "athenaphone", ca);
  auto registered = recorder.wait_for(Registration::State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(WebSocketLive, RefusesWssWhenTheServersCaIsNotTrusted) {
  Recorder recorder;
  Engine engine(recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  engine.start(over_websocket(true), "athenaphone");
  EXPECT_TRUE(recorder.wait_for(Registration::State::failed));
  EXPECT_FALSE(recorder.wait_for(Registration::State::registered, 1s));
}

TEST_F(WebSocketLive, UnregistersOverWs) {
  Recorder recorder;
  Engine engine(recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  engine.start(over_websocket(false), "athenaphone");
  ASSERT_TRUE(recorder.wait_for(Registration::State::registered));
  engine.unregister();
  auto unregistered = recorder.wait_for(Registration::State::unregistered);
  ASSERT_TRUE(unregistered);
  EXPECT_EQ(unregistered->status_code, 200);
}

// The fixture's echo extension (100) answers. Its 200 names a Contact the
// client cannot reach (the container's own address, and ws though the call
// came over wss); the ACK and BYE still go over the one WebSocket
// connection (RFC 7118 section 5), and no other is opened.
TEST_F(WebSocketLive, PlacesAndEndsACallOverWssOnItsOneConnection) {
  std::string ca = fixture::ca();
  ASSERT_FALSE(ca.empty());
  std::mutex mutex;
  std::condition_variable logged;
  int connections = 0;
  bool bye_answered = false;
  EngineOptions options;
  options.log_level = 4;
  options.null_audio = true;
  options.log_sink = [&](int, std::string_view line) {
    std::lock_guard lock(mutex);
    if (line.find(" connecting to ") != std::string_view::npos) ++connections;
    if (line.find("Response msg 200/BYE") != std::string_view::npos && line.find("RX ") != std::string_view::npos) bye_answered = true;
    logged.notify_all();
  };
  Recorder recorder;
  Engine engine(recorder, options);
  engine.start(over_websocket(true), "athenaphone", ca);
  ASSERT_TRUE(recorder.wait_for(Registration::State::registered));
  int id = engine.place_call("100");
  auto active = recorder.wait_for_call(CallStatus::State::active);
  ASSERT_TRUE(active) << "the call was not answered";
  EXPECT_EQ(active->id, id);
  engine.hangup(id);
  auto ended = recorder.wait_for_call(CallStatus::State::ended);
  ASSERT_TRUE(ended);
  EXPECT_TRUE(ended->ended_locally);
  std::unique_lock lock(mutex);
  EXPECT_TRUE(logged.wait_for(lock, 5s, [&] { return bye_answered; })) << "the BYE was not answered";
  EXPECT_EQ(connections, 1);
}

}  // namespace
}  // namespace athenaphone::engine
