//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// DTMF sent from the engine, as the far end hears it: the fixture's extension
// 103 reads four digits and raises the AMI event DtmfReceived with them.
//   RFC 4733 telephone-events, when the call negotiated them
//   SIP INFO (application/dtmf-relay), when asked for
//   automatic: RFC 4733 here, since the fixture negotiates telephone-event
// Skipped when the fixture is not reachable.

#include <arpa/inet.h>
#include <gtest/gtest.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <chrono>
#include <condition_variable>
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

// The few lines of the Asterisk Manager Interface the test needs: log in, then
// wait for one event.
class Ami {
 public:
  Ami() {
    _fd = ::socket(AF_INET, SOCK_STREAM, 0);
    sockaddr_in to{};
    to.sin_family = AF_INET;
    to.sin_port = htons(5038);
    ::inet_pton(AF_INET, fixture::server(), &to.sin_addr);
    timeval timeout{1, 0};
    ::setsockopt(_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    _connected = ::connect(_fd, reinterpret_cast<sockaddr*>(&to), sizeof(to)) == 0;
    if (_connected) send("Action: Login\r\nUsername: athenaphone-test\r\nSecret: athenaphone\r\nEvents: user\r\n\r\n");
  }
  ~Ami() { ::close(_fd); }

  bool connected() const { return _connected; }

  // The DtmfReceived event's digits, or nothing by the deadline.
  std::optional<std::string> dtmf_received(std::chrono::seconds deadline = 20s) {
    auto until = std::chrono::steady_clock::now() + deadline;
    while (std::chrono::steady_clock::now() < until) {
      char buffer[1024];
      ssize_t got = ::recv(_fd, buffer, sizeof(buffer), 0);
      if (got > 0) _received.append(buffer, static_cast<size_t>(got));
      size_t event;
      while ((event = _received.find("\r\n\r\n")) != std::string::npos) {
        std::string block = _received.substr(0, event);
        _received.erase(0, event + 4);
        if (block.find("UserEvent: DtmfReceived") == std::string::npos) continue;
        auto digits = block.find("Digits: ");
        if (digits == std::string::npos) return std::string();
        auto end = block.find("\r\n", digits);
        return block.substr(digits + 8, end == std::string::npos ? std::string::npos : end - digits - 8);
      }
    }
    return {};
  }

 private:
  void send(const std::string& text) { ::send(_fd, text.data(), text.size(), 0); }

  int _fd;
  bool _connected = false;
  std::string _received;
};

class Recorder : public Listener {
 public:
  void on_registration(const Registration& registration) override {
    std::lock_guard lock(_mutex);
    _registered = registration.state == Registration::State::registered;
    _changed.notify_all();
  }

  void on_call(const CallStatus& call) override {
    std::lock_guard lock(_mutex);
    if (call.state == CallState::active) _active.push_back(call.id);
    _changed.notify_all();
  }

  bool wait_registered() {
    std::unique_lock lock(_mutex);
    return _changed.wait_for(lock, 15s, [&] { return _registered; });
  }

  bool wait_active(int id) {
    std::unique_lock lock(_mutex);
    return _changed.wait_for(lock, 15s, [&] { return std::find(_active.begin(), _active.end(), id) != _active.end(); });
  }

 private:
  std::mutex _mutex;
  std::condition_variable _changed;
  bool _registered = false;
  std::vector<int> _active;
};

class DtmfTest : public ::testing::Test {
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
  }

  void TearDown() override {
    if (engine) engine->hangup_all();
  }

  // Calls 103, sends "4729" once it is listening, and returns what it heard.
  std::optional<std::string> digits_heard(DtmfMethod method) {
    Ami ami;
    EXPECT_TRUE(ami.connected()) << "no AMI";
    int id = engine->place_call("103");
    EXPECT_TRUE(recorder->wait_active(id));
    std::this_thread::sleep_for(2s);  // 103 waits a second, then beeps, before it reads
    engine->send_dtmf(id, "4729", method);
    return ami.dtmf_received();
  }

  static Recorder* recorder;
  static Engine* engine;
  static bool registered;
};

Recorder* DtmfTest::recorder = nullptr;
Engine* DtmfTest::engine = nullptr;
bool DtmfTest::registered = false;

TEST_F(DtmfTest, SendsDigitsAsRfc4733TelephoneEvents) { EXPECT_EQ(digits_heard(DtmfMethod::rfc4733), "4729"); }

TEST_F(DtmfTest, SendsDigitsBySipInfo) { EXPECT_EQ(digits_heard(DtmfMethod::info), "4729"); }

TEST_F(DtmfTest, AutomaticUsesTelephoneEventsWhereNegotiated) { EXPECT_EQ(digits_heard(DtmfMethod::automatic), "4729"); }

}  // namespace
}  // namespace athenaphone::engine
