//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

#include "engine/engine.h"

#include <pjmedia/transport_srtp.h>

#include "engine/websocket.h"

#include <atomic>
#include <set>
#include <stdexcept>

namespace athenaphone::engine {
namespace {

LogSink& log_sink() {
  static LogSink sink;
  return sink;
}

// pjlib's log function, handing each line to the sink without its newline.
void forward_log(int level, const char* data, int length) {
  std::string_view line(data, static_cast<std::size_t>(length));
  while (!line.empty() && (line.back() == '\n' || line.back() == '\r')) line.remove_suffix(1);
  if (log_sink()) log_sink()(level, line);
}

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
    auto* rdata = static_cast<pjsip_rx_data*>(prm.rdata.pjRxData);
    if (rdata && rdata->msg_info.msg) {
      auto* retry = static_cast<pjsip_retry_after_hdr*>(pjsip_msg_find_hdr(rdata->msg_info.msg, PJSIP_H_RETRY_AFTER, nullptr));
      if (retry) registration.retry_after = static_cast<int>(retry->ivalue);
    }
  }
  return registration;
}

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

// Whether the call's first media stream has SRTP keys in place.
bool media_encrypted(int pjsua_id) {
  pjmedia_transport_info info;
  pjmedia_transport_info_init(&info);
  if (pjsua_call_get_med_transport_info(pjsua_id, 0, &info) != PJ_SUCCESS) return false;
  auto* srtp = static_cast<pjmedia_srtp_info*>(pjmedia_transport_info_get_spc_info(&info, PJMEDIA_TRANSPORT_TYPE_SRTP));
  return srtp && srtp->active;
}

// Whether the call's media is SRTP still waiting for its keys (DTLS agreeing
// them); plain RTP and established SRTP are not.
bool keys_pending(int pjsua_id) {
  pjmedia_transport_info info;
  pjmedia_transport_info_init(&info);
  if (pjsua_call_get_med_transport_info(pjsua_id, 0, &info) != PJ_SUCCESS) return false;
  auto* srtp = static_cast<pjmedia_srtp_info*>(pjmedia_transport_info_get_spc_info(&info, PJMEDIA_TRANSPORT_TYPE_SRTP));
  return srtp && !srtp->active && srtp->use != PJMEDIA_SRTP_DISABLED && srtp->peer_use != PJMEDIA_SRTP_DISABLED;
}

pj::CallOpParam audio_only(bool defaults = true) {
  pj::CallOpParam param(defaults);
  param.opt.videoCount = 0;
  param.opt.textCount = 0;
  return param;
}

// PJSIP tells no one when DTLS finishes agreeing keys; pjsua only logs it. A
// call waiting for its keys chains its own handler in front of pjsua's on the
// SRTP transport, and the handler hands the news to PJSIP's timer thread,
// since calling back into pjsua from inside media processing could deadlock.
struct KeyWatch {
  pjmedia_srtp_cb pjsua_callback;
  Engine* engine;
  int id;
};

std::mutex key_watch_mutex;
std::map<pjmedia_transport*, KeyWatch> key_watches;

struct KeysReady {
  Engine* engine;
  int id;
};

// The message trace: a PJSIP module beside pjsua's own logger, at the same
// place in the stack, so it sees each message as sent (printed into its
// buffer) and as received (before parsing changes anything). One endpoint
// per process, so one listener at a time.
std::atomic<Listener*> traced_listener{nullptr};

void trace(bool sent, const pjsip_transport* transport, const char* data, std::size_t length) {
  Listener* listener = traced_listener.load();
  if (!listener || !data || !length) return;
  SipMessage message;
  message.sent = sent;
  message.transport = transport && transport->type_name ? transport->type_name : "";
  message.text.assign(data, length);
  listener->on_message(message);
}

pj_bool_t trace_rx(pjsip_rx_data* rdata) {
  trace(false, rdata->tp_info.transport, rdata->msg_info.msg_buf, static_cast<std::size_t>(rdata->msg_info.len));
  return PJ_FALSE;
}

pj_status_t trace_tx(pjsip_tx_data* tdata) {
  trace(true, tdata->tp_info.transport, tdata->buf.start, static_cast<std::size_t>(tdata->buf.cur - tdata->buf.start));
  return PJ_SUCCESS;
}

