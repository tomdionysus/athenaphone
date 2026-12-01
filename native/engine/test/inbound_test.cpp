//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Inbound calls through the fixture: engine-probe, registered as 1002, calls
// the engine's account, 1001 (RFC 3261 13.3):
//   an INVITE rings at once (180), and the app is told
//   answered, the call is confirmed with media both ways
//   the caller's BYE ends it, not locally
//   a rejection reaches the caller with the code chosen: 486 Busy Here, or
//   603 Decline
// Skipped when the fixture is not reachable.

#include <gtest/gtest.h>

#include <array>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <functional>
#include <future>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "engine/engine.h"
#include "engine/test/fixture.h"

namespace athenaphone::engine {
namespace {

using namespace std::chrono_literals;
using CallState = CallStatus::State;

class Recorder : public Listener {
 public:
  void on_registration(const Registration& registration) override {
    std::lock_guard lock(_mutex);
    _registered = registration.state == Registration::State::registered;
    _changed.notify_all();
  }

  void on_call(const CallStatus& call) override {
    std::lock_guard lock(_mutex);
    _calls.push_back(call);
    _changed.notify_all();
  }

  bool wait_registered() {
    std::unique_lock lock(_mutex);
    return _changed.wait_for(lock, 15s, [&] { return _registered; });
  }

  // The first report matching `match`, or nothing by the deadline.
  std::optional<CallStatus> wait_for(const std::function<bool(const CallStatus&)>& match, std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    std::optional<CallStatus> found;
    _changed.wait_for(lock, deadline, [&] {
      for (const CallStatus& call : _calls) {
        if (match(call)) {
          found = call;
          return true;
        }
      }
      return false;
    });
    return found;
  }

  void clear() {
    std::lock_guard lock(_mutex);
    _calls.clear();
  }

 private:
  std::mutex _mutex;
  std::condition_variable _changed;
  bool _registered = false;
  std::vector<CallStatus> _calls;
};

// Runs engine-probe as 1002 calling `target`, and returns everything it
// printed.
std::future<std::string> call_from_1002(int seconds, const std::string& target = "1001") {
  return std::async(std::launch::async, [seconds, target] {
    std::string command = std::string(ENGINE_PROBE_PATH) + " --server " + fixture::server() + " --transport tcp --user 1002 --password athenaphone --call " +
                          target + " --srtp dtls --seconds " + std::to_string(seconds) + " 2>&1";
    std::string output;
    if (FILE* pipe = ::popen(command.c_str(), "r")) {
      std::array<char, 512> buffer;
      while (std::fgets(buffer.data(), buffer.size(), pipe)) output += buffer.data();
      ::pclose(pipe);
    }
    return output;
  });
}

class InboundTest : public ::testing::Test {
 protected:
  static void SetUpTestSuite() {
    if (!fixture::reachable()) return;
    recorder = new Recorder;
    engine = new Engine(*recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
    engine->start(fixture::account(Transport::tcp), "athenaphone");
    registered = recorder->wait_registered();
  }

  static void TearDownTestSuite() {
    delete engine;
    delete recorder;
    engine = nullptr;
  }

  void SetUp() override {
    if (!engine) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << fixture::server();
    ASSERT_TRUE(registered);
    recorder->clear();
  }

  void TearDown() override {
    if (engine) engine->hangup_all();
  }

  static std::optional<CallStatus> ringing() {
    return recorder->wait_for([](const CallStatus& call) { return call.direction == CallStatus::Direction::inbound && call.state == CallState::ringing; });
  }

  static Recorder* recorder;
  static Engine* engine;
  static bool registered;
};

Recorder* InboundTest::recorder = nullptr;
Engine* InboundTest::engine = nullptr;
bool InboundTest::registered = false;

TEST_F(InboundTest, RingsIsAnsweredAndEndsWhenTheCallerHangsUp) {
  auto caller = call_from_1002(3);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  engine->answer(call->id);
  int id = call->id;
  ASSERT_TRUE(recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::active; }));
  auto ended = recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::ended; }, 20s);
  ASSERT_TRUE(ended);
  EXPECT_FALSE(ended->ended_locally);
  std::string output = caller.get();
  EXPECT_NE(output.find("answered=1"), std::string::npos) << output;
}

