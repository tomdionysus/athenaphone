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

#include <chrono>
#include <condition_variable>
#include <mutex>
#include <optional>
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

}  // namespace
}  // namespace athenaphone::engine
