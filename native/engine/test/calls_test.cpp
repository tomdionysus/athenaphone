//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Outgoing calls through the engine against the Asterisk fixture's test
// extensions (test/asterisk/README.md), as RFC 3261 and RFC 3264 have them:
//   100  echo: answered, media both ways, Opus preferred
//   104  486 Busy Here, reported with its code
//   106  rings and never answers: CANCEL ends it (487)
//   108  603 Decline
//   hold and resume by re-INVITE with sendonly then sendrecv (RFC 3264 8.4)
//   mute and unmute, reported on the call
// Skipped when the fixture is not reachable (ENGINE_TEST_SERVER).

#include <gtest/gtest.h>

#include <chrono>
#include <condition_variable>
#include <functional>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

#include "engine/engine.h"
#include "engine/test/fixture.h"

namespace athenaphone::engine {
namespace {

using namespace std::chrono_literals;
using CallState = CallStatus::State;

class CallRecorder : public Listener {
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

  // Called, on PJSIP's thread, for each message sent while the trace is on.
  std::function<void(const SipMessage&)> on_sent;
  void on_message(const SipMessage& message) override {
    if (message.sent && on_sent) on_sent(message);
  }

  bool wait_registered(std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    return _changed.wait_for(lock, deadline, [&] { return _registered; });
  }

  // The first report for `id` that satisfies `match`, or nothing by the deadline.
  std::optional<CallStatus> wait_for(int id, const std::function<bool(const CallStatus&)>& match, std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    std::optional<CallStatus> found;
    _changed.wait_for(lock, deadline, [&] {
      for (const CallStatus& call : _calls) {
        if (call.id == id && match(call)) {
          found = call;
          return true;
        }
      }
      return false;
    });
    return found;
  }

  // The latest report for `id`, once it satisfies `match`.
  std::optional<CallStatus> wait_latest(int id, const std::function<bool(const CallStatus&)>& match, std::chrono::seconds deadline = 15s) {
    std::unique_lock lock(_mutex);
    std::optional<CallStatus> found;
    _changed.wait_for(lock, deadline, [&] {
      for (auto it = _calls.rbegin(); it != _calls.rend(); ++it) {
        if (it->id != id) continue;
        if (match(*it)) found = *it;
        return found.has_value();
      }
      return false;
    });
    return found;
  }

  std::optional<CallStatus> wait_state(int id, CallState state, std::chrono::seconds deadline = 15s) {
    return wait_for(id, [state](const CallStatus& call) { return call.state == state; }, deadline);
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

// Waits until `check` holds or the deadline passes: media counters have no
// event of their own.
bool eventually(const std::function<bool()>& check, std::chrono::milliseconds deadline = 10s) {
  auto until = std::chrono::steady_clock::now() + deadline;
  while (std::chrono::steady_clock::now() < until) {
    if (check()) return true;
    std::this_thread::sleep_for(100ms);
  }
  return check();
}

class CallsTest : public ::testing::Test {
 protected:
  static void SetUpTestSuite() {
    if (!fixture::reachable()) return;
    recorder = new CallRecorder;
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
    ASSERT_TRUE(registered) << "registration with the fixture failed";
    recorder->clear();
  }

  void TearDown() override {
    if (engine) engine->hangup_all();
  }

  static CallRecorder* recorder;
  static Engine* engine;
  static bool registered;
};

CallRecorder* CallsTest::recorder = nullptr;
Engine* CallsTest::engine = nullptr;
bool CallsTest::registered = false;

TEST_F(CallsTest, AnEchoCallIsAnsweredAndCarriesOpusBothWays) {
  int id = engine->place_call("100");
  auto active = recorder->wait_state(id, CallState::active);
  ASSERT_TRUE(active);
  EXPECT_EQ(active->direction, CallStatus::Direction::outbound);
  EXPECT_EQ(active->status_code, 200);
  ASSERT_TRUE(eventually([&] {
    MediaStats stats = engine->media_stats(id);
    return stats.packets_sent > 20 && stats.packets_received > 20;
  }));
  EXPECT_EQ(engine->media_stats(id).codec, "opus/48000");
  // On loopback nothing is lost and the jitter is a few milliseconds at most
  // (RFC 3550 6.4.1: both measured over what we received).
  MediaStats stats = engine->media_stats(id);
  EXPECT_LE(stats.packets_lost, stats.packets_received / 10);
  EXPECT_GE(stats.jitter_ms, 0.0);
  EXPECT_LT(stats.jitter_ms, 100.0);
}

TEST_F(CallsTest, HangingUpEndsTheCallLocally) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  engine->hangup(id);
  auto ended = recorder->wait_state(id, CallState::ended);
  ASSERT_TRUE(ended);
  EXPECT_TRUE(ended->ended_locally);
}

TEST_F(CallsTest, BusyIsReportedWith486) {
  int id = engine->place_call("104");
  auto ended = recorder->wait_state(id, CallState::ended);
  ASSERT_TRUE(ended);
  EXPECT_EQ(ended->status_code, 486);
  EXPECT_FALSE(ended->ended_locally);
}

TEST_F(CallsTest, ADeclineIsReportedWith603) {
  int id = engine->place_call("108");
  auto ended = recorder->wait_state(id, CallState::ended);
  ASSERT_TRUE(ended);
  EXPECT_EQ(ended->status_code, 603);
}

TEST_F(CallsTest, CancellingACallThatOnlyRingsEndsItWith487) {
  int id = engine->place_call("106");
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.state == CallState::early || call.state == CallState::calling; }));
  ASSERT_TRUE(eventually([&] { return engine->call(id) && engine->call(id)->status_code == 180; }, 5s)) << "never rang";
  engine->hangup(id);
  auto ended = recorder->wait_state(id, CallState::ended);
  ASSERT_TRUE(ended);
  EXPECT_EQ(ended->status_code, 487);
  EXPECT_TRUE(ended->ended_locally);
}

