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
// It registers and places, answers, holds and ends calls, with audio and
// video; transfer follows (TODO/pjsip-engine.md).

#pragma once

#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>

#include "engine/account.h"

namespace athenaphone::engine {

struct Registration {
  enum class State { unregistered, registering, registered, failed };
  State state = State::unregistered;
  int status_code = 0;  // the last REGISTER's final response; 0 before any
  std::string reason;
  // A failure's Retry-After, in seconds (RFC 3261 20.33); -1 when it had
  // none. The app decides whether and when to register again.
  int retry_after = -1;
};

struct CallStatus {
  enum class Direction { outbound, inbound };
  // calling: INVITE sent; early: a provisional answer (ringing); ringing: an
  // inbound INVITE waiting for us; answering: our 200 sent, no ACK yet;
  // active: confirmed; ended: gone, with the final code.
  enum class State { calling, early, ringing, answering, active, ended };
  int id = -1;
  Direction direction = Direction::outbound;
  State state = State::calling;
  std::string remote;
  int status_code = 0;  // the last response seen or sent
  std::string reason;
  bool local_hold = false;
  bool remote_hold = false;
  bool muted = false;
  bool ended_locally = false;  // we hung up, cancelled or declined
  bool encrypted = false;      // SRTP keys are in place for the media
  bool video_offered = false;  // inbound: the far end offered video
  bool video = false;          // a video stream is up
  bool video_sending = false;  // our camera is going out on it
};

enum class Media { audio, video };

struct MediaStats {
  unsigned long packets_sent = 0;
  unsigned long packets_received = 0;
  unsigned long packets_lost = 0;  // of those sent to us (RFC 3550 6.4.1)
  double jitter_ms = 0;            // the last interarrival jitter we measured
  std::string codec;              // "opus/48000", "VP8/90000"
  std::string published_address;  // what our SDP tells the far end: host:port
};

// One SIP message as it went on or came off the wire, for the app's trace.
struct SipMessage {
  bool sent = false;
  std::string transport;  // "UDP", "TCP", "TLS", "WS", "WSS"
  std::string text;       // the whole message, unredacted
};

class Listener {
 public:
  virtual ~Listener() = default;
  virtual void on_registration(const Registration& registration) = 0;
  // Every change to a call, its end included.
  virtual void on_call(const CallStatus&) {}
  // A DTMF digit received on a call, by RFC 4733 or SIP INFO.
  virtual void on_dtmf(int /*call_id*/, char /*digit*/) {}
  // Every SIP message sent or received, while the message trace is on. It
  // carries digest credentials; the app redacts what it keeps.
  virtual void on_message(const SipMessage&) {}
};

// automatic: RFC 4733 when the call negotiated telephone-event, SIP INFO
// otherwise.
enum class DtmfMethod { automatic, rfc4733, info };

// Where PJSIP's log lines go, with their level (1 errors, 4 SIP messages, 6
// everything). Called on whichever thread logged, PJSIP's lock held.
using LogSink = std::function<void(int level, std::string_view line)>;

struct EngineOptions {
  int log_level = 1;        // PJSIP's console log level, 0 to 6
  bool null_audio = false;  // no sound device: tests and servers
  // Color bars for a camera and a renderer that shows nothing: tests and
  // machines without a display.
  bool null_video = false;
  LogSink log_sink;         // standard output when empty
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

  // Call `target`: a SIP URI, or a user part at the account's domain, with
  // video or audio only. Returns the call's id. Throws std::logic_error with
  // no account running.
  int place_call(const std::string& target, bool video = false);
  // Answer with video when offered and wanted; audio only otherwise, the
  // video refused.
  void answer(int id, bool video = false);
  // Decline an inbound call that has not been answered (486 or 603).
  void reject(int id, int status_code = 486);
  // Hang up, or cancel a call not yet answered.
  void hangup(int id);
  void hangup_all();
  void set_hold(int id, bool held);
  void set_muted(int id, bool muted);
  // Throws std::runtime_error when the digits cannot be sent that way.
  void send_dtmf(int id, const std::string& digits, DtmfMethod method = DtmfMethod::automatic);
  // Offer video on a call that has none: a re-INVITE, sent as hold's are.
  void add_video(int id);
  // Stop or start sending our camera on a call's video, without telling the
  // far end: it sees the picture stop.
  void set_video_sending(int id, bool sending);
  // The next camera, in the order the platform lists them.
  void switch_camera(int id);