pjsip_module trace_module = [] {
  pjsip_module module{};
  module.id = -1;
  module.name = pj_str(const_cast<char*>("mod-athenaphone-trace"));
  module.priority = PJSIP_MOD_PRIORITY_TRANSPORT_LAYER - 1;
  module.on_rx_request = &trace_rx;
  module.on_rx_response = &trace_rx;
  module.on_tx_request = &trace_tx;
  module.on_tx_response = &trace_tx;
  return module;
}();

}  // namespace

// PJSIP's endpoint, keeping hold of every connection it opens (TCP, TLS), so
// that stop() can shut them down: left open, a TLS connection verified under
// one account's CA could carry the next account's requests, whatever that
// account trusts.
class Engine::SipEndpoint : public pj::Endpoint {
 public:
  void onTransportState(const pj::OnTransportStateParam& prm) override {
    auto* transport = static_cast<pjsip_transport*>(prm.hnd);
    if (!transport || !(transport->flag & PJSIP_TRANSPORT_RELIABLE)) return;
    std::lock_guard lock(_mutex);
    if (prm.state == PJSIP_TP_STATE_CONNECTED) {
      if (_connections.insert(transport).second) pjsip_transport_add_ref(transport);
    } else if (prm.state == PJSIP_TP_STATE_DISCONNECTED || prm.state == PJSIP_TP_STATE_SHUTDOWN) {
      if (_connections.erase(transport)) pjsip_transport_dec_ref(transport);
    }
  }

  // Shuts every open connection down. PJSIP reports state from inside the
  // shutdown, so it runs outside the lock, on connections already let go.
  void shut_connections() {
    std::set<pjsip_transport*> connections;
    {
      std::lock_guard lock(_mutex);
      connections.swap(_connections);
    }
    for (pjsip_transport* transport : connections) {
      pjsip_transport_shutdown(transport);
      pjsip_transport_dec_ref(transport);
    }
  }

 private:
  std::mutex _mutex;
  std::set<pjsip_transport*> _connections;
};

class Engine::Account : public pj::Account {
 public:
  Account(Engine& engine, unsigned generation) : _engine(engine), _generation(generation) {}
  ~Account() override { shutdown(); }

  void onRegState(pj::OnRegStateParam& prm) override { _engine.report(from(prm), _generation); }

  void onIncomingCall(pj::OnIncomingCallParam& prm) override;

 private:
  Engine& _engine;
  const unsigned _generation;
};

// One call leg. Its state is kept here as the app sees it, and reported on
// every change; PJSIP's callbacks arrive on its worker thread, holding its
// lock, so nothing here waits on the engine's mutex while calling PJSIP.
class Engine::SipCall : public pj::Call {
 public:
  SipCall(Engine& engine, pj::Account& account, int id, CallStatus::Direction direction, int pjsua_id = PJSUA_INVALID_ID, std::string target = {},
          bool may_retry_plain = false)
      : pj::Call(account, pjsua_id), _engine(engine), _target(std::move(target)), _may_retry_plain(may_retry_plain) {
    _state.id = id;
    _state.direction = direction;
  }

  void onCallState(pj::OnCallStateParam&) override {
    pj::CallInfo info = getInfo();
    CallStatus state = snapshot();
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
        // Inbound: our 200 is out, no ACK yet. Outbound: the 200 is in and
        // our ACK on its way; active once confirmed.
        state.state = state.direction == CallStatus::Direction::inbound ? CallStatus::State::answering : CallStatus::State::early;
        break;
      case PJSIP_INV_STATE_CONFIRMED:
        state.state = CallStatus::State::active;
        state.encrypted = media_encrypted(info.id);
        break;
      case PJSIP_INV_STATE_DISCONNECTED:
        state.state = CallStatus::State::ended;
        state.local_hold = state.remote_hold = false;
        break;
      default:
        break;
    }

