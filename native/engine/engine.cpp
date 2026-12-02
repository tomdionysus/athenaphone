//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

#include "engine/engine.h"

#include <pjmedia/transport_srtp.h>

#ifdef __ANDROID__
#include <android/native_window.h>
#endif

#include "engine/null_video.h"
#include "engine/websocket.h"

#include <algorithm>
#include <atomic>
#include <set>
#include <stdexcept>
#include <tuple>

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

// Whether `offer` leaves out a=rtcp-mux on a stream the call runs over ICE
// with RTCP multiplexed, that is on one component.
bool drops_rtcp_mux(int pjsua_id, const pjmedia_sdp_session* offer) {
  if (!offer) return false;
  for (unsigned i = 0; i < offer->media_count; ++i) {
    const pjmedia_sdp_media* media = offer->media[i];
    if (media->desc.port == 0 || pjmedia_sdp_media_find_attr2(media, "rtcp-mux", nullptr)) continue;
    pjmedia_transport_info info;
    pjmedia_transport_info_init(&info);
    if (pjsua_call_get_med_transport_info(pjsua_id, i, &info) != PJ_SUCCESS) continue;
    auto* ice = static_cast<pjmedia_ice_transport_info*>(pjmedia_transport_info_get_spc_info(&info, PJMEDIA_TRANSPORT_TYPE_ICE));
    if (ice && ice->comp_cnt == 1) return true;
  }
  return false;
}

// Video windows are the platform's: on Android an ANativeWindow, whose
// reference PJSIP's renderer keeps when handed one and releases itself.
void* retain_window(void* window) {
#ifdef __ANDROID__
  if (window) ANativeWindow_acquire(static_cast<ANativeWindow*>(window));
#endif
  return window;
}

void release_window([[maybe_unused]] void* window) {
#ifdef __ANDROID__
  if (window) ANativeWindow_release(static_cast<ANativeWindow*>(window));
#endif
}

pjmedia_vid_dev_hwnd window_handle(void* window) {
  pjmedia_vid_dev_hwnd handle{};
#ifdef __ANDROID__
  handle.type = PJMEDIA_VID_DEV_HWND_TYPE_ANDROID;
#else
  handle.type = PJMEDIA_VID_DEV_HWND_TYPE_NONE;
#endif
  handle.info.window = window;
  return handle;
}

// Shows `window` in PJSIP's video window `wid`, unless it already does, the
// renderer handed a reference of its own. Null takes the window away.
void hand_window(pjsua_vid_win_id wid, void* window) {
  pjsua_vid_win_info info;
  if (pjsua_vid_win_get_info(wid, &info) != PJ_SUCCESS) return;
  if (info.hwnd.info.window == window) return;
  pjmedia_vid_dev_hwnd handle = window_handle(retain_window(window));
  if (pjsua_vid_win_set_win(wid, &handle) != PJ_SUCCESS) release_window(window);
}

// Our camera, `device`, shown in `window` through `renderer`, or its preview
// stopped. The call creates the camera's preview window, hidden, when it
// starts sending.
void show_preview(pjmedia_vid_dev_index device, pjmedia_vid_dev_index renderer, void* window) {
  if (device == PJMEDIA_VID_INVALID_DEV) return;
  pjsua_vid_win_id wid = pjsua_vid_preview_get_win(device);
  if (!window) {
    if (wid == PJSUA_INVALID_ID) return;
    hand_window(wid, nullptr);
    pjsua_vid_preview_stop(device);
    return;
  }
  pjsua_vid_preview_param param;
  pjsua_vid_preview_param_default(&param);
  param.show = PJ_TRUE;
  param.rend_id = renderer;
  if (wid != PJSUA_INVALID_ID) {
    hand_window(wid, window);
    pjsua_vid_preview_start(device, &param);
    return;
  }
  param.wnd = window_handle(retain_window(window));
  if (pjsua_vid_preview_start(device, &param) != PJ_SUCCESS) release_window(window);
}

// Whether an SDP offer, in the whole message carrying it, has a video stream
// it means: one with a port other than 0 (RFC 3264 5.1).
bool offers_video(const std::string& message) {
  for (std::size_t at = message.find("m=video "); at != std::string::npos; at = message.find("m=video ", at + 1)) {
    if (at != 0 && message[at - 1] != '\n') continue;
    if (message.compare(at + 8, 2, "0 ") != 0) return true;
  }
  return false;
}

