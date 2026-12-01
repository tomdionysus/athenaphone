//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The media encryption policy (TODO/pjsip-engine.md) against the fixture's two
// kinds of endpoint: 1001 takes DTLS-SRTP (webrtc = yes), 1003 only plain RTP.
//   preferred: encrypted where the server takes it; refused with 488, the
//              same call goes again in plain RTP and says so
//   required:  a server that refuses DTLS-SRTP gets no call (488)
//   off:       plain RTP even where encryption was possible
// Skipped when the fixture is not reachable.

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

  std::optional<CallStatus> wait_state(int id, CallState state) {
    std::unique_lock lock(_mutex);
    std::optional<CallStatus> found;
    _changed.wait_for(lock, 15s, [&] {
      for (const CallStatus& call : _calls) {
        if (call.id == id && call.state == state) {
          found = call;
          return true;
        }
      }
      return false;
    });
    return found;
  }

  std::vector<CallStatus> reports(int id) {
    std::lock_guard lock(_mutex);
    std::vector<CallStatus> out;
    for (const CallStatus& call : _calls) {
      if (call.id == id) out.push_back(call);
    }
    return out;
  }

 private:
  std::mutex _mutex;
  std::condition_variable _changed;
  bool _registered = false;
  std::vector<CallStatus> _calls;
};

bool eventually(const std::function<bool()>& check, std::chrono::milliseconds deadline = 10s) {
  auto until = std::chrono::steady_clock::now() + deadline;
  while (std::chrono::steady_clock::now() < until) {
    if (check()) return true;
    std::this_thread::sleep_for(100ms);
  }
  return check();
}

class EncryptionTest : public ::testing::Test {
 protected:
  static void SetUpTestSuite() {
    if (!fixture::reachable()) return;
    recorder = new Recorder;
    engine = new Engine(*recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true});
  }

  static void TearDownTestSuite() {
    delete engine;
    delete recorder;
    engine = nullptr;
  }

  void SetUp() override {
    if (!engine) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << fixture::server();
  }

  void TearDown() override {
    if (engine) engine->stop();
  }

  // Registers `user` with `policy` over TCP.
  void start(const std::string& user, MediaEncryption policy) {
    AccountSettings settings = fixture::account(Transport::tcp, user);
    settings.media_encryption = policy;
    engine->start(settings, "athenaphone");
    ASSERT_TRUE(recorder->wait_registered());
  }

  // Calls the echo and waits for media both ways.
  int echo_call() {
    int id = engine->place_call("100");
    EXPECT_TRUE(recorder->wait_state(id, CallState::active));
    EXPECT_TRUE(eventually([&] {
      MediaStats stats = engine->media_stats(id);
      return stats.packets_sent > 10 && stats.packets_received > 10;
    })) << "no media both ways";
    return id;
  }

  static Recorder* recorder;
  static Engine* engine;
};

Recorder* EncryptionTest::recorder = nullptr;
Engine* EncryptionTest::engine = nullptr;

TEST_F(EncryptionTest, PreferredIsEncryptedWhereTheServerTakesDtlsSrtp) {
  start("1001", MediaEncryption::preferred);
  int id = echo_call();
  EXPECT_TRUE(engine->call(id)->encrypted);
}

TEST_F(EncryptionTest, PreferredFallsBackToPlainRtpAndSaysSo) {
  start("1003", MediaEncryption::preferred);
  int id = echo_call();
  EXPECT_FALSE(engine->call(id)->encrypted);
  for (const CallStatus& report : recorder->reports(id)) {
    EXPECT_NE(report.state, CallState::ended) << "the refused attempt was reported, with " << report.status_code;
  }
}

TEST_F(EncryptionTest, RequiredGivesNoCallWhereTheServerRefusesIt) {
  start("1003", MediaEncryption::required);
  int id = engine->place_call("100");
  auto ended = recorder->wait_state(id, CallState::ended);
  ASSERT_TRUE(ended);
  EXPECT_EQ(ended->status_code, 488);
}

TEST_F(EncryptionTest, OffIsPlainEvenWhereEncryptionWasPossible) {
  start("1001", MediaEncryption::off);
  int id = echo_call();
  EXPECT_FALSE(engine->call(id)->encrypted);
}

}  // namespace
}  // namespace athenaphone::engine
