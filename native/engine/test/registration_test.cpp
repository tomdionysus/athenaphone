//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Registration through the engine against the Asterisk fixture
// (test/asterisk), as RFC 3261 section 10 has it: a REGISTER answered 200 on
// every transport, a 401 for wrong credentials reported as a failure with its
// code, an unregistration on request, and TLS refused unless the server's
// certificate verifies. Skipped when the fixture is not reachable;
// ENGINE_TEST_SERVER names it (default 127.0.0.1) and ENGINE_TEST_CA its CA.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

#include "engine/engine.h"
#include "engine/test/fixture.h"

namespace athenaphone::engine {
namespace {

using State = Registration::State;
using namespace std::chrono_literals;

class Recorder : public Listener {
 public:
  void on_registration(const Registration& registration) override {
    std::lock_guard lock(_mutex);
    _seen.push_back(registration);
    _changed.notify_all();
  }

  // The first registration in `state` reported since the last clear(), or
  // nothing once the deadline passes.
  std::optional<Registration> wait_for(State state, std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    std::optional<Registration> found;
    _changed.wait_for(lock, deadline, [&] {
      for (const Registration& seen : _seen) {
        if (seen.state == state) {
          found = seen;
          return true;
        }
      }
      return false;
    });
    return found;
  }

  void clear() {
    std::lock_guard lock(_mutex);
    _seen.clear();
  }

 private:
  std::mutex _mutex;
  std::condition_variable _changed;
  std::vector<Registration> _seen;
};

class RegistrationTest : public ::testing::Test {
 protected:
  static void SetUpTestSuite() {
    recorder = new Recorder;
    engine = new Engine(*recorder);
  }

  static void TearDownTestSuite() {
    delete engine;
    delete recorder;
  }

  void SetUp() override {
    if (!fixture::reachable()) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << fixture::server();
    recorder->clear();
  }

  void TearDown() override { engine->stop(); }

