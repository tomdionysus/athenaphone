//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The engine for Node, so the live test suites drive the shipping PJSIP
// engine rather than a stand-in. Plain N-API, no wrapper library:
//
//   const engine = new Engine({ onRegistration, onCall, onDtmf }, { logLevel, nullAudio });
//   engine.start(settings, password, caPem); engine.placeCall('100'); ...
//   engine.close();
//
// Every method runs on the JavaScript thread, which created the engine and so
// is PJSIP's registered thread. Events arrive on PJSIP's worker thread and
// are carried to JavaScript through thread-safe functions.

#define NAPI_VERSION 8
#include <node_api.h>

#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#include "engine/engine.h"

namespace athenaphone::engine::node {
namespace {

#define CHECK(call)                                         \
  do {                                                      \
    if ((call) != napi_ok) throw std::runtime_error(#call); \
  } while (0)

std::string string_of(napi_env env, napi_value value) {
  size_t length = 0;
  CHECK(napi_get_value_string_utf8(env, value, nullptr, 0, &length));
  std::string out(length, '\0');
  CHECK(napi_get_value_string_utf8(env, value, out.data(), length + 1, &length));
  return out;
}

napi_value property(napi_env env, napi_value object, const char* name) {
  napi_value value;
  CHECK(napi_get_named_property(env, object, name, &value));
  return value;
}

bool has(napi_env env, napi_value object, const char* name) {
  bool present = false;
  CHECK(napi_has_named_property(env, object, name, &present));
  if (!present) return false;
  napi_valuetype type;
  CHECK(napi_typeof(env, property(env, object, name), &type));
  return type != napi_undefined && type != napi_null;
}

std::string string_property(napi_env env, napi_value object, const char* name, std::string fallback = {}) {
  return has(env, object, name) ? string_of(env, property(env, object, name)) : fallback;
}

int64_t number_property(napi_env env, napi_value object, const char* name, int64_t fallback) {
  if (!has(env, object, name)) return fallback;
  int64_t value;
  CHECK(napi_get_value_int64(env, property(env, object, name), &value));
  return value;
}

napi_value make_string(napi_env env, const std::string& text) {
  napi_value value;
  CHECK(napi_create_string_utf8(env, text.data(), text.size(), &value));
  return value;
}

napi_value make_number(napi_env env, double number) {
  napi_value value;
  CHECK(napi_create_double(env, number, &value));
  return value;
}

napi_value make_bool(napi_env env, bool flag) {
  napi_value value;
  CHECK(napi_get_boolean(env, flag, &value));
  return value;
}

void set(napi_env env, napi_value object, const char* name, napi_value value) { CHECK(napi_set_named_property(env, object, name, value)); }

Transport transport_of(const std::string& name) {
  if (name == "tcp") return Transport::tcp;
  if (name == "tls") return Transport::tls;
  if (name == "ws") return Transport::ws;
  if (name == "wss") return Transport::wss;
  if (name == "udp") return Transport::udp;
  throw std::invalid_argument("unknown transport: " + name);
}

MediaEncryption encryption_of(const std::string& name) {
  if (name == "required") return MediaEncryption::required;
  if (name == "off") return MediaEncryption::off;
  return MediaEncryption::preferred;
}

const char* name_of(Registration::State state) {
  switch (state) {
    case Registration::State::registering:
      return "registering";
    case Registration::State::registered:
      return "registered";
    case Registration::State::failed:
      return "failed";
    default:
      return "unregistered";
  }
}

const char* name_of(CallStatus::State state) {
  switch (state) {
    case CallStatus::State::calling:
      return "calling";
    case CallStatus::State::early:
      return "early";
    case CallStatus::State::ringing:
      return "ringing";
    case CallStatus::State::answering:
      return "answering";
    case CallStatus::State::active:
      return "active";
    default:
      return "ended";
  }
}

napi_value object_of(napi_env env, const Registration& registration) {
  napi_value object;
  CHECK(napi_create_object(env, &object));
  set(env, object, "state", make_string(env, name_of(registration.state)));
  set(env, object, "statusCode", make_number(env, registration.status_code));
  set(env, object, "reason", make_string(env, registration.reason));
  set(env, object, "retryAfter", make_number(env, registration.retry_after));
  return object;
}

napi_value object_of(napi_env env, const CallStatus& call) {
  napi_value object;
  CHECK(napi_create_object(env, &object));
  set(env, object, "id", make_number(env, call.id));
  set(env, object, "direction", make_string(env, call.direction == CallStatus::Direction::inbound ? "inbound" : "outbound"));
  set(env, object, "state", make_string(env, name_of(call.state)));
  set(env, object, "remote", make_string(env, call.remote));
  set(env, object, "statusCode", make_number(env, call.status_code));
  set(env, object, "reason", make_string(env, call.reason));
  set(env, object, "localHold", make_bool(env, call.local_hold));
  set(env, object, "remoteHold", make_bool(env, call.remote_hold));
  set(env, object, "muted", make_bool(env, call.muted));
  set(env, object, "endedLocally", make_bool(env, call.ended_locally));
  set(env, object, "encrypted", make_bool(env, call.encrypted));
  set(env, object, "videoOffered", make_bool(env, call.video_offered));
  set(env, object, "video", make_bool(env, call.video));
  set(env, object, "videoSending", make_bool(env, call.video_sending));
  return object;
}

// One kind of event, carried from PJSIP's thread to a JavaScript callback.
template <typename Payload>
class Channel {
 public:
  // A null callback makes a channel that drops what it is sent.
  Channel(napi_env env, napi_value callback, const char* name) {
    if (!callback) return;
    napi_value resource_name = make_string(env, name);
    CHECK(napi_create_threadsafe_function(env, callback, nullptr, resource_name, 0, 1, nullptr, nullptr, nullptr, &call_js, &_function));
    CHECK(napi_unref_threadsafe_function(env, _function));  // the engine does not keep the process alive
  }

  void send(const Payload& payload) {
    if (_function) napi_call_threadsafe_function(_function, new Payload(payload), napi_tsfn_nonblocking);
  }

  void close() {
    if (_function) napi_release_threadsafe_function(_function, napi_tsfn_abort);
    _function = nullptr;
  }

 private:
  static void call_js(napi_env env, napi_value callback, void*, void* data) {
    std::unique_ptr<Payload> payload(static_cast<Payload*>(data));
    if (!env || !callback) return;
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    napi_value argument = to_js(env, *payload);
    napi_call_function(env, undefined, callback, 1, &argument, nullptr);
  }

  static napi_value to_js(napi_env env, const Registration& registration) { return object_of(env, registration); }
  static napi_value to_js(napi_env env, const CallStatus& call) { return object_of(env, call); }
  static napi_value to_js(napi_env env, const SipMessage& message) {
    napi_value object;
    napi_create_object(env, &object);
    set(env, object, "direction", make_string(env, message.sent ? "sent" : "received"));
    set(env, object, "transport", make_string(env, message.transport));
    set(env, object, "text", make_string(env, message.text));
    return object;
  }
  static napi_value to_js(napi_env env, const std::pair<int, char>& dtmf) {
    napi_value object;
    napi_create_object(env, &object);
    set(env, object, "callId", make_number(env, dtmf.first));
    set(env, object, "tone", make_string(env, std::string(1, dtmf.second)));
    return object;
  }

  napi_threadsafe_function _function = nullptr;
};

class Binding : public Listener {
 public:
  Binding(napi_env env, napi_value listener, EngineOptions options)
      : _registration(env, property(env, listener, "onRegistration"), "onRegistration"),
        _call(env, property(env, listener, "onCall"), "onCall"),
        _dtmf(env, property(env, listener, "onDtmf"), "onDtmf"),
        _message(env, has(env, listener, "onMessage") ? property(env, listener, "onMessage") : nullptr, "onMessage"),
        engine(std::make_unique<Engine>(*this, options)) {}

  ~Binding() override { close(); }

  void on_registration(const Registration& registration) override { _registration.send(registration); }
  void on_call(const CallStatus& call) override { _call.send(call); }
  void on_dtmf(int call_id, char digit) override { _dtmf.send({call_id, digit}); }
  void on_message(const SipMessage& message) override { _message.send(message); }

  void close() {
    engine.reset();
    _registration.close();
    _call.close();
    _dtmf.close();
    _message.close();
  }

 private:
  Channel<Registration> _registration;
  Channel<CallStatus> _call;
  Channel<std::pair<int, char>> _dtmf;
  Channel<SipMessage> _message;

 public:
  std::unique_ptr<Engine> engine;
};

// Arguments and the Binding behind `this`.
struct Call {
  napi_env env;
  Binding* binding;
  std::vector<napi_value> args;

  Call(napi_env environment, napi_callback_info info, size_t expected) : env(environment), args(expected) {
    size_t count = expected;
    napi_value self;
    CHECK(napi_get_cb_info(env, info, &count, args.data(), &self, nullptr));
    void* raw = nullptr;
    CHECK(napi_unwrap(env, self, &raw));
    binding = static_cast<Binding*>(raw);
  }

  Engine& engine() {
    if (!binding || !binding->engine) throw std::logic_error("the engine is closed");
    return *binding->engine;
  }

  int id(size_t index) {
    int32_t value;
    CHECK(napi_get_value_int32(env, args[index], &value));
    return value;
  }

  bool flag(size_t index) {
    bool value;
    CHECK(napi_get_value_bool(env, args[index], &value));
    return value;
  }

  // A boolean argument that may be left out: false then.
  bool optional_flag(size_t index) {
    napi_valuetype type;
    CHECK(napi_typeof(env, args[index], &type));
    return type == napi_boolean && flag(index);
  }
};

napi_value undefined(napi_env env) {
  napi_value value;
  napi_get_undefined(env, &value);
  return value;
}

// Runs `body`, turning a C++ exception into a JavaScript one.
template <typename Body>
napi_value guarded(napi_env env, Body body) {
  try {
    return body();
  } catch (const std::exception& error) {
    napi_throw_error(env, nullptr, error.what());
    return nullptr;
  }
}

napi_value construct(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    size_t count = 2;
    napi_value args[2];
    napi_value self;
    CHECK(napi_get_cb_info(env, info, &count, args, &self, nullptr));
    EngineOptions options;
    if (count > 1) {
      options.log_level = static_cast<int>(number_property(env, args[1], "logLevel", 1));
      auto option = [&](const char* name) {
        if (!has(env, args[1], name)) return false;
        bool value;
        CHECK(napi_get_value_bool(env, property(env, args[1], name), &value));
        return value;
      };
      options.null_audio = option("nullAudio");
      options.null_video = option("nullVideo");
    }
    auto* binding = new Binding(env, args[0], options);
    CHECK(napi_wrap(env, self, binding, [](napi_env, void* data, void*) { delete static_cast<Binding*>(data); }, nullptr, nullptr));
    return self;
  });
}

napi_value start(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 3);
    napi_value s = call.args[0];
    AccountSettings settings;
    settings.username = string_property(env, s, "username");
    settings.domain = string_property(env, s, "domain");
    settings.authorization_user = string_property(env, s, "authorizationUser");
    settings.display_name = string_property(env, s, "displayName");
    settings.transport = transport_of(string_property(env, s, "transport", "udp"));
    settings.websocket_uri = string_property(env, s, "websocketUri");
    settings.server = string_property(env, s, "server");
    settings.port = static_cast<int>(number_property(env, s, "port", 0));
    settings.outbound_proxy = string_property(env, s, "outboundProxy");
    settings.register_expires = static_cast<unsigned>(number_property(env, s, "registerExpires", 300));
    settings.keep_alive_interval = static_cast<unsigned>(number_property(env, s, "keepAliveInterval", 0));
    settings.media_encryption = encryption_of(string_property(env, s, "mediaEncryption", "preferred"));
    if (has(env, s, "iceServers")) {
      napi_value servers = property(env, s, "iceServers");
      uint32_t length = 0;
      CHECK(napi_get_array_length(env, servers, &length));
      for (uint32_t i = 0; i < length; ++i) {
        napi_value server;
        CHECK(napi_get_element(env, servers, i, &server));
        settings.ice_servers.push_back(
            {string_property(env, server, "urls"), string_property(env, server, "username"), string_property(env, server, "credential")});
      }
    }
    std::string password = string_of(env, call.args[1]);
    napi_valuetype ca_type;
    CHECK(napi_typeof(env, call.args[2], &ca_type));
    std::string ca = ca_type == napi_string ? string_of(env, call.args[2]) : std::string();
    call.engine().start(settings, password, ca);
    return undefined(env);
  });
}

