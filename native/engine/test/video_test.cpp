//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Video calls through the engine against the Asterisk fixture's echo
// extension (100), which sends back what it is sent, video included, with
// color bars for the camera and the null renderer counting what is decoded:
//   a video call offers one video stream beside the audio (RFC 3264 5), and
//     VP8 (RFC 7741) flows both ways and is decoded
//   an audio call offers no video at all
//   hold and resume keep the video (RFC 3264 8.4: the stream stays, its
//     direction changes), and it flows again after resuming
//   video added to an audio call by re-INVITE (RFC 3264 8.2)
//   our camera stopped and started without telling the far end
// Skipped when the fixture is not reachable.

#include <gtest/gtest.h>

#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

#include "engine/engine.h"
#include "engine/null_video.h"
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

  std::optional<CallStatus> wait_state(int id, CallState state, std::chrono::seconds deadline = 15s) {
    return wait_for(id, [state](const CallStatus& call) { return call.state == state; }, deadline);
  }

  // The bodies of the requests sent with this method, oldest first.
  std::vector<std::string> sent(const std::string& method) {
    std::lock_guard lock(_mutex);
    std::vector<std::string> found;
    for (const std::string& text : _sent) {
      if (text.rfind(method + " ", 0) == 0) found.push_back(text);
    }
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

bool eventually(const std::function<bool()>& check, std::chrono::milliseconds deadline = 10s) {
  auto until = std::chrono::steady_clock::now() + deadline;
  while (std::chrono::steady_clock::now() < until) {
    if (check()) return true;
    std::this_thread::sleep_for(100ms);
  }
  return check();
}

// The port of the first m= line of this kind in an SDP body; -1 when there is
// none.
int media_port(const std::string& message, const std::string& kind) {
  auto at = message.find("\nm=" + kind + " ");
  if (at == std::string::npos) return -1;
  return std::stoi(message.substr(at + 4 + kind.size()));
}

class VideoTest : public ::testing::Test {
 protected:
  static void SetUpTestSuite() {
    if (!fixture::reachable()) return;
    recorder = new Recorder;
    engine = new Engine(*recorder, EngineOptions{.log_level = fixture::log_level(), .null_audio = true, .null_video = true});
    engine->set_message_trace(true);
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

  // Video packets going out and coming back, and frames decoded, beyond what
  // there was.
  static bool video_flows(int id, std::uint64_t frames_before) {
    return eventually([&] {
      MediaStats stats = engine->media_stats(id, Media::video);
      return stats.packets_sent > 20 && stats.packets_received > 20 && null_video::frames_rendered() > frames_before + 10;
    });
  }

  static Recorder* recorder;
  static Engine* engine;
  static bool registered;
};

Recorder* VideoTest::recorder = nullptr;
Engine* VideoTest::engine = nullptr;
bool VideoTest::registered = false;

TEST_F(VideoTest, AVideoCallCarriesVP8BothWaysAndDecodesIt) {
  std::uint64_t frames = null_video::frames_rendered();
  int id = engine->place_call("100", true);
  auto active = recorder->wait_for(id, [](const CallStatus& call) { return call.state == CallState::active && call.video; });
  ASSERT_TRUE(active) << "no video on the answered call";
  EXPECT_TRUE(active->video_sending);
  auto invites = recorder->sent("INVITE");
  ASSERT_FALSE(invites.empty());
  EXPECT_GT(media_port(invites.front(), "audio"), 0);
  EXPECT_GT(media_port(invites.front(), "video"), 0);
  EXPECT_EQ(invites.front().find("m=text"), std::string::npos);
  ASSERT_TRUE(video_flows(id, frames)) << "video did not flow both ways";
  EXPECT_EQ(engine->media_stats(id, Media::video).codec, "VP8/90000");
  EXPECT_EQ(engine->media_stats(id).codec, "opus/48000");
}

TEST_F(VideoTest, AnAudioCallOffersNoVideo) {
  int id = engine->place_call("100");
  auto active = recorder->wait_state(id, CallState::active);
  ASSERT_TRUE(active);
  EXPECT_FALSE(active->video);
  auto invites = recorder->sent("INVITE");
  ASSERT_FALSE(invites.empty());
  EXPECT_EQ(media_port(invites.front(), "video"), -1);
  EXPECT_EQ(engine->media_stats(id, Media::video).packets_sent, 0u);
}

TEST_F(VideoTest, HoldAndResumeKeepTheVideo) {
  int id = engine->place_call("100", true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.state == CallState::active && call.video; }));
  ASSERT_TRUE(video_flows(id, null_video::frames_rendered())) << "no video before holding";
  engine->set_hold(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.local_hold; }));
  engine->set_hold(id, false);
  auto resumed = recorder->wait_for(id, [](const CallStatus& call) { return !call.local_hold && call.state == CallState::active && call.video; });
  ASSERT_TRUE(resumed) << "the resumed call lost its video";
  auto invites = recorder->sent("INVITE");
  ASSERT_GE(invites.size(), 3u);
  EXPECT_GT(media_port(invites.back(), "video"), 0) << "the resume dropped the video stream";
  unsigned long received = engine->media_stats(id, Media::video).packets_received;
  std::uint64_t frames = null_video::frames_rendered();
  EXPECT_TRUE(eventually([&] { return engine->media_stats(id, Media::video).packets_received > received + 20; })) << "no video after resuming";
  EXPECT_TRUE(eventually([&] { return null_video::frames_rendered() > frames + 10; })) << "nothing decoded after resuming";
}