    if (info.state == PJSIP_INV_STATE_DISCONNECTED) {
      unwatch_keys();
      // A refused encrypted offer, under the preferred policy: the same call
      // goes again in plain RTP and the app never sees this attempt end.
      if (_may_retry_plain && info.lastStatusCode == PJSIP_SC_NOT_ACCEPTABLE_HERE && !snapshot().ended_locally &&
          _engine.schedule_retry_in_plain(state.id, _target)) {
        _engine.forget(state.id);  // unreported: the retry carries the call on
        return;
      }
      update(state);
      // PJSIP reuses its call ids, and a Call deleted later would clear and
      // hang up whichever call holds its id by then; this callback is the
      // documented place to let it go. Nothing may touch `this` after
      // forget().
      _engine.forget(state.id);
      return;
    }
    update(state);
  }

  void onDtmfDigit(pj::OnDtmfDigitParam& prm) override {
    if (!prm.digit.empty()) _engine._listener.on_dtmf(snapshot().id, prm.digit[0]);
  }

  void onStreamCreated(pj::OnStreamCreatedParam& prm) override {
    if (prm.streamIdx != 0) return;
    std::lock_guard lock(_mutex);
    _transport = pjmedia_stream_get_transport(static_cast<pjmedia_stream*>(prm.stream));
  }

  void onStreamDestroyed(pj::OnStreamDestroyedParam& prm) override {
    if (prm.streamIdx != 0) return;
    unwatch_keys();
    std::lock_guard lock(_mutex);
    _transport = nullptr;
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
    state.encrypted = media_encrypted(info.id);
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

  // Hold or resume, applied from PJSIP's timer thread, so it never interleaves
  // with pjsua's own offers: at once when it can, otherwise when what is in
  // the way is done. The latest request wins. In the way are DTLS agreeing
  // keys (a re-INVITE mid-handshake restarts SRTP keying, and the handshake
  // never completes) and an offer of ours still unanswered (RFC 3261 14.1
  // allows no second; pjsip drops it, or throws and later aborts).
  void request_hold(bool held) {
    {
      std::lock_guard lock(_mutex);
      _wanted_hold = held;
    }
    schedule_hold();
  }

  // On PJSIP's timer: the hold asked for, if any, unless something is in the
  // way; whatever is in the way schedules this again when it is done.
  void apply_wanted_hold() {
    if (getId() == PJSUA_INVALID_ID) return;
    if (keys_pending(getId())) {
      watch_keys();
      if (keys_pending(getId())) return;  // the keys will say when
    }
    std::optional<bool> held;
    {
      std::lock_guard lock(_mutex);
      if (!_offers_out.empty()) return;  // its answer will say when
      held.swap(_wanted_hold);
    }
    if (!held) return;
    try {
      apply_hold(*held);
    } catch (const pj::Error& error) {
      PJ_LOG(2, ("engine", "call %d: hold or resume not sent: %s", _state.id, error.info().c_str()));
    }
  }

  // Our INVITE and UPDATE transactions carry offers; while one is unanswered
  // no other may go.
  void onCallTsxState(pj::OnCallTsxStateParam& prm) override {
    if (prm.e.type != PJSIP_EVENT_TSX_STATE) return;
    const pj::SipTransaction& tsx = prm.e.body.tsxState.tsx;
    if (tsx.role != PJSIP_ROLE_UAC || (tsx.method != "INVITE" && tsx.method != "UPDATE")) return;
    bool freed = false;
    {
      std::lock_guard lock(_mutex);
      if (tsx.state < PJSIP_TSX_STATE_COMPLETED) {
        _offers_out.insert(tsx.pjTransaction);
      } else if (_offers_out.erase(tsx.pjTransaction)) {
        freed = _offers_out.empty() && _wanted_hold.has_value();
      }
    }
    if (freed) schedule_hold();
  }

  void unwatch_keys() {
    if (!_watched) return;
    std::lock_guard lock(key_watch_mutex);
    key_watches.erase(_watched);
    _watched = nullptr;
  }

  // The status, with whether SRTP is in place read afresh: DTLS keys arrive
  // after the media state is reported.
  CallStatus status() {
    CallStatus state = snapshot();
    if (state.state != CallStatus::State::ended && getId() != PJSUA_INVALID_ID) state.encrypted = media_encrypted(getId());
    return state;
  }

  CallStatus snapshot() const {
    std::lock_guard lock(_mutex);
    return _state;
  }

 private:
  void apply_hold(bool held) {
    if (held) {
      setHold(pj::CallOpParam(true));
    } else {
      pj::CallOpParam param = audio_only();
      param.opt.flag = PJSUA_CALL_UNHOLD;
      reinvite(param);
    }
  }

  // Chains on_keys in front of pjsua's handler on this call's SRTP transport,
  // keeping pjsua's handler and its data.
  void watch_keys() {
    pjmedia_transport* transport;
    {
      std::lock_guard lock(_mutex);
      transport = _transport;
    }
    if (!transport) return;
    std::lock_guard lock(key_watch_mutex);
    if (key_watches.count(transport)) return;
    pjmedia_srtp_setting setting;
    if (pjmedia_transport_srtp_get_setting(transport, &setting) != PJ_SUCCESS) return;
    key_watches[transport] = KeyWatch{setting.cb, &_engine, _state.id};
    setting.cb.on_srtp_nego_complete = &on_keys;
    if (pjmedia_transport_srtp_modify_setting(transport, &setting) != PJ_SUCCESS) {
      key_watches.erase(transport);
      return;
    }
    _watched = transport;
  }

  static void on_keys(pjmedia_transport* transport, pj_status_t status) {
    KeyWatch watch;
    {
      std::lock_guard lock(key_watch_mutex);
      auto found = key_watches.find(transport);
      if (found == key_watches.end()) return;
      watch = found->second;
    }
    if (watch.pjsua_callback.on_srtp_nego_complete) watch.pjsua_callback.on_srtp_nego_complete(transport, status);
    if (status != PJ_SUCCESS) return;  // pjsua reports the failure as a media error
    auto* ready = new KeysReady{watch.engine, watch.id};
    pjsua_schedule_timer2(&on_keys_timer, ready, 0);
  }

  static void on_keys_timer(void* data) {
    std::unique_ptr<KeysReady> ready(static_cast<KeysReady*>(data));
    ready->engine->keys_ready(ready->id);
  }

  // apply_wanted_hold() on PJSIP's timer thread, for this call by its id:
  // the call may be gone by then.
  void schedule_hold() {
    auto* ready = new KeysReady{&_engine, snapshot().id};
    if (pjsua_schedule_timer2(&on_keys_timer, ready, 0) != PJ_SUCCESS) delete ready;
  }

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
  const std::string _target;
  const bool _may_retry_plain;
  mutable std::mutex _mutex;
  CallStatus _state;
  std::optional<bool> _wanted_hold;
  std::set<void*> _offers_out;  // our INVITE and UPDATE transactions not yet answered
  pjmedia_transport* _transport = nullptr;  // the audio stream's, from onStreamCreated
  pjmedia_transport* _watched = nullptr;
};

