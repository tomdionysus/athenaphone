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

#include <arpa/inet.h>
#include <gtest/gtest.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <fstream>
#include <mutex>
#include <optional>
#include <sstream>
#include <vector>

#include "engine/engine.h"

namespace athenaphone::engine {
namespace {

using State = Registration::State;
using namespace std::chrono_literals;

const char* server() {
  const char* name = std::getenv("ENGINE_TEST_SERVER");
  return name ? name : "127.0.0.1";
}

bool reachable(const char* address, int port) {
  int fd = ::socket(AF_INET, SOCK_STREAM, 0);
  sockaddr_in to{};
  to.sin_family = AF_INET;
  to.sin_port = htons(static_cast<uint16_t>(port));
  bool ok = ::inet_pton(AF_INET, address, &to.sin_addr) == 1 && ::connect(fd, reinterpret_cast<sockaddr*>(&to), sizeof(to)) == 0;
  ::close(fd);
  return ok;
}

std::string fixture_ca() {
  const char* path = std::getenv("ENGINE_TEST_CA");
  std::ifstream file(path ? path : ENGINE_SOURCE_DIR "/../test/asterisk/tls/ca.crt");
  std::stringstream pem;
  pem << file.rdbuf();
  return pem.str();
}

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

AccountSettings fixture_account(Transport transport) {
  AccountSettings settings;
  settings.username = "1001";
  settings.domain = server();
  settings.transport = transport;
  settings.register_expires = 60;
  return settings;
}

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
    if (!reachable(server(), 5060)) GTEST_SKIP() << "the Asterisk fixture is not reachable at " << server();
    recorder->clear();
  }

  void TearDown() override { engine->stop(); }

  static Recorder* recorder;
  static Engine* engine;
};

Recorder* RegistrationTest::recorder = nullptr;
Engine* RegistrationTest::engine = nullptr;

TEST_F(RegistrationTest, RegistersOverUdp) {
  engine->start(fixture_account(Transport::udp), "athenaphone");
  auto registered = recorder->wait_for(State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(RegistrationTest, RegistersOverTcp) {
  engine->start(fixture_account(Transport::tcp), "athenaphone");
  auto registered = recorder->wait_for(State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(RegistrationTest, RegistersOverTlsVerifyingTheServer) {
  std::string ca = fixture_ca();
  ASSERT_FALSE(ca.empty()) << "no fixture CA: run test/asterisk/scripts/generate-certs.sh";
  engine->start(fixture_account(Transport::tls), "athenaphone", ca);
  auto registered = recorder->wait_for(State::registered);
  ASSERT_TRUE(registered);
  EXPECT_EQ(registered->status_code, 200);
}

TEST_F(RegistrationTest, RefusesTlsWhenTheServersCaIsNotTrusted) {
  engine->start(fixture_account(Transport::tls), "athenaphone");
  EXPECT_TRUE(recorder->wait_for(State::failed));
  EXPECT_FALSE(recorder->wait_for(State::registered, 1s));
}

TEST_F(RegistrationTest, ReportsAWrongPasswordAsAFailureWith401) {
  engine->start(fixture_account(Transport::tcp), "wrong-password");
  auto failed = recorder->wait_for(State::failed);
  ASSERT_TRUE(failed);
  EXPECT_EQ(failed->status_code, 401);
}

TEST_F(RegistrationTest, UnregistersOnRequest) {
  engine->start(fixture_account(Transport::tcp), "athenaphone");
  ASSERT_TRUE(recorder->wait_for(State::registered));
  recorder->clear();
  engine->unregister();
  auto unregistered = recorder->wait_for(State::unregistered);
  ASSERT_TRUE(unregistered);
  EXPECT_EQ(unregistered->status_code, 200);
}

}  // namespace
}  // namespace athenaphone::engine
