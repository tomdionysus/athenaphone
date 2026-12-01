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

  void onIncomingCall(pj::OnIncomingCallParam& prm) override;

 private:
  Engine& _engine;
};

// Opus first, then G.722 and G.711; the rest off, so a server picks one of
// these or refuses (PJSIP would otherwise lead with Speex).
void set_codec_order(pj::Endpoint& endpoint) {
  static const std::pair<const char*, pj_uint8_t> order[] = {{"opus/", 255}, {"G722/", 254}, {"PCMU/", 253}, {"PCMA/", 252}};
  for (const pj::CodecInfo& codec : endpoint.codecEnum2()) {
    pj_uint8_t priority = 0;
    for (const auto& [prefix, rank] : order) {
      if (codec.codecId.rfind(prefix, 0) == 0) priority = rank;
    }
    endpoint.codecSetPriority(codec.codecId, priority);
  }
}

Engine::Engine(Listener& listener, EngineOptions options) : _listener(listener), _endpoint(std::make_unique<pj::Endpoint>()) {
  try {
    _endpoint->libCreate();
    pj::EpConfig config;
    config.logConfig.level = static_cast<unsigned>(options.log_level);
    config.logConfig.consoleLevel = static_cast<unsigned>(options.log_level);
    // Room enough that PJSIP, rotating through its call slots, does not hand
    // a just-ended call's id to a new one while anything still holds the old.
    config.uaConfig.maxCalls = 16;
    _endpoint->libInit(config);
    _endpoint->libStart();
    if (options.null_audio) _endpoint->audDevManager().setNullDev();
    set_codec_order(*_endpoint);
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

    _domain = settings.domain;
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
  // Calls go before the account they belong to; their destructors end any
  // still up.
  std::map<int, std::shared_ptr<SipCall>> calls;
  {
    std::lock_guard lock(_mutex);
    calls.swap(_calls);
  }
  calls.clear();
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

// One call leg. Its state is kept here as the app sees it, and reported on
// every change; PJSIP's callbacks arrive on its worker thread, holding its
// lock, so nothing here waits on the engine's mutex while calling PJSIP.
class Engine::SipCall : public pj::Call {
 public:
  SipCall(Engine& engine, pj::Account& account, CallStatus::Direction direction, int id = PJSUA_INVALID_ID) : pj::Call(account, id), _engine(engine) {
    _state.direction = direction;
  }

  void onCallState(pj::OnCallStateParam&) override {
    pj::CallInfo info = getInfo();
    CallStatus state = snapshot();
    state.id = info.id;
    state.remote = info.remoteUri;
    state.status_code = info.lastStatusCode;
    state.reason = info.lastReason;
    switch (info.state) {
      case PJSIP_INV_STATE_CALLING:
        state.state = CallStatus::State::calling;
        break;
      case PJSIP_INV_STATE_INCOMING:
        state.state = CallStatus::State::ringing;
        break;
      case PJSIP_INV_STATE_EARLY:
        state.state = state.direction == CallStatus::Direction::inbound ? CallStatus::State::ringing : CallStatus::State::early;
        break;
      case PJSIP_INV_STATE_CONNECTING:
        state.state = state.direction == CallStatus::Direction::inbound ? CallStatus::State::answering : CallStatus::State::active;
        break;
      case PJSIP_INV_STATE_CONFIRMED:
        state.state = CallStatus::State::active;
        break;
      case PJSIP_INV_STATE_DISCONNECTED:
        state.state = CallStatus::State::ended;
        state.local_hold = state.remote_hold = false;
        break;
      default:
        break;
    }
    update(state);
    // PJSIP reuses call ids, and a Call deleted later would clear and hang up
    // whichever call holds its id by then; this callback is the documented
    // place to let it go. Nothing may touch `this` after forget().
    if (info.state == PJSIP_INV_STATE_DISCONNECTED) _engine.forget(info.id);
  }

  void onCallMediaState(pj::OnCallMediaStateParam&) override {
    pj::CallInfo info = getInfo();
    CallStatus state = snapshot();
    state.local_hold = state.remote_hold = false;
    for (const pj::CallMediaInfo& media : info.media) {
      if (media.type != PJMEDIA_TYPE_AUDIO) continue;
      state.local_hold = media.status == PJSUA_CALL_MEDIA_LOCAL_HOLD;
      state.remote_hold = media.status == PJSUA_CALL_MEDIA_REMOTE_HOLD;
      if (media.status == PJSUA_CALL_MEDIA_ACTIVE) connect_audio(static_cast<int>(media.index), state.muted);
    }
    update(state);
  }

  // Joins the call's audio to the sound device: what we hear always, what we
  // say unless muted.
  void connect_audio(int index, bool muted) {
    pj::AudDevManager& devices = pj::Endpoint::instance().audDevManager();
    pj::AudioMedia audio = getAudioMedia(index);
    audio.startTransmit(devices.getPlaybackDevMedia());
    if (muted) {
      devices.getCaptureDevMedia().stopTransmit(audio);
    } else {
      devices.getCaptureDevMedia().startTransmit(audio);
    }
  }

  void set_muted(bool muted) {
    pj::CallInfo info = getInfo();
    for (const pj::CallMediaInfo& media : info.media) {
      if (media.type == PJMEDIA_TYPE_AUDIO && media.status == PJSUA_CALL_MEDIA_ACTIVE) connect_audio(static_cast<int>(media.index), muted);
    }
    CallStatus state = snapshot();
    state.muted = muted;
    update(state);
  }

  void mark_ended_locally() {
    std::lock_guard lock(_mutex);
    _state.ended_locally = true;
  }

  CallStatus snapshot() const {
    std::lock_guard lock(_mutex);
    return _state;
  }

 private:
  void update(const CallStatus& state) {
    {
      std::lock_guard lock(_mutex);
      bool locally = _state.ended_locally;
      _state = state;
      _state.ended_locally = locally;
    }
    _engine.report(snapshot());
  }

  Engine& _engine;
  mutable std::mutex _mutex;
  CallStatus _state;
};

std::shared_ptr<Engine::SipCall> Engine::find(int id) const {
  std::lock_guard lock(_mutex);
  auto found = _calls.find(id);
  return found == _calls.end() ? nullptr : found->second;
}

std::shared_ptr<Engine::SipCall> Engine::adopt(std::shared_ptr<SipCall> call) {
  std::lock_guard lock(_mutex);
  if (call->snapshot().state != CallStatus::State::ended) _calls[call->getId()] = call;
  return call;
}

void Engine::forget(int id) {
  std::shared_ptr<SipCall> call;
  {
    std::lock_guard lock(_mutex);
    auto found = _calls.find(id);
    if (found == _calls.end()) return;
    call = std::move(found->second);
    _calls.erase(found);
  }
  // `call` goes here, unless a method on another thread still holds it.
}

void Engine::report(const CallStatus& call) { _listener.on_call(call); }

void Engine::Account::onIncomingCall(pj::OnIncomingCallParam& prm) {
  auto adopted = _engine.adopt(std::make_shared<SipCall>(_engine, *this, CallStatus::Direction::inbound, prm.callId));
  // Ring at once: answer 180 so the caller hears ringing while the app
  // decides.
  pj::CallOpParam ringing;
  ringing.statusCode = PJSIP_SC_RINGING;
  adopted->answer(ringing);
}

int Engine::place_call(const std::string& target) {
  if (!_account) throw std::logic_error("no account is running");
  std::string uri = target.rfind("sip:", 0) == 0 || target.rfind("sips:", 0) == 0 ? target : "sip:" + target + "@" + _domain;
  auto call = std::make_shared<SipCall>(*this, *_account, CallStatus::Direction::outbound);
  pj::CallOpParam param(true);
  param.opt.videoCount = 0;
  param.opt.textCount = 0;
  try {
    call->makeCall(uri, param);
  } catch (const pj::Error& error) {
    throw std::runtime_error("PJSIP could not place the call: " + error.info());
  }
  // The id exists only once makeCall has run; a call that ended meanwhile is
  // not kept (adopt checks under the lock forget takes).
  int id = call->getId();
  adopt(call);
  return id;
}

void Engine::answer(int id) {
  auto call = find(id);
  if (!call) return;
  pj::CallOpParam param(true);
  param.statusCode = PJSIP_SC_OK;
  param.opt.videoCount = 0;
  param.opt.textCount = 0;
  call->answer(param);
}

void Engine::reject(int id, int status_code) {
  auto call = find(id);
  if (!call) return;
  call->mark_ended_locally();
  pj::CallOpParam param;
  param.statusCode = static_cast<pjsip_status_code>(status_code);
  call->hangup(param);
}

void Engine::hangup(int id) {
  auto call = find(id);
  if (!call || call->snapshot().state == CallStatus::State::ended) return;
  call->mark_ended_locally();
  pj::CallOpParam param;
  call->hangup(param);
}

void Engine::hangup_all() {
  std::vector<int> ids;
  {
    std::lock_guard lock(_mutex);
    for (const auto& [id, call] : _calls) ids.push_back(id);
  }
  for (int id : ids) hangup(id);
}

void Engine::set_hold(int id, bool held) {
  auto call = find(id);
  if (!call) return;
  if (held) {
    call->setHold(pj::CallOpParam(true));
  } else {
    pj::CallOpParam param(true);
    param.opt.flag = PJSUA_CALL_UNHOLD;
    param.opt.videoCount = 0;
    param.opt.textCount = 0;
    call->reinvite(param);
  }
}

void Engine::set_muted(int id, bool muted) {
  if (auto call = find(id)) call->set_muted(muted);
}

std::optional<CallStatus> Engine::call(int id) const {
  auto call = find(id);
  if (!call) return {};
  return call->snapshot();
}

MediaStats Engine::media_stats(int id) const {
  auto call = find(id);
  MediaStats stats;
  if (!call || call->snapshot().state == CallStatus::State::ended) return stats;
  try {
    pj::StreamStat stat = call->getStreamStat(0);
    stats.packets_sent = stat.rtcp.txStat.pkt;
    stats.packets_received = stat.rtcp.rxStat.pkt;
    pj::StreamInfo info = call->getStreamInfo(0);
    stats.codec = info.codecName + "/" + std::to_string(info.codecClockRate);
  } catch (const pj::Error&) {
    // No stream yet, or no longer.
  }
  return stats;
}

}  // namespace athenaphone::engine
