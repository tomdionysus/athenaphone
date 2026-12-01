//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The Asterisk fixture (test/asterisk) as the engine's tests reach it:
// ENGINE_TEST_SERVER names its address (default 127.0.0.1), ENGINE_TEST_CA
// its CA (default test/asterisk/tls/ca.crt).

#pragma once

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cstdlib>
#include <fstream>
#include <sstream>
#include <string>

#include "engine/account.h"

namespace athenaphone::engine::fixture {

inline const char* server() {
  const char* name = std::getenv("ENGINE_TEST_SERVER");
  return name ? name : "127.0.0.1";
}

// Whether something answers on the fixture's SIP port.
inline bool reachable(int port = 5060) {
  int fd = ::socket(AF_INET, SOCK_STREAM, 0);
  sockaddr_in to{};
  to.sin_family = AF_INET;
  to.sin_port = htons(static_cast<uint16_t>(port));
  bool ok = ::inet_pton(AF_INET, server(), &to.sin_addr) == 1 && ::connect(fd, reinterpret_cast<sockaddr*>(&to), sizeof(to)) == 0;
  ::close(fd);
  return ok;
}

// PJSIP's log level for a test run: ENGINE_TEST_LOG, default 1.
inline int log_level() {
  const char* level = std::getenv("ENGINE_TEST_LOG");
  return level ? std::atoi(level) : 1;
}

inline std::string ca() {
  const char* path = std::getenv("ENGINE_TEST_CA");
  std::ifstream file(path ? path : ENGINE_SOURCE_DIR "/../test/asterisk/tls/ca.crt");
  std::stringstream pem;
  pem << file.rdbuf();
  return pem.str();
}

// Endpoint 1001, a WebRTC endpoint (DTLS-SRTP, ICE); password "athenaphone".
inline AccountSettings account(Transport transport, const std::string& user = "1001") {
  AccountSettings settings;
  settings.username = user;
  settings.domain = server();
  settings.transport = transport;
  settings.register_expires = 60;
  return settings;
}

}  // namespace athenaphone::engine::fixture