  static Recorder* recorder;
  static Engine* engine;
};

Recorder* RegistrationTest::recorder = nullptr;
Engine* RegistrationTest::engine = nullptr;

TEST_F(RegistrationTest, RegistersOverUdp) {
  engine->start(fixture::account(Transport::udp), "athenaphone");
  auto registered = recorder->wait_for(State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(RegistrationTest, RegistersOverTcp) {
  engine->start(fixture::account(Transport::tcp), "athenaphone");
  auto registered = recorder->wait_for(State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(RegistrationTest, RegistersOverTlsVerifyingTheServer) {
  std::string ca = fixture::ca();
  ASSERT_FALSE(ca.empty()) << "no fixture CA: run test/asterisk/scripts/generate-certs.sh";
  engine->start(fixture::account(Transport::tls), "athenaphone", ca);
  auto registered = recorder->wait_for(State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(RegistrationTest, RefusesTlsWhenTheServersCaIsNotTrusted) {
  engine->start(fixture::account(Transport::tls), "athenaphone");
  EXPECT_TRUE(recorder->wait_for(State::failed));
  EXPECT_FALSE(recorder->wait_for(State::registered, 1s));
}

// A change of trusted CA takes effect at once: a TLS connection verified
// under the previous account's CA is never carried over to the next account.
TEST_F(RegistrationTest, ANewAccountNeverInheritsAConnectionVerifiedUnderTheOldCa) {
  std::string ca = fixture::ca();
  ASSERT_FALSE(ca.empty());
  for (int round = 0; round < 5; ++round) {
    recorder->clear();
    engine->start(fixture::account(Transport::tls), "athenaphone", ca);
    ASSERT_TRUE(recorder->wait_for(State::registered)) << "round " << round;
    engine->stop();
    recorder->clear();
    engine->start(fixture::account(Transport::tls), "athenaphone");
    EXPECT_TRUE(recorder->wait_for(State::failed)) << "round " << round;
    EXPECT_FALSE(recorder->wait_for(State::registered, 1s)) << "registered without the CA in round " << round;
    engine->stop();
  }
}

TEST_F(RegistrationTest, ReportsAWrongPasswordAsAFailureWith401) {
  engine->start(fixture::account(Transport::tcp), "wrong-password");
  auto failed = recorder->wait_for(State::failed);
  ASSERT_TRUE(failed);
  EXPECT_EQ(failed->status_code, 401);
}

TEST_F(RegistrationTest, UnregistersOnRequest) {
  engine->start(fixture::account(Transport::tcp), "athenaphone");
  ASSERT_TRUE(recorder->wait_for(State::registered));
  recorder->clear();
  engine->unregister();
  auto unregistered = recorder->wait_for(State::unregistered);
  ASSERT_TRUE(unregistered);
  EXPECT_EQ(unregistered->status_code, 200);
}

// PJSIP's log reaches the sink the engine was given, SIP messages at level 4
// and only once asked for: they carry the digest credentials.
TEST(RegistrationLog, CarriesSipMessagesToTheSinkOnlyAtLevelFour) {
  if (!fixture::reachable()) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << fixture::server();
  std::mutex mutex;
  std::vector<std::string> lines;
  auto logged = [&](std::string_view text) {
    std::lock_guard lock(mutex);
    for (const std::string& line : lines)
      if (line.find(text) != std::string::npos) return true;
    return false;
  };
  Recorder recorder;
  {
    EngineOptions options;
    options.log_level = 1;
    options.null_audio = true;
    options.log_sink = [&](int, std::string_view line) {
      std::lock_guard lock(mutex);
      lines.emplace_back(line);
    };
    Engine engine(recorder, options);

    engine.start(fixture::account(Transport::tcp), "athenaphone");
    ASSERT_TRUE(recorder.wait_for(State::registered));
    EXPECT_FALSE(logged("REGISTER sip:")) << "a SIP message logged at level 1";
    engine.stop();

    engine.set_log_level(4);
    recorder.clear();
    engine.start(fixture::account(Transport::tcp), "athenaphone");
    ASSERT_TRUE(recorder.wait_for(State::registered));
    EXPECT_TRUE(logged("REGISTER sip:"));
    EXPECT_TRUE(logged("SIP/2.0 200 OK"));
    for (const std::string& line : lines) EXPECT_TRUE(line.empty() || line.back() != '\n');
  }
}

// The message trace hands the listener each message as it went on or came
// off the wire, with its transport, and only while it is on.
class Traced : public Recorder {
 public:
  void on_message(const SipMessage& message) override {
    std::lock_guard lock(_mutex);
    _messages.push_back(message);
  }
  std::vector<SipMessage> messages() {
    std::lock_guard lock(_mutex);
    return _messages;
  }

 private:
  std::mutex _mutex;
  std::vector<SipMessage> _messages;
};

TEST(RegistrationTrace, HandsOverEachMessageWithItsTransportOnlyWhileOn) {
  if (!fixture::reachable()) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << fixture::server();
  Traced traced;
  Engine engine(traced, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});

  engine.start(fixture::account(Transport::tcp), "athenaphone");
  ASSERT_TRUE(traced.wait_for(State::registered));
  EXPECT_TRUE(traced.messages().empty()) << "traced while off";
  engine.stop();

  engine.set_message_trace(true);
  traced.clear();
  engine.start(fixture::account(Transport::tcp), "athenaphone");
  ASSERT_TRUE(traced.wait_for(State::registered));
  engine.set_message_trace(false);
  auto messages = traced.messages();
  auto is = [](const SipMessage& m, bool sent, const char* start) { return m.sent == sent && m.text.rfind(start, 0) == 0 && m.transport == "TCP"; };
  EXPECT_TRUE(std::any_of(messages.begin(), messages.end(), [&](const SipMessage& m) { return is(m, true, "REGISTER sip:"); }));
  EXPECT_TRUE(std::any_of(messages.begin(), messages.end(), [&](const SipMessage& m) { return is(m, false, "SIP/2.0 200 OK"); }));
  for (const SipMessage& m : messages) EXPECT_NE(m.text.find("\r\n\r\n"), std::string::npos) << "a message cut short";
}

// A registrar on loopback that answers every REGISTER with one final
// response, copying the headers RFC 3261 8.2.6.2 has a response copy.
class FakeRegistrar {
 public:
  explicit FakeRegistrar(std::string response_line, std::string extra_headers = {})
      : _line(std::move(response_line)), _extra(std::move(extra_headers)) {
    _fd = ::socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    ::bind(_fd, reinterpret_cast<sockaddr*>(&address), sizeof(address));
    socklen_t length = sizeof(address);
    ::getsockname(_fd, reinterpret_cast<sockaddr*>(&address), &length);
    _port = ntohs(address.sin_port);
    timeval timeout{0, 200000};
    ::setsockopt(_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    _thread = std::thread([this] { serve(); });
  }

  ~FakeRegistrar() {
    _running = false;
    _thread.join();
    ::close(_fd);
  }

  int port() const { return _port; }

 private:
  void serve() {
    char buffer[8192];
    while (_running) {
      sockaddr_in from{};
      socklen_t length = sizeof(from);
      ssize_t size = ::recvfrom(_fd, buffer, sizeof(buffer), 0, reinterpret_cast<sockaddr*>(&from), &length);
      if (size <= 0) continue;
      std::string request(buffer, static_cast<std::size_t>(size));
      if (request.rfind("REGISTER ", 0) != 0) continue;
      std::string response = _line + "\r\n";
      std::size_t at = request.find("\r\n");
      while (at != std::string::npos && at + 2 < request.size()) {
        std::size_t end = request.find("\r\n", at + 2);
        std::string header = request.substr(at + 2, end - at - 2);
        if (header.empty()) break;
        for (const char* name : {"Via:", "From:", "To:", "Call-ID:", "CSeq:"})
          if (header.rfind(name, 0) == 0) response += header + (std::string(name) == "To:" ? ";tag=fake" : "") + "\r\n";
        at = end;
      }
      response += _extra + "Content-Length: 0\r\n\r\n";
      ::sendto(_fd, response.data(), response.size(), 0, reinterpret_cast<sockaddr*>(&from), length);
    }
  }

  std::string _line, _extra;
  int _fd = -1;
  int _port = 0;
  std::atomic<bool> _running{true};
  std::thread _thread;
};

AccountSettings at(const FakeRegistrar& registrar) {
  AccountSettings settings;
  settings.username = "1001";
  settings.domain = "127.0.0.1";
  settings.port = registrar.port();
  settings.register_expires = 60;
  return settings;
}

// RFC 3261 20.33: a 403 may say, in Retry-After, when to come back. The
// engine reports it with the failure, and -1 when there is none, so the app
// can wait it out or stop.
TEST(RegistrationRetryAfter, ReportsTheSecondsAFailureAskedFor) {
  FakeRegistrar registrar("SIP/2.0 403 Forbidden", "Retry-After: 30 (maintenance)\r\n");
  Recorder recorder;
  Engine engine(recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  engine.start(at(registrar), "secret");
  auto failed = recorder.wait_for(State::failed, 5s);
  ASSERT_TRUE(failed);
  EXPECT_EQ(failed->status_code, 403);
  EXPECT_EQ(failed->retry_after, 30);
}

TEST(RegistrationRetryAfter, ReportsMinusOneWhenTheFailureGaveNone) {
  FakeRegistrar registrar("SIP/2.0 403 Forbidden");
  Recorder recorder;
  Engine engine(recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  engine.start(at(registrar), "secret");
  auto failed = recorder.wait_for(State::failed, 5s);
  ASSERT_TRUE(failed);
  EXPECT_EQ(failed->status_code, 403);
  EXPECT_EQ(failed->retry_after, -1);
}

}  // namespace
}  // namespace athenaphone::engine
