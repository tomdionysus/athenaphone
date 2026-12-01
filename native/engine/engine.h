//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The SIP engine on PJSIP: one account at a time, as the app runs it. It owns
// PJSIP's endpoint, of which there is one per process, so there is one Engine
// per process too. Events reach the Listener on PJSIP's worker thread; a
// binding that needs them elsewhere moves them itself.
//
// Registration is what it does so far; calls follow (TODO/pjsip-engine.md,
// step 3).

#pragma once

#include <memory>
#include <mutex>
#include <string>

#include "engine/account.h"

namespace athenaphone::engine {

struct Registration {
  enum class State { unregistered, registering, registered, failed };
  State state = State::unregistered;
  int status_code = 0;  // the last REGISTER's final response; 0 before any
  std::string reason;
};

class Listener {
 public:
  virtual ~Listener() = default;
  virtual void on_registration(const Registration& registration) = 0;
};

struct EngineOptions {
  int log_level = 1;  // PJSIP's console log level, 0 to 6
};

class Engine {
 public:
  Engine(Listener& listener, EngineOptions options = {});
  ~Engine();
  Engine(const Engine&) = delete;
  Engine& operator=(const Engine&) = delete;

  // Register `settings`, replacing any account already running. Throws
  // std::invalid_argument for settings account_config() refuses, and
  // std::runtime_error when PJSIP cannot set the account up.
  void start(const AccountSettings& settings, const std::string& password, const std::string& ca_pem = {});

  // Unregister and drop the account. The listener hears `unregistered` once
  // the server has answered.
  void unregister();

  // Drop the account and its transport without waiting for the server.
  void stop();

  Registration registration() const;

 private:
  class Account;
  friend class Account;
  void report(Registration registration);

  Listener& _listener;
  mutable std::mutex _mutex;
  Registration _registration;
  std::unique_ptr<pj::Endpoint> _endpoint;
  std::unique_ptr<Account> _account;
  int _transport_id = -1;
};

}  // namespace athenaphone::engine
