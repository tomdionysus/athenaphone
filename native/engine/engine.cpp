//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

#include "engine/engine.h"

#include <stdexcept>

namespace athenaphone::engine {
namespace {

pjsip_transport_type_e transport_type(Transport transport) {
  switch (transport) {
    case Transport::tcp:
      return PJSIP_TRANSPORT_TCP;
    case Transport::tls:
      return PJSIP_TRANSPORT_TLS;
    default:
      return PJSIP_TRANSPORT_UDP;
  }
}

// A REGISTER's outcome as the app reports it: 2xx with a binding is
// registered, 2xx without one (expires 0) unregistered, anything else a
// failure carrying its code, a transport error included.
Registration from(const pj::OnRegStateParam& prm) {
  Registration registration;
  registration.status_code = prm.code;
  registration.reason = prm.reason;
  if (prm.code / 100 == 2) {
    registration.state = prm.expiration > 0 ? Registration::State::registered : Registration::State::unregistered;
  } else {
    registration.state = Registration::State::failed;
  }
  return registration;
}

}  // namespace

class Engine::Account : public pj::Account {
 public:
  explicit Account(Engine& engine) : _engine(engine) {}
  ~Account() override { shutdown(); }

  void onRegState(pj::OnRegStateParam& prm) override { _engine.report(from(prm)); }

 private:
  Engine& _engine;
};

Engine::Engine(Listener& listener, EngineOptions options) : _listener(listener), _endpoint(std::make_unique<pj::Endpoint>()) {
  try {
    _endpoint->libCreate();
    pj::EpConfig config;
    config.logConfig.level = static_cast<unsigned>(options.log_level);
    config.logConfig.consoleLevel = static_cast<unsigned>(options.log_level);
    config.uaConfig.maxCalls = 4;
    _endpoint->libInit(config);
    _endpoint->libStart();
  } catch (const pj::Error& error) {
    throw std::runtime_error("PJSIP did not start: " + error.info());
  }
}

Engine::~Engine() {
  stop();
  _endpoint->libDestroy();
}

void Engine::start(const AccountSettings& settings, const std::string& password, const std::string& ca_pem) {
  pj::AccountConfig config = account_config(settings, password);
  stop();
  try {
    pj::TransportConfig transport;
    transport.port = 0;
    if (settings.transport == Transport::tls) {
      transport.tlsConfig.CaBuf = ca_pem;
      transport.tlsConfig.verifyServer = true;
    }
    _transport_id = _endpoint->transportCreate(transport_type(settings.transport), transport);
    config.sipConfig.transportId = _transport_id;

    report({Registration::State::registering, 0, {}});
    _account = std::make_unique<Account>(*this);
    _account->create(config);
  } catch (const pj::Error& error) {
    stop();
    throw std::runtime_error("PJSIP could not set the account up: " + error.info());
  }
}

void Engine::unregister() {
  if (!_account) return;
  try {
    _account->setRegistration(false);
  } catch (const pj::Error& error) {
    throw std::runtime_error("PJSIP could not unregister: " + error.info());
  }
}

void Engine::stop() {
  _account.reset();
  if (_transport_id >= 0) {
    try {
      _endpoint->transportClose(_transport_id);
    } catch (const pj::Error&) {
      // Already gone with its connection; nothing left to close.
    }
    _transport_id = -1;
  }
  std::lock_guard lock(_mutex);
  _registration = {};
}

Registration Engine::registration() const {
  std::lock_guard lock(_mutex);
  return _registration;
}

void Engine::report(Registration registration) {
  {
    std::lock_guard lock(_mutex);
    _registration = registration;
  }
  _listener.on_registration(registration);
}

}  // namespace athenaphone::engine