TEST_F(CallsTest, HoldsAndResumes) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  ASSERT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > 20; })) << "no media before holding";
  engine->set_hold(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.local_hold; }));
  engine->set_hold(id, false);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return !call.local_hold && call.state == CallState::active; }));
  unsigned long received = engine->media_stats(id).packets_received;
  EXPECT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > received + 10; })) << "no media after resuming";
}

// A hold pressed the moment the call is answered, while DTLS is still
// agreeing keys, must not stop the keys being agreed: media flows once
// resumed.
TEST_F(CallsTest, AHoldRightAfterAnsweringStillLeavesMediaOnResuming) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  engine->set_hold(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.local_hold; }));
  engine->set_hold(id, false);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return !call.local_hold && call.state == CallState::active; }));
  EXPECT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > 20; })) << "no media after resuming";
  EXPECT_TRUE(engine->call(id)->encrypted);
}

// A resume asked for while the hold's offer is still out (RFC 3261 14.1: no
// new offer until the last is answered) is not lost: it goes once the hold
// is answered, and the call ends up resumed, with media. The resume is asked
// for from the message trace, at the moment the hold's re-INVITE is sent,
// so it is always asked for while that offer is out.
TEST_F(CallsTest, AResumeAskedForWhileTheHoldIsOutStillResumes) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  ASSERT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > 20; })) << "no media before holding";
  std::atomic<bool> resumed{false};
  recorder->on_sent = [&](const SipMessage& message) {
    if (message.text.rfind("INVITE ", 0) == 0 && message.text.find("a=sendonly") != std::string::npos && !resumed.exchange(true)) {
      engine->set_hold(id, false);
    }
  };
  engine->set_message_trace(true);
  engine->set_hold(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.local_hold; })) << "the hold never went";
  engine->set_message_trace(false);
  recorder->on_sent = nullptr;
  EXPECT_TRUE(resumed) << "the resume was never asked for";
  ASSERT_TRUE(recorder->wait_latest(id, [](const CallStatus& call) { return !call.local_hold && call.state == CallState::active; }))
      << "the resume was lost";
  unsigned long received = engine->media_stats(id).packets_received;
  EXPECT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > received + 10; })) << "no media after resuming";
}

// Whether the far end hears silence needs real audio and is checked on a
// phone; RTP keeps flowing while muted, carrying silence, as WebRTC's does.
TEST_F(CallsTest, MutesAndUnmutes) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  engine->set_muted(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.muted; }));
  recorder->clear();
  engine->set_muted(id, false);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return !call.muted; }));
  EXPECT_EQ(engine->call(id)->state, CallState::active);
}

}  // namespace
}  // namespace athenaphone::engine
