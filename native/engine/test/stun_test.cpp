//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Behind NAT, the address a call's media is published at comes from STUN
// (RFC 5389): the test runs a STUN server of its own that maps every Binding
// request to 192.0.2.7:40000, and the engine must publish that address for
// its media, not the machine's own. Without a STUN server the local address
// is published. Skipped when the fixture is not reachable.

#include <arpa/inet.h>
#include <gtest/gtest.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

#include "engine/engine.h"
#include "engine/test/fixture.h"

namespace athenaphone::engine {
namespace {

using namespace std::chrono_literals;

constexpr uint32_t magic_cookie = 0x2112A442;

// Answers every STUN Binding request with XOR-MAPPED-ADDRESS 192.0.2.7:40000.
class StunServer {
 public:
  StunServer() {
    _fd = ::socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in at{};
    at.sin_family = AF_INET;
    at.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    ::bind(_fd, reinterpret_cast<sockaddr*>(&at), sizeof(at));
    socklen_t length = sizeof(at);
    ::getsockname(_fd, reinterpret_cast<sockaddr*>(&at), &length);
    _port = ntohs(at.sin_port);
    timeval timeout{0, 200000};
    ::setsockopt(_fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
    _thread = std::thread([this] { serve(); });
  }

  ~StunServer() {
    _running = false;
    _thread.join();
    ::close(_fd);
  }

  int port() const { return _port; }
  int requests() const { return _requests; }

 private:
  void serve() {
    while (_running) {
      unsigned char request[1500];
      sockaddr_in from{};
      socklen_t from_length = sizeof(from);
      ssize_t got = ::recvfrom(_fd, request, sizeof(request), 0, reinterpret_cast<sockaddr*>(&from), &from_length);
      if (got < 20 || request[0] != 0x00 || request[1] != 0x01) continue;  // Binding requests only
      ++_requests;
      unsigned char response[32] = {0x01, 0x01, 0x00, 0x0c};  // Binding success, 12 bytes of attributes
      std::memcpy(response + 4, request + 4, 16);             // magic cookie and transaction id
      unsigned char* attribute = response + 20;
      attribute[0] = 0x00;  // XOR-MAPPED-ADDRESS
      attribute[1] = 0x20;
      attribute[2] = 0x00;
      attribute[3] = 0x08;
      attribute[4] = 0x00;
      attribute[5] = 0x01;  // IPv4
      uint16_t port = htons(40000 ^ (magic_cookie >> 16));
      uint32_t address = htonl(((192u << 24) | (0u << 16) | (2u << 8) | 7u) ^ magic_cookie);
      std::memcpy(attribute + 6, &port, 2);
      std::memcpy(attribute + 8, &address, 4);
      ::sendto(_fd, response, sizeof(response), 0, reinterpret_cast<sockaddr*>(&from), from_length);
    }
  }

  int _fd;
  int _port = 0;
  std::atomic<bool> _running{true};
  std::atomic<int> _requests{0};
  std::thread _thread;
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
    if (call.state == CallStatus::State::active) _active.push_back(call.id);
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

class StunTest : public ::testing::Test {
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

  // The address the echo call's media is published at, with `stun` as the
  // account's ICE servers.
  std::string published_with(std::vector<IceServer> stun) {
    AccountSettings settings = fixture::account(Transport::tcp);
    settings.media_encryption = MediaEncryption::off;
    settings.ice_servers = std::move(stun);
    engine->start(settings, "athenaphone");
    EXPECT_TRUE(recorder->wait_registered());
    int id = engine->place_call("100");
    EXPECT_TRUE(recorder->wait_active(id));
    return engine->media_stats(id).published_address;
  }

  static Recorder* recorder;
  static Engine* engine;
};

Recorder* StunTest::recorder = nullptr;
Engine* StunTest::engine = nullptr;

TEST_F(StunTest, MediaIsPublishedAtTheAddressStunMapsItTo) {
  StunServer stun;
  std::string published = published_with({{"stun:127.0.0.1:" + std::to_string(stun.port()), "", ""}});
  EXPECT_GT(stun.requests(), 0) << "the engine never asked the STUN server";
  EXPECT_EQ(published, "192.0.2.7:40000");
}

TEST_F(StunTest, WithoutStunTheLocalAddressIsPublished) { EXPECT_NE(published_with({}).rfind("192.0.2.7", 0), 0u); }

}  // namespace
}  // namespace athenaphone::engine