napi_value stop(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call(env, info, 0).engine().stop();
    return undefined(env);
  });
}

napi_value unregister(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call(env, info, 0).engine().unregister();
    return undefined(env);
  });
}

napi_value close(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 0);
    if (call.binding) call.binding->close();
    return undefined(env);
  });
}

napi_value place_call(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    return make_number(env, call.engine().place_call(string_of(env, call.args[0]), call.optional_flag(1)));
  });
}

napi_value answer(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    call.engine().answer(call.id(0), call.optional_flag(1));
    return undefined(env);
  });
}

napi_value reject(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    napi_valuetype type;
    CHECK(napi_typeof(env, call.args[1], &type));
    call.engine().reject(call.id(0), type == napi_number ? call.id(1) : 486);
    return undefined(env);
  });
}

napi_value hangup(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 1);
    call.engine().hangup(call.id(0));
    return undefined(env);
  });
}

napi_value hangup_all(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call(env, info, 0).engine().hangup_all();
    return undefined(env);
  });
}

napi_value set_hold(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    call.engine().set_hold(call.id(0), call.flag(1));
    return undefined(env);
  });
}

napi_value set_muted(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    call.engine().set_muted(call.id(0), call.flag(1));
    return undefined(env);
  });
}

napi_value add_video(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 1);
    call.engine().add_video(call.id(0));
    return undefined(env);
  });
}