Engine::Engine(Listener& listener, EngineOptions options) : _listener(listener), _endpoint(std::make_unique<SipEndpoint>()) {
  try {
    _endpoint->libCreate();
    pj::EpConfig config;
    config.logConfig.level = static_cast<unsigned>(options.log_level);
    config.logConfig.consoleLevel = static_cast<unsigned>(options.log_level);
    // Room enough that PJSIP, rotating through its call slots, does not hand
    // a just-ended call's slot to a new one while anything still holds the old.
    config.uaConfig.maxCalls = 16;
    _endpoint->libInit(config);
    if (options.log_sink) {
      // After libInit, which installs pjsua's own writer. One endpoint per
      // process, so one sink.
      log_sink() = std::move(options.log_sink);
      pj_log_set_log_func(&forward_log);
    }
    _endpoint->libStart();
    websocket::register_transports(pjsua_get_pjsip_endpt());
    if (pjsip_endpt_register_module(pjsua_get_pjsip_endpt(), &trace_module) != PJ_SUCCESS) {
      throw std::runtime_error("PJSIP refused the message trace");
    }
    if (options.null_audio) _endpoint->audDevManager().setNullDev();
    set_codec_order(*_endpoint);
  } catch (const pj::Error& error) {
    throw std::runtime_error("PJSIP did not start: " + error.info());
  }
}

void Engine::set_log_level(int level) { pj_log_set_level(level); }

void Engine::set_message_trace(bool on) { traced_listener.store(on ? &_listener : nullptr); }

Engine::~Engine() {
  traced_listener.store(nullptr);
  stop();
  if (trace_module.id != -1) pjsip_endpt_unregister_module(pjsua_get_pjsip_endpt(), &trace_module);
  _endpoint->libDestroy();
  // The sink may hold what its owner frees next.
  log_sink() = nullptr;
}