// Answering a DTLS-SRTP offer makes the engine the DTLS client (setup:active,
// as RFC 5763 recommends), so its handshake must reach Asterisk from the
// address its answer names. Through Docker Desktop's NAT it arrives from the
// gateway instead and is dropped, where outbound calls work because Asterisk
// is the client and sends first. So this needs the fixture without that NAT:
// host networking on Linux, named by ENGINE_TEST_SERVER.
TEST_F(InboundTest, AnAnsweredCallCarriesMediaBothWays) {
  if (std::getenv("ENGINE_TEST_SERVER") == nullptr) {
    GTEST_SKIP() << "needs the fixture with host networking (Linux), named by ENGINE_TEST_SERVER; Docker Desktop's NAT drops the engine's DTLS handshake";
  }
  auto caller = call_from_1002(3);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  engine->answer(call->id);
  int id = call->id;
  ASSERT_TRUE(recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::active; }));
  std::this_thread::sleep_for(1500ms);
  MediaStats stats = engine->media_stats(id);
  EXPECT_GT(stats.packets_sent, 10u) << "the engine sent no media";
  EXPECT_GT(stats.packets_received, 10u) << "the engine received no media";
  EXPECT_TRUE(engine->call(id)->encrypted);
  std::string output = caller.get();
  EXPECT_EQ(output.find("rtp_rx=0"), std::string::npos) << "the caller received no media: " << output;
}

TEST_F(InboundTest, ARejectionReachesTheCallerAs486) {
  auto caller = call_from_1002(1);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  engine->reject(call->id, 486);
  int id = call->id;
  auto ended = recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::ended; });
  ASSERT_TRUE(ended);
  EXPECT_TRUE(ended->ended_locally);
  std::string output = caller.get();
  EXPECT_NE(output.find("last_status=486"), std::string::npos) << output;
}

// Asterisk, a B2BUA, turns a callee's 603 into cause 21 and gives the caller
// 403, so the code is checked where the engine sent it.
TEST_F(InboundTest, ADeclineIsSentAs603AndRefusesTheCaller) {
  auto caller = call_from_1002(1);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  engine->reject(call->id, 603);
  int id = call->id;
  auto ended = recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::ended; });
  ASSERT_TRUE(ended);
  EXPECT_EQ(ended->status_code, 603);
  EXPECT_TRUE(ended->ended_locally);
  std::string output = caller.get();
  EXPECT_NE(output.find("answered=0"), std::string::npos) << output;
}

// The account's media policy decides an inbound offer before anything rings
// (RFC 3264 section 6: an offer that cannot be accepted is refused, here with
// 488 Not Acceptable Here, RFC 3261 21.4.26). The fixture offers plain RTP to
// 1003, its endpoint without WebRTC, whoever calls it.
class InboundPolicyTest : public ::testing::Test {
 protected:
  void SetUp() override {
    if (!fixture::reachable()) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << fixture::server();
  }

  // Registers 1003 under `policy`, has 1002 call it, and reports what the
  // app saw and whether the engine answered 488.
  struct Outcome {
    std::optional<CallStatus> rang;
    bool refused_with_488 = false;
  };

  Outcome offer_plain_rtp_to(MediaEncryption policy) {
    std::mutex mutex;
    bool refused = false;
    EngineOptions options{.log_level = 4, .null_audio = true, .log_sink = [&](int, std::string_view line) {
                            if (line.find("TX ") != std::string_view::npos && line.find("Response msg 488/INVITE") != std::string_view::npos) {
                              std::lock_guard lock(mutex);
                              refused = true;
                            }
                          }};
    Recorder recorder;
    Outcome outcome;
    {
      Engine engine(recorder, options);
      AccountSettings settings = fixture::account(Transport::tcp, "1003");
      settings.media_encryption = policy;
      engine.start(settings, "athenaphone");
      if (!recorder.wait_registered()) {
        ADD_FAILURE() << "1003 did not register";
        return outcome;
      }
      auto caller = call_from_1002(1, "1003");
      outcome.rang = recorder.wait_for([](const CallStatus& call) { return call.direction == CallStatus::Direction::inbound; }, 8s);
      engine.hangup_all();
      caller.get();
    }
    std::lock_guard lock(mutex);
    outcome.refused_with_488 = refused;
    return outcome;
  }
};

TEST_F(InboundPolicyTest, RequiredRefusesAPlainOfferWith488BeforeItRings) {
  Outcome outcome = offer_plain_rtp_to(MediaEncryption::required);
  EXPECT_TRUE(outcome.refused_with_488);
  EXPECT_FALSE(outcome.rang) << "the app was told of a call it could not take";
}

TEST_F(InboundPolicyTest, PreferredRingsForAPlainOffer) {
  Outcome outcome = offer_plain_rtp_to(MediaEncryption::preferred);
  EXPECT_FALSE(outcome.refused_with_488);
  ASSERT_TRUE(outcome.rang);
  EXPECT_EQ(outcome.rang->state, CallState::ringing);
}

}  // namespace
}  // namespace athenaphone::engine