napi_value set_video_sending(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    call.engine().set_video_sending(call.id(0), call.flag(1));
    return undefined(env);
  });
}

napi_value switch_camera(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 1);
    call.engine().switch_camera(call.id(0));
    return undefined(env);
  });
}

napi_value send_dtmf(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 3);
    napi_valuetype type;
    CHECK(napi_typeof(env, call.args[2], &type));
    std::string method = type == napi_string ? string_of(env, call.args[2]) : "automatic";
    DtmfMethod chosen = method == "rfc4733" ? DtmfMethod::rfc4733 : method == "info" ? DtmfMethod::info : DtmfMethod::automatic;
    call.engine().send_dtmf(call.id(0), string_of(env, call.args[1]), chosen);
    return undefined(env);
  });
}

napi_value get_call(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 1);
    std::optional<CallStatus> status = call.engine().call(call.id(0));
    return status ? object_of(env, *status) : undefined(env);
  });
}

napi_value media_stats(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 2);
    napi_valuetype type;
    CHECK(napi_typeof(env, call.args[1], &type));
    Media media = type == napi_string && string_of(env, call.args[1]) == "video" ? Media::video : Media::audio;
    MediaStats stats = call.engine().media_stats(call.id(0), media);
    napi_value object;
    CHECK(napi_create_object(env, &object));
    set(env, object, "packetsSent", make_number(env, static_cast<double>(stats.packets_sent)));
    set(env, object, "packetsReceived", make_number(env, static_cast<double>(stats.packets_received)));
    set(env, object, "packetsLost", make_number(env, static_cast<double>(stats.packets_lost)));
    set(env, object, "jitterMs", make_number(env, stats.jitter_ms));
    set(env, object, "codec", make_string(env, stats.codec));
    set(env, object, "publishedAddress", make_string(env, stats.published_address));
    return object;
  });
}