void Engine::start(const AccountSettings& settings, const std::string& password, const std::string& ca_pem) {
  pj::AccountConfig config = account_config(settings, password);
  stop();
  try {
    if (settings.transport == Transport::ws || settings.transport == Transport::wss) {
      // The WebSocket factories are always there; the account says where
      // they connect and what they trust, and PJSIP opens the connection
      // when the first request goes.
      websocket::set_target(*websocket::parse_uri(settings.websocket_uri), ca_pem);
      // pjsua adds no account until it has a transport of its own: one on
      // loopback, which the account is not bound to and nothing outside
      // this host can reach.
      pj::TransportConfig anchor;
      anchor.port = 0;
      anchor.boundAddress = "127.0.0.1";
      _transport_id = _endpoint->transportCreate(PJSIP_TRANSPORT_TCP, anchor);
    } else {
      pj::TransportConfig transport;
      transport.port = 0;
      if (settings.transport == Transport::tls) {
        transport.tlsConfig.CaBuf = ca_pem;
        transport.tlsConfig.verifyServer = true;
      }
      _transport_id = _endpoint->transportCreate(transport_type(settings.transport), transport);
      config.sipConfig.transportId = _transport_id;
    }
    // This account's STUN servers set the media's public address, resolved
    // now so the first call already has it. PJSIP refuses an empty list; an
    // account with none turns STUN off for its media instead.
    if (std::vector<std::string> stun = stun_servers(settings); !stun.empty()) _endpoint->natUpdateStunServers(stun, true);

    _domain = settings.domain;
    unsigned generation;
    {
      std::lock_guard lock(_mutex);
      generation = ++_generation;
    }
    report({Registration::State::registering, 0, {}}, generation);
    _account = std::make_unique<Account>(*this, generation);
    _account->create(config);

    if (settings.media_encryption == MediaEncryption::preferred) {
      pj::AccountConfig plain = plain_media_config(settings, password);
      plain.sipConfig.transportId = _transport_id;
      _plain_account = std::make_unique<Account>(*this, generation);
      _plain_account->create(plain);
    }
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
  // Calls go before the accounts they belong to; their destructors end any
  // still up. The generation moves on first, so nothing the old account
  // reports while it is torn down reaches the app.
  std::map<int, std::shared_ptr<SipCall>> calls;
  {
    std::lock_guard lock(_mutex);
    ++_generation;
    calls.swap(_calls);
    _pending_retries.clear();
  }
  calls.clear();
  _plain_account.reset();
  _account.reset();
  _endpoint->shut_connections();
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

void Engine::report(Registration registration, unsigned generation) {
  {
    std::lock_guard lock(_mutex);
    if (generation != _generation) return;
    _registration = registration;
  }
  _listener.on_registration(registration);
}

void Engine::report(const CallStatus& call) { _listener.on_call(call); }

std::shared_ptr<Engine::SipCall> Engine::find(int id) const {
  std::lock_guard lock(_mutex);
  auto found = _calls.find(id);
  return found == _calls.end() ? nullptr : found->second;
}

void Engine::adopt(int id, std::shared_ptr<SipCall> call) {
  std::lock_guard lock(_mutex);
  // A call that ended before it could be adopted is not kept: forget() for
  // it has already run, under this same lock.
  if (call->snapshot().state != CallStatus::State::ended) _calls[id] = std::move(call);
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

namespace {
struct RetryTimer {
  Engine* engine;
  int id;
};
}  // namespace

bool Engine::schedule_retry_in_plain(int id, const std::string& target) {
  if (!_plain_account) return false;
  {
    std::lock_guard lock(_mutex);
    _pending_retries[id] = target;
  }
  auto* timer = new RetryTimer{this, id};
  if (pjsua_schedule_timer2(&Engine::on_retry_timer, timer, 0) != PJ_SUCCESS) {
    delete timer;
    std::lock_guard lock(_mutex);
    _pending_retries.erase(id);
    return false;
  }
  return true;
}

void Engine::on_retry_timer(void* data) {
  std::unique_ptr<RetryTimer> timer(static_cast<RetryTimer*>(data));
  timer->engine->retry_in_plain(timer->id);
}

void Engine::retry_in_plain(int id) {
  std::string target;
  {
    std::lock_guard lock(_mutex);
    auto found = _pending_retries.find(id);
    if (found == _pending_retries.end()) return;  // hung up meanwhile
    target = found->second;
    _pending_retries.erase(found);
  }
  if (!_plain_account) return;
  auto retry = std::make_shared<SipCall>(*this, *_plain_account, id, CallStatus::Direction::outbound, PJSUA_INVALID_ID, target);
  adopt(id, retry);
  try {
    pj::CallOpParam param = audio_only();
    retry->makeCall(target, param);
  } catch (const pj::Error&) {
    forget(id);
    CallStatus ended;
    ended.id = id;
    ended.state = CallStatus::State::ended;
    ended.status_code = PJSIP_SC_NOT_ACCEPTABLE_HERE;
    ended.reason = "Not Acceptable Here";
    report(ended);
  }
}

void Engine::Account::onIncomingCall(pj::OnIncomingCallParam& prm) {
  int id;
  {
    std::lock_guard lock(_engine._mutex);
    id = _engine._next_id++;
  }
  auto call = std::make_shared<SipCall>(_engine, *this, id, CallStatus::Direction::inbound, prm.callId);
  _engine.adopt(id, call);
  // Ring at once: answer 180 so the caller hears ringing while the app
  // decides.
  pj::CallOpParam ringing;
  ringing.statusCode = PJSIP_SC_RINGING;
  call->answer(ringing);
}

int Engine::place_call(const std::string& target) {
  if (!_account) throw std::logic_error("no account is running");
  std::string uri = target.rfind("sip:", 0) == 0 || target.rfind("sips:", 0) == 0 ? target : "sip:" + target + "@" + _domain;
  int id;
  {
    std::lock_guard lock(_mutex);
    id = _next_id++;
  }
  auto call = std::make_shared<SipCall>(*this, *_account, id, CallStatus::Direction::outbound, PJSUA_INVALID_ID, uri, _plain_account != nullptr);
  // Adopted before the INVITE goes, under the engine's own id, so a callback
  // finds it from the first.
  adopt(id, call);
  try {
    pj::CallOpParam param = audio_only();
    call->makeCall(uri, param);
  } catch (const pj::Error& error) {
    forget(id);
    throw std::runtime_error("PJSIP could not place the call: " + error.info());
  }
  return id;
}

void Engine::answer(int id) {
  auto call = find(id);
  if (!call) return;
  pj::CallOpParam param = audio_only();
  param.statusCode = PJSIP_SC_OK;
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
  bool cancelled_retry;
  {
    std::lock_guard lock(_mutex);
    cancelled_retry = _pending_retries.erase(id) > 0;
  }
  if (cancelled_retry) {
    CallStatus ended;
    ended.id = id;
    ended.direction = CallStatus::Direction::outbound;
    ended.state = CallStatus::State::ended;
    ended.ended_locally = true;
    report(ended);
    return;
  }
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
  if (auto call = find(id)) call->request_hold(held);
}

void Engine::send_dtmf(int id, const std::string& digits, DtmfMethod method) {
  auto call = find(id);
  if (!call) return;
  pj::CallSendDtmfParam param;
  param.digits = digits;
  param.method = method == DtmfMethod::info ? PJSUA_DTMF_METHOD_SIP_INFO : PJSUA_DTMF_METHOD_RFC2833;
  try {
    call->sendDtmf(param);
  } catch (const pj::Error& error) {
    // PJSIP refuses RFC 4733 when the answer has no telephone-event.
    if (method != DtmfMethod::automatic) throw std::runtime_error("PJSIP could not send DTMF: " + error.info());
    param.method = PJSUA_DTMF_METHOD_SIP_INFO;
    try {
      call->sendDtmf(param);
    } catch (const pj::Error& info_error) {
      throw std::runtime_error("PJSIP could not send DTMF: " + info_error.info());
    }
  }
}

void Engine::keys_ready(int id) {
  if (auto call = find(id)) call->apply_wanted_hold();
}

void Engine::set_muted(int id, bool muted) {
  if (auto call = find(id)) call->set_muted(muted);
}

std::optional<CallStatus> Engine::call(int id) const {
  auto call = find(id);
  if (!call) return {};
  return call->status();
}

MediaStats Engine::media_stats(int id) const {
  auto call = find(id);
  MediaStats stats;
  if (!call || call->snapshot().state == CallStatus::State::ended) return stats;
  try {
    pj::StreamStat stat = call->getStreamStat(0);
    stats.packets_sent = stat.rtcp.txStat.pkt;
    stats.packets_received = stat.rtcp.rxStat.pkt;
    stats.packets_lost = stat.rtcp.rxStat.loss;
    stats.jitter_ms = stat.rtcp.rxStat.jitterUsec.last / 1000.0;
    pj::StreamInfo info = call->getStreamInfo(0);
    stats.codec = info.codecName + "/" + std::to_string(info.codecClockRate);
    pjmedia_transport_info transport;
    pjmedia_transport_info_init(&transport);
    if (pjsua_call_get_med_transport_info(call->getId(), 0, &transport) == PJ_SUCCESS) {
      char address[PJ_INET6_ADDRSTRLEN + 10];
      stats.published_address = pj_sockaddr_print(&transport.sock_info.rtp_addr_name, address, sizeof(address), 3);
    }
  } catch (const pj::Error&) {
    // No stream yet, or no longer.
  }
  return stats;
}

}  // namespace athenaphone::engine
