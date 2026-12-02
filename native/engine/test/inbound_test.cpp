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
//   a video offer rings as one; answered with video, the call has video
//   (RFC 3264 6); answered without, the video stream is refused with port 0
//   and the call goes on in audio (RFC 3264 6)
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

  void on_message(const SipMessage& message) override {
    if (!message.sent) return;
    std::lock_guard lock(_mutex);
    _sent.push_back(message.text);
  }

  bool wait_registered() {
    std::unique_lock lock(_mutex);
    return _changed.wait_for(lock, 15s, [&] { return _registered; });
  }

  // Every message sent while the trace was on.
  std::vector<std::string> sent() {
    std::lock_guard lock(_mutex);
    return _sent;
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
    _sent.clear();
  }

 private:
  std::mutex _mutex;
  std::condition_variable _changed;
  bool _registered = false;
  std::vector<CallStatus> _calls;
  std::vector<std::string> _sent;
};

// The final responses to INVITEs among `messages`: what we answered.
std::vector<std::string> invite_answers(const std::vector<std::string>& messages) {
  std::vector<std::string> answers;
  for (const std::string& message : messages) {
    if (message.rfind("SIP/2.0 ", 0) != 0 || message.compare(8, 1, "1") == 0) continue;
    std::size_t cseq = message.find("\nCSeq:");
    if (cseq == std::string::npos) continue;
    std::size_t end = message.find('\n', cseq + 1);
    if (message.substr(cseq, end - cseq).find("INVITE") != std::string::npos) answers.push_back(message);
  }
  return answers;
}

// Runs engine-probe as 1002 calling `target`, offering video or not, and
// returns everything it printed. With `reinvite` the caller sends its offer
// again once the call is up.
std::future<std::string> call_from_1002(int seconds, const std::string& target = "1001", bool video = false, bool reinvite = false) {
  return std::async(std::launch::async, [seconds, target, video, reinvite] {
    std::string command = std::string(ENGINE_PROBE_PATH) + " --server " + fixture::server() + " --transport tcp --user 1002 --password athenaphone --call " +
                          target + " --srtp dtls --seconds " + std::to_string(seconds) + (video ? " --video on" : "") + (reinvite ? " --reinvite on" : "") + " 2>&1";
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
    engine = new Engine(*recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true, .null_video = true});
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

TEST_F(InboundTest, AnAudioOfferRingsWithoutVideo) {
  auto caller = call_from_1002(1);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  EXPECT_FALSE(call->video_offered);
  engine->reject(call->id, 486);
  caller.get();
}

TEST_F(InboundTest, AVideoOfferAnsweredWithVideoHasVideo) {
  auto caller = call_from_1002(3, "1001", true);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  EXPECT_TRUE(call->video_offered);
  engine->answer(call->id, true);
  int id = call->id;
  auto active = recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::active && c.video; });
  ASSERT_TRUE(active) << "the answered call has no video";
  EXPECT_TRUE(active->video_sending);
  std::string output = caller.get();
  EXPECT_NE(output.find("video active=1"), std::string::npos) << output;
}

TEST_F(InboundTest, AVideoOfferAnsweredWithoutVideoGoesOnInAudio) {
  auto caller = call_from_1002(3, "1001", true);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  ASSERT_TRUE(call->video_offered);
  engine->answer(call->id, false);
  int id = call->id;
  ASSERT_TRUE(recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::active; }));
  std::this_thread::sleep_for(500ms);
  EXPECT_FALSE(engine->call(id)->video);
  EXPECT_EQ(engine->media_stats(id, Media::video).packets_sent, 0u);
  std::string output = caller.get();
  EXPECT_NE(output.find("answered=1"), std::string::npos) << output;
  EXPECT_NE(output.find("video active=0"), std::string::npos) << output;
}

// RFC 3264 section 8: a new offer on the call may bring back a stream the
// answer refused, and the answer to it may refuse it again. Asterisk sends
// such a re-INVITE by itself now and then; here the caller forces one.
//
// What is checked is our side: every answer we give refuses the video, with
// port 0 (RFC 3264 6) or by refusing the offer (488, or 491 in glare), and
// the call goes on in audio. Not the caller's own leg: Asterisk is a B2BUA,
// and may accept the caller's video there itself.
TEST_F(InboundTest, AVideoReofferAfterAnsweringWithoutVideoStaysInAudio) {
  engine->set_message_trace(true);
  auto caller = call_from_1002(3, "1001", true, true);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  engine->answer(call->id, false);
  int id = call->id;
  ASSERT_TRUE(recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::active; }));
  std::this_thread::sleep_for(1500ms);
  ASSERT_TRUE(engine->call(id));
  EXPECT_EQ(engine->call(id)->state, CallState::active);
  EXPECT_FALSE(engine->call(id)->video);
  std::string output = caller.get();
  engine->set_message_trace(false);
  EXPECT_NE(output.find("re-INVITE sent"), std::string::npos) << output;
  EXPECT_NE(output.find("answered=1"), std::string::npos) << output;

  std::vector<std::string> answers = invite_answers(recorder->sent());
  ASSERT_FALSE(answers.empty()) << "no answer to an INVITE was sent";
  for (const std::string& answer : answers) {
    if (answer.rfind("SIP/2.0 2", 0) != 0) {
      EXPECT_TRUE(answer.rfind("SIP/2.0 488", 0) == 0 || answer.rfind("SIP/2.0 491", 0) == 0) << answer;
      continue;
    }
    std::size_t video = answer.find("m=video ");
    if (video != std::string::npos) EXPECT_EQ(answer.compare(video, 10, "m=video 0 "), 0) << answer;
  }
}

// Video both ways on an answered call, for the same reason as above only
// where the fixture has host networking.
TEST_F(InboundTest, AnAnsweredVideoCallCarriesVideoBothWays) {
  if (std::getenv("ENGINE_TEST_SERVER") == nullptr) {
    GTEST_SKIP() << "needs the fixture with host networking (Linux), named by ENGINE_TEST_SERVER; Docker Desktop's NAT drops the engine's DTLS handshake";
  }
  auto caller = call_from_1002(4, "1001", true);
  auto call = ringing();
  ASSERT_TRUE(call) << "no inbound call";
  engine->answer(call->id, true);
  int id = call->id;
  ASSERT_TRUE(recorder->wait_for([id](const CallStatus& c) { return c.id == id && c.state == CallState::active && c.video; }));
  std::this_thread::sleep_for(2500ms);
  MediaStats stats = engine->media_stats(id, Media::video);
  EXPECT_GT(stats.packets_sent, 10u) << "the engine sent no video";
  EXPECT_GT(stats.packets_received, 10u) << "the engine received no video";
  EXPECT_EQ(stats.codec, "VP8/90000");
  std::string output = caller.get();
  EXPECT_EQ(output.find("video_rx=0"), std::string::npos) << "the caller received no video: " << output;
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