  // Where video is shown: a platform window (an ANativeWindow* on Android;
  // anything, or nothing, with the null renderer), or null for none. The far
  // end's video of whichever call has video, and our camera's preview. Either
  // may be set before the video starts, and is shown once it does. The engine
  // keeps a reference of its own to the window until it is replaced: on
  // Android, set null before the window's surface goes.
  void set_remote_window(void* window);
  void set_preview_window(void* window);

  std::optional<CallStatus> call(int id) const;
  MediaStats media_stats(int id, Media media = Media::audio) const;

  // Change how much PJSIP logs, from now on: 4 carries every SIP message.
  void set_log_level(int level);

  // Hand every SIP message to the listener's on_message, or stop. Off when
  // the engine starts.
  void set_message_trace(bool on);

 private:
  class Account;
  class SipCall;
  class SipEndpoint;
  friend class Account;
  friend class SipCall;
  // Reports from an account that is no longer current (stopped, or being
  // torn down) are dropped: the app never hears about an account it left.
  void report(Registration registration, unsigned generation);
  void report(const CallStatus& call);
  std::shared_ptr<SipCall> find(int id) const;
  void adopt(int id, std::shared_ptr<SipCall> call);
  void forget(int id);
  // A preferred-encryption call refused with 488: place it again in plain
  // RTP under the same id, from PJSIP's timer, not from inside the refused
  // call's callback while its media is still being torn down. True when the
  // retry is scheduled.
  bool schedule_retry_in_plain(int id, const std::string& target, bool video);
  void retry_in_plain(int id);
  static void on_retry_timer(void* data);
  // A call's SRTP keys are in place: apply any change it was waiting with.
  void keys_ready(int id);
  // The video devices calls use; PJSIP's defaults unless the options chose.
  void choose_video_devices(bool null_video);
  // Shows the call's video in the windows set, from the call's media state
  // and whenever a window changes.
  void show_video(int pjsua_id);
  void show_video_everywhere();

  Listener& _listener;
  mutable std::mutex _mutex;
  Registration _registration;
  std::string _domain;
  std::unique_ptr<SipEndpoint> _endpoint;
  std::unique_ptr<Account> _account;
  // The same identity in plain RTP, unregistered, for preferred-encryption
  // retries; absent unless the account prefers encryption.
  std::unique_ptr<Account> _plain_account;
  int _transport_id = -1;
  // TCP beside a UDP account's own transport, for requests too large for
  // UDP (RFC 3261 18.1.1); -1 for any other account.
  int _overflow_transport_id = -1;
  int _capture_device = -1;  // PJMEDIA_VID_DEFAULT_CAPTURE_DEV
  int _render_device = -2;   // PJMEDIA_VID_DEFAULT_RENDER_DEV
  int _camera = -3;          // the camera calls last sent from; none yet (PJMEDIA_VID_INVALID_DEV)
  void* _remote_window = nullptr;   // a reference of the engine's own
  void* _preview_window = nullptr;  // likewise
  int _next_id = 1;          // the engine's own call ids, never reused
  unsigned _generation = 0;  // which account is current; moved on by start and stop
  // Plain-RTP retries scheduled and not yet placed: id to target, and
  // whether with video. A hang-up in between cancels one.
  std::map<int, std::pair<std::string, bool>> _pending_retries;
  // Live calls. Each is let go in its own DISCONNECTED callback; a method
  // working on one holds it meanwhile.
  std::map<int, std::shared_ptr<SipCall>> _calls;
};

}  // namespace athenaphone::engine