napi_value registration(napi_env env, napi_callback_info info) {
  return guarded(env, [&] { return object_of(env, Call(env, info, 0).engine().registration()); });
}

napi_value set_message_trace(napi_env env, napi_callback_info info) {
  return guarded(env, [&] {
    Call call(env, info, 1);
    call.engine().set_message_trace(call.flag(0));
    return undefined(env);
  });
}

napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
      {"start", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"stop", nullptr, stop, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"unregister", nullptr, unregister, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"close", nullptr, close, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"placeCall", nullptr, place_call, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"answer", nullptr, answer, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"reject", nullptr, reject, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"hangup", nullptr, hangup, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"hangupAll", nullptr, hangup_all, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setHold", nullptr, set_hold, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setMuted", nullptr, set_muted, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"sendDtmf", nullptr, send_dtmf, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"addVideo", nullptr, add_video, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setVideoSending", nullptr, set_video_sending, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"switchCamera", nullptr, switch_camera, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"call", nullptr, get_call, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"mediaStats", nullptr, media_stats, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"registration", nullptr, registration, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"setMessageTrace", nullptr, set_message_trace, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_value constructor;
  if (napi_define_class(env, "Engine", NAPI_AUTO_LENGTH, construct, nullptr, sizeof(methods) / sizeof(methods[0]), methods, &constructor) != napi_ok) {
    return nullptr;
  }
  napi_set_named_property(env, exports, "Engine", constructor);
  return exports;
}

}  // namespace
}  // namespace athenaphone::engine::node

NAPI_MODULE(NODE_GYP_MODULE_NAME, athenaphone::engine::node::init)