// A call's media: one audio stream, and one video stream when the call has
// video. Every offer and answer names it, since PJSIP's default settings
// offer video to every call and a text stream besides.
pj::CallOpParam media_param(bool video) {
  pj::CallOpParam param(true);
  param.opt.audioCount = 1;
  param.opt.videoCount = video ? 1 : 0;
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
        state.video = state.video_sending = false;
        break;
      default:
        break;
    }

    if (info.state == PJSIP_INV_STATE_DISCONNECTED) {
      unwatch_keys();
      // A refused encrypted offer, under the preferred policy: the same call
      // goes again in plain RTP and the app never sees this attempt end.
      if (_may_retry_plain && info.lastStatusCode == PJSIP_SC_NOT_ACCEPTABLE_HERE && !snapshot().ended_locally &&
          _engine.schedule_retry_in_plain(state.id, _target, video())) {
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

  // A new offer may turn RTP/RTCP multiplexing off on a stream that agreed to
  // it (RFC 5761 section 5.1.1). PJSIP has by then cut that stream's ICE
  // transport down to one component, and answering asserts in
  // pj_ice_strans_get_def_cand. The offer is refused with 488 instead, which
  // leaves the call's session as it was (RFC 3261 section 14.2).
  void onCallRxOffer(pj::OnCallRxOfferParam& prm) override {
    if (drops_rtcp_mux(getId(), static_cast<const pjmedia_sdp_session*>(prm.offer.pjSdpSession))) {
      PJ_LOG(3, ("engine", "Call %d: refusing a new offer that turns RTCP multiplexing off", getId()));
      prm.statusCode = PJSIP_SC_NOT_ACCEPTABLE_HERE;
    }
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
    state.video = state.video_sending = false;
    bool sending;
    {
      std::lock_guard lock(_mutex);
      sending = _video_sending;
    }
    for (const pj::CallMediaInfo& media : info.media) {
      if (media.type == PJMEDIA_TYPE_VIDEO) {
        // Held video is still the call's video; it is the audio that says
        // whether the call is held.
        if (media.status == PJSUA_CALL_MEDIA_NONE || media.status == PJSUA_CALL_MEDIA_ERROR) continue;
        state.video = true;
        state.video_sending = sending && media.status == PJSUA_CALL_MEDIA_ACTIVE && (media.dir & PJMEDIA_DIR_ENCODING);
        continue;
      }
      if (media.type != PJMEDIA_TYPE_AUDIO) continue;
      state.local_hold = media.status == PJSUA_CALL_MEDIA_LOCAL_HOLD;
      state.remote_hold = media.status == PJSUA_CALL_MEDIA_REMOTE_HOLD;
      if (media.status == PJSUA_CALL_MEDIA_ACTIVE) connect_audio(static_cast<int>(media.index), state.muted);
    }
    if (state.video) {
      std::lock_guard lock(_mutex);
      _video = true;
    }
    state.encrypted = media_encrypted(info.id);
    update(state);
    if (state.video) _engine.show_video(info.id);
  }

  // Whether the call carries video, as offers and answers should say.
  bool video() const {
    std::lock_guard lock(_mutex);
    return _video;
  }

  void set_video(bool video) {
    std::lock_guard lock(_mutex);
    _video = video;
  }

  void set_video_offered(bool offered) {
    std::lock_guard lock(_mutex);
    _state.video_offered = offered;
  }

  // Our camera on the call's video, or not; the far end is not told.
  void set_video_sending(bool sending) {
    {
      std::lock_guard lock(_mutex);
      _video_sending = sending;
    }
    pj::CallVidSetStreamParam param;
    vidSetStream(sending ? PJSUA_CALL_VID_STRM_START_TRANSMIT : PJSUA_CALL_VID_STRM_STOP_TRANSMIT, param);
    CallStatus state = snapshot();
    state.video_sending = sending && state.video;
    update(state);
  }

  void switch_camera(int device) {
    pj::CallVidSetStreamParam param;
    param.capDev = device;
    vidSetStream(PJSUA_CALL_VID_STRM_CHANGE_CAP_DEV, param);
  }

  // Video offered on a call without it, when nothing is in the way, as a hold
  // is.
  void request_video() {
    {
      std::lock_guard lock(_mutex);
      if (_video) return;
      _wanted_video = true;
    }
    schedule_hold();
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

  // On PJSIP's timer: the hold asked for, then the video, if any, unless
  // something is in the way; whatever is in the way schedules this again
  // when it is done. One offer at a time: the next waits for its answer.
  void apply_wanted() {
    if (getId() == PJSUA_INVALID_ID) return;
    if (keys_pending(getId())) {
      watch_keys();
      if (keys_pending(getId())) return;  // the keys will say when
    }
    std::optional<bool> held;
    bool add_video = false;
    {
      std::lock_guard lock(_mutex);
      if (!_offers_out.empty()) return;  // its answer will say when
      held.swap(_wanted_hold);
      if (!held && _wanted_video) {
        add_video = true;
        _wanted_video = false;
        _video = true;
      }
    }
    try {
      if (held) {
        apply_hold(*held);
      } else if (add_video) {
        pj::CallVidSetStreamParam param;
        vidSetStream(PJSUA_CALL_VID_STRM_ADD, param);
      }
    } catch (const pj::Error& error) {
      PJ_LOG(2, ("engine", "call %d: offer not sent: %s", _state.id, error.info().c_str()));
      if (add_video) set_video(false);
    }
    bool more;
    {
      std::lock_guard lock(_mutex);
      more = _wanted_hold.has_value() || _wanted_video;
    }
    // Nothing went out (a hold already in place, say), so no answer will
    // bring the rest.
    if (more && !offer_out()) schedule_hold();
  }

  bool offer_out() const {
    std::lock_guard lock(_mutex);
    return !_offers_out.empty();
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
        freed = _offers_out.empty() && (_wanted_hold.has_value() || _wanted_video);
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
      pj::CallOpParam param = media_param(video());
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

  // apply_wanted() on PJSIP's timer thread, for this call by its id:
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
  bool _wanted_video = false;  // video to be offered, once nothing is in the way
  bool _video = false;          // the call has video, or is being given it
  bool _video_sending = true;   // our camera goes out whenever there is video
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
    choose_video_devices(options.null_video);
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
  release_window(_remote_window);
  release_window(_preview_window);
  // The sink may hold what its owner frees next.
  log_sink() = nullptr;
}

void Engine::start(const AccountSettings& settings, const std::string& password, const std::string& ca_pem) {
  pj::AccountConfig config = account_config(settings, password);
  // A call with video shows what arrives and sends the camera from the start.
  auto video_devices = [this](pj::AccountConfig& account) {
    account.videoConfig.autoShowIncoming = true;
    account.videoConfig.autoTransmitOutgoing = true;
    account.videoConfig.defaultCaptureDevice = _capture_device;
    account.videoConfig.defaultRenderDevice = _render_device;
  };
  video_devices(config);
  stop();
  // The account's keep-alive interval on every transport (RFC 5626 4.4.1):
  // UDP's through the account (account_config), the streams' through PJSIP's
  // one global setting, which TCP, TLS and the WebSocket transport read for
  // each connection. 0 keeps PJSIP's defaults.
  unsigned interval = settings.keep_alive_interval;
  pjsip_cfg()->tcp.keep_alive_interval = interval ? interval : PJSIP_TCP_KEEP_ALIVE_INTERVAL;
  pjsip_cfg()->tls.keep_alive_interval = interval ? interval : PJSIP_TLS_KEEP_ALIVE_INTERVAL;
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
      if (settings.transport == Transport::udp) {
        // PJSIP moves a request over 1300 bytes from UDP to TCP (RFC 3261
        // 18.1.1), but only with a TCP transport to move it to and an
        // account not pinned to its UDP one. Its route and URIs name no
        // transport, so everything else still goes by UDP.
        _overflow_transport_id = _endpoint->transportCreate(PJSIP_TRANSPORT_TCP, transport);
      } else {
        config.sipConfig.transportId = _transport_id;
      }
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
      if (settings.transport != Transport::udp) plain.sipConfig.transportId = _transport_id;
      video_devices(plain);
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
  for (int* id : {&_transport_id, &_overflow_transport_id}) {
    if (*id < 0) continue;
    try {
      _endpoint->transportClose(*id);
    } catch (const pj::Error&) {
      // Already gone with its connection; nothing left to close.
    }
    *id = -1;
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

bool Engine::schedule_retry_in_plain(int id, const std::string& target, bool video) {
  if (!_plain_account) return false;
  {
    std::lock_guard lock(_mutex);
    _pending_retries[id] = {target, video};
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
  bool video;
  {
    std::lock_guard lock(_mutex);
    auto found = _pending_retries.find(id);
    if (found == _pending_retries.end()) return;  // hung up meanwhile
    std::tie(target, video) = found->second;
    _pending_retries.erase(found);
  }
  if (!_plain_account) return;
  auto retry = std::make_shared<SipCall>(*this, *_plain_account, id, CallStatus::Direction::outbound, PJSUA_INVALID_ID, target);
  retry->set_video(video);
  adopt(id, retry);
  try {
    pj::CallOpParam param = media_param(video);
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
  // pjsua has not counted the offer's streams yet: read them from the INVITE.
  call->set_video_offered(offers_video(prm.rdata.wholeMsg));
  _engine.adopt(id, call);
  // Ring at once: answer 180 so the caller hears ringing while the app
  // decides.
  pj::CallOpParam ringing;
  ringing.statusCode = PJSIP_SC_RINGING;
  call->answer(ringing);
}

int Engine::place_call(const std::string& target, bool video) {
  if (!_account) throw std::logic_error("no account is running");
  std::string uri = target.rfind("sip:", 0) == 0 || target.rfind("sips:", 0) == 0 ? target : "sip:" + target + "@" + _domain;
  int id;
  {
    std::lock_guard lock(_mutex);
    id = _next_id++;
  }
  auto call = std::make_shared<SipCall>(*this, *_account, id, CallStatus::Direction::outbound, PJSUA_INVALID_ID, uri, _plain_account != nullptr);
  call->set_video(video);
  // Adopted before the INVITE goes, under the engine's own id, so a callback
  // finds it from the first.
  adopt(id, call);
  try {
    pj::CallOpParam param = media_param(video);
    call->makeCall(uri, param);
  } catch (const pj::Error& error) {
    forget(id);
    throw std::runtime_error("PJSIP could not place the call: " + error.info());
  }
  return id;
}

void Engine::answer(int id, bool video) {
  auto call = find(id);
  if (!call) return;
  video = video && call->snapshot().video_offered;
  call->set_video(video);
  pj::CallOpParam param = media_param(video);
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
  if (auto call = find(id)) call->apply_wanted();
}

void Engine::add_video(int id) {
  if (auto call = find(id)) call->request_video();
}

void Engine::set_video_sending(int id, bool sending) {
  auto call = find(id);
  if (!call || !call->snapshot().video) return;
  try {
    call->set_video_sending(sending);
  } catch (const pj::Error& error) {
    throw std::runtime_error("PJSIP could not change the video: " + error.info());
  }
}

void Engine::switch_camera(int id) {
  auto call = find(id);
  if (!call || !call->snapshot().video) return;
  // The capture devices in PJSIP's order; the call's current one from its
  // video stream.
  std::vector<int> cameras;
  try {
    for (const pj::VideoDevInfo& device : _endpoint->vidDevManager().enumDev2()) {
      if (device.dir & PJMEDIA_DIR_CAPTURE) cameras.push_back(device.id);
    }
    if (cameras.size() < 2) return;
    int current = PJMEDIA_VID_DEFAULT_CAPTURE_DEV;
    for (const pj::CallMediaInfo& media : call->getInfo().media) {
      if (media.type == PJMEDIA_TYPE_VIDEO && media.status == PJSUA_CALL_MEDIA_ACTIVE) current = media.videoCapDev;
    }
    auto at = std::find(cameras.begin(), cameras.end(), current);
    int next = at == cameras.end() || at + 1 == cameras.end() ? cameras.front() : *(at + 1);
    call->switch_camera(next);
    std::lock_guard lock(_mutex);
    _camera = next;
  } catch (const pj::Error& error) {
    throw std::runtime_error("PJSIP could not switch the camera: " + error.info());
  }
}

void Engine::set_remote_window(void* window) {
  void* old;
  {
    std::lock_guard lock(_mutex);
    old = _remote_window;
    _remote_window = retain_window(window);
  }
  show_video_everywhere();
  release_window(old);
}

void Engine::set_preview_window(void* window) {
  void* old;
  {
    std::lock_guard lock(_mutex);
    old = _preview_window;
    _preview_window = retain_window(window);
  }
  show_video_everywhere();
  release_window(old);
}

void Engine::show_video_everywhere() {
  std::vector<std::shared_ptr<SipCall>> calls;
  {
    std::lock_guard lock(_mutex);
    for (const auto& [id, call] : _calls) calls.push_back(call);
  }
  for (const auto& call : calls) {
    if (call->snapshot().video && call->getId() != PJSUA_INVALID_ID) show_video(call->getId());
  }
}

void Engine::show_video(int pjsua_id) {
  void* remote;
  void* preview;
  {
    std::lock_guard lock(_mutex);
    remote = _remote_window;
    preview = _preview_window;
  }
  pjsua_call_info info;
  if (pjsua_call_get_info(pjsua_id, &info) != PJ_SUCCESS) return;
  for (unsigned i = 0; i < info.media_cnt; ++i) {
    const pjsua_call_media_info& media = info.media[i];
    if (media.type != PJMEDIA_TYPE_VIDEO || media.status != PJSUA_CALL_MEDIA_ACTIVE) continue;
    if (media.stream.vid.win_in != PJSUA_INVALID_ID) hand_window(media.stream.vid.win_in, remote);
    // A stream not sending names no camera; the preview stays on the one the
    // call last sent from.
    pjmedia_vid_dev_index camera = media.stream.vid.cap_dev;
    pjmedia_vid_dev_index renderer;
    {
      std::lock_guard lock(_mutex);
      renderer = _render_device;
      if (camera != PJMEDIA_VID_INVALID_DEV) {
        _camera = camera;
      } else {
        camera = _camera != PJMEDIA_VID_INVALID_DEV ? _camera : _capture_device;
      }
    }
    show_preview(camera, renderer, preview);
  }
}

void Engine::choose_video_devices(bool null_video) {
  if (!null_video) return;
  if (!null_video::register_renderer()) throw std::runtime_error("PJSIP refused the null video renderer");
  for (const pj::VideoDevInfo& device : _endpoint->vidDevManager().enumDev2()) {
    if (device.driver == "Colorbar" && device.name == "Colorbar generator") _capture_device = device.id;
    if (device.driver == null_video::driver) _render_device = device.id;
  }
}

void Engine::set_muted(int id, bool muted) {
  if (auto call = find(id)) call->set_muted(muted);
}

std::optional<CallStatus> Engine::call(int id) const {
  auto call = find(id);
  if (!call) return {};
  return call->status();
}

MediaStats Engine::media_stats(int id, Media media) const {
  auto call = find(id);
  MediaStats stats;
  if (!call || call->snapshot().state == CallStatus::State::ended) return stats;
  try {
    // The call's first stream of that kind.
    const pjmedia_type type = media == Media::video ? PJMEDIA_TYPE_VIDEO : PJMEDIA_TYPE_AUDIO;
    int index = -1;
    for (const pj::CallMediaInfo& info : call->getInfo().media) {
      if (info.type == type && info.status != PJSUA_CALL_MEDIA_NONE) {
        index = static_cast<int>(info.index);
        break;
      }
    }
    if (index < 0) return stats;
    pj::StreamStat stat = call->getStreamStat(static_cast<unsigned>(index));
    stats.packets_sent = stat.rtcp.txStat.pkt;
    stats.packets_received = stat.rtcp.rxStat.pkt;
    stats.packets_lost = stat.rtcp.rxStat.loss;
    stats.jitter_ms = stat.rtcp.rxStat.jitterUsec.last / 1000.0;
    pj::StreamInfo info = call->getStreamInfo(static_cast<unsigned>(index));
    stats.codec = info.codecName + "/" + std::to_string(info.codecClockRate);
    pjmedia_transport_info transport;
    pjmedia_transport_info_init(&transport);
    if (pjsua_call_get_med_transport_info(call->getId(), static_cast<unsigned>(index), &transport) == PJ_SUCCESS) {
      char address[PJ_INET6_ADDRSTRLEN + 10];
      stats.published_address = pj_sockaddr_print(&transport.sock_info.rtp_addr_name, address, sizeof(address), 3);
    }
  } catch (const pj::Error&) {
    // No stream yet, or no longer.
  }
  return stats;
}

}  // namespace athenaphone::engine