TEST_F(VideoTest, AHoldOnAnAudioCallOffersNoVideo) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  engine->set_hold(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.local_hold; }));
  engine->set_hold(id, false);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return !call.local_hold && call.state == CallState::active; }));
  for (const std::string& invite : recorder->sent("INVITE")) EXPECT_EQ(media_port(invite, "video"), -1) << invite;
  EXPECT_FALSE(engine->call(id)->video);
}

TEST_F(VideoTest, VideoAddedToAnAudioCallFlows) {
  int id = engine->place_call("100");
  ASSERT_TRUE(recorder->wait_state(id, CallState::active));
  ASSERT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > 20; })) << "no audio before adding video";
  std::uint64_t frames = null_video::frames_rendered();
  engine->add_video(id);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.video && call.state == CallState::active; })) << "the video was not added";
  auto invites = recorder->sent("INVITE");
  ASSERT_GE(invites.size(), 2u);
  EXPECT_GT(media_port(invites.back(), "video"), 0);
  EXPECT_TRUE(video_flows(id, frames)) << "the added video did not flow";
  // The audio carries on through the change.
  unsigned long audio = engine->media_stats(id).packets_received;
  EXPECT_TRUE(eventually([&] { return engine->media_stats(id).packets_received > audio + 20; }));
}

TEST_F(VideoTest, StoppingTheCameraStopsVideoGoingOutUntilStarted) {
  int id = engine->place_call("100", true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.state == CallState::active && call.video; }));
  ASSERT_TRUE(video_flows(id, null_video::frames_rendered()));
  std::size_t invites = recorder->sent("INVITE").size();
  engine->set_video_sending(id, false);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.video && !call.video_sending; }));
  // Let what was in flight arrive, then nothing more goes.
  std::this_thread::sleep_for(500ms);
  unsigned long sent = engine->media_stats(id, Media::video).packets_sent;
  std::this_thread::sleep_for(1s);
  EXPECT_LE(engine->media_stats(id, Media::video).packets_sent, sent + 2) << "video still going out";
  engine->set_video_sending(id, true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.video && call.video_sending; }));
  EXPECT_TRUE(eventually([&] { return engine->media_stats(id, Media::video).packets_sent > sent + 20; })) << "video did not go out again";
  EXPECT_EQ(recorder->sent("INVITE").size(), invites) << "the far end was sent an offer";
  EXPECT_TRUE(engine->call(id)->video);
}

// The preview shows our camera in its window while one is set. With our
// camera not going out the echo returns nothing, so whatever the null
// renderer draws then is the preview. The null renderer takes any handle.
TEST_F(VideoTest, ThePreviewShowsTheCameraWhileItHasAWindow) {
  int id = engine->place_call("100", true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.state == CallState::active && call.video; }));
  ASSERT_TRUE(video_flows(id, null_video::frames_rendered()));
  engine->set_video_sending(id, false);
  std::this_thread::sleep_for(1s);
  std::uint64_t quiet = null_video::frames_rendered();
  std::this_thread::sleep_for(1s);
  ASSERT_LE(null_video::frames_rendered(), quiet + 2) << "frames still arriving with our camera stopped";

  static int window;
  engine->set_preview_window(&window);
  std::uint64_t before = null_video::frames_rendered();
  EXPECT_TRUE(eventually([&] { return null_video::frames_rendered() > before + 10; }, 5s)) << "the preview drew nothing";

  engine->set_preview_window(nullptr);
  std::this_thread::sleep_for(500ms);
  std::uint64_t after = null_video::frames_rendered();
  std::this_thread::sleep_for(1s);
  EXPECT_LE(null_video::frames_rendered(), after + 2) << "the preview went on without a window";
}

// A window set before the call is used once its video starts, and the call's
// video is unaffected by it.
TEST_F(VideoTest, AWindowSetBeforeTheCallIsUsed) {
  static int remote;
  engine->set_remote_window(&remote);
  std::uint64_t frames = null_video::frames_rendered();
  int id = engine->place_call("100", true);
  ASSERT_TRUE(recorder->wait_for(id, [](const CallStatus& call) { return call.state == CallState::active && call.video; }));
  EXPECT_TRUE(video_flows(id, frames));
  engine->set_remote_window(nullptr);
}

}  // namespace
}  // namespace athenaphone::engine
