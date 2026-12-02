//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The engine for Android, behind com.athenaphone.engine.PjsipEngine (Kotlin).
// Calls arrive on whatever thread React Native runs its modules on, so each
// entry makes sure the thread is known to PJSIP first. Events leave on
// PJSIP's worker threads, attached to the JVM, as JSON strings: the Kotlin
// side hands them to JavaScript unchanged, which keeps this surface small.

#include <android/log.h>
#include <android/native_window_jni.h>
#include <jni.h>
#include <pj/os.h>
#include <pthread.h>

#include <memory>
#include <cstdio>
#include <mutex>
#include <sstream>
#include <string>

#include "engine/engine.h"

// PJSIP's JNI_OnLoad (pjlib, os_core_unix.c) keeps the VM here for its own
// Android audio device; there can be only one JNI_OnLoad, so this uses it.
extern "C" JavaVM* pj_jni_jvm;

namespace athenaphone::engine::android {
namespace {

JavaVM*& jvm = pj_jni_jvm;

std::string escaped(const std::string& text) {
  std::string out;
  for (char c : text) {
    if (c == '"' || c == '\\') out += '\\';
    if (static_cast<unsigned char>(c) < 0x20) continue;
    out += c;
  }
  return out;
}

// Any text as a JSON string body in plain ASCII: controls (CR and LF
// included) and everything past ASCII as \u escapes, decoded from UTF-8, with
// U+FFFD for bytes that are not UTF-8. NewStringUTF takes it whatever the
// message held.
std::string json_text(const std::string& text) {
  std::string out;
  char buffer[8];
  auto unit = [&](unsigned value) {
    std::snprintf(buffer, sizeof(buffer), "\\u%04x", value);
    out += buffer;
  };
  for (std::size_t i = 0; i < text.size();) {
    auto c = static_cast<unsigned char>(text[i]);
    if (c < 0x80) {
      if (c == '"' || c == '\\') {
        out += '\\';
        out += static_cast<char>(c);
      } else if (c == '\n') {
        out += "\\n";
      } else if (c == '\r') {
        out += "\\r";
      } else if (c < 0x20 || c == 0x7f) {
        unit(c);
      } else {
        out += static_cast<char>(c);
      }
      ++i;
      continue;
    }
    std::size_t extra = c >= 0xF0 && c <= 0xF4 ? 3 : c >= 0xE0 ? 2 : c >= 0xC2 && c <= 0xDF ? 1 : 0;
    unsigned code = extra == 3 ? c & 0x07 : extra == 2 ? c & 0x0F : c & 0x1F;
    bool valid = extra > 0;
    for (std::size_t k = 1; valid && k <= extra; ++k) {
      if (i + k >= text.size()) {
        valid = false;
        break;
      }
      auto next = static_cast<unsigned char>(text[i + k]);
      if ((next & 0xC0) != 0x80) valid = false;
      code = (code << 6) | (next & 0x3F);
    }
    if (valid && ((extra == 2 && code < 0x800) || (extra == 3 && (code < 0x10000 || code > 0x10FFFF)) || (code >= 0xD800 && code <= 0xDFFF))) valid = false;
    if (!valid) {
      unit(0xFFFD);
      ++i;
      continue;
    }
    if (code >= 0x10000) {
      code -= 0x10000;
      unit(0xD800 + (code >> 10));
      unit(0xDC00 + (code & 0x3FF));
    } else {
      unit(code);
    }
    i += extra + 1;
  }
  return out;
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

std::string json_of(const Registration& r) {
  std::ostringstream out;
  out << R"({"state":")" << name_of(r.state) << R"(","statusCode":)" << r.status_code << R"(,"reason":")" << escaped(r.reason) << R"(","retryAfter":)" << r.retry_after << "}";
  return out.str();
}

std::string json_of(const CallStatus& c) {
  std::ostringstream out;
  out << R"({"id":)" << c.id << R"(,"direction":")" << (c.direction == CallStatus::Direction::inbound ? "inbound" : "outbound") << R"(","state":")"
      << name_of(c.state) << R"(","remote":")" << escaped(c.remote) << R"(","statusCode":)" << c.status_code << R"(,"reason":")" << escaped(c.reason)
      << R"(","localHold":)" << (c.local_hold ? "true" : "false") << R"(,"remoteHold":)" << (c.remote_hold ? "true" : "false") << R"(,"muted":)"
      << (c.muted ? "true" : "false") << R"(,"endedLocally":)" << (c.ended_locally ? "true" : "false") << R"(,"encrypted":)" << (c.encrypted ? "true" : "false")
      << R"(,"videoOffered":)" << (c.video_offered ? "true" : "false") << R"(,"video":)" << (c.video ? "true" : "false") << R"(,"videoSending":)"
      << (c.video_sending ? "true" : "false") << "}";
  return out.str();
}

// Detaches a thread this file attached, as it exits: ART aborts the process
// when an attached native thread ends without detaching.
pthread_key_t detach_key;
pthread_once_t detach_once = PTHREAD_ONCE_INIT;

void detach_thread(void*) { jvm->DetachCurrentThread(); }

// A PJSIP worker thread, attached to the JVM for as long as it lives.
JNIEnv* attached_env() {
  JNIEnv* env = nullptr;
  if (jvm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_OK) return env;
#ifdef __ANDROID__
  jvm->AttachCurrentThread(&env, nullptr);
#else
  jvm->AttachCurrentThread(reinterpret_cast<void**>(&env), nullptr);
#endif
  pthread_once(&detach_once, [] { pthread_key_create(&detach_key, detach_thread); });
  pthread_setspecific(detach_key, env);
  return env;
}

// Every thread that calls into PJSIP must be registered with pjlib.
void ensure_registered() {
  if (pj_thread_is_registered()) return;
  static thread_local pj_thread_desc descriptor;
  static thread_local pj_thread_t* thread = nullptr;
  pj_thread_register("jni", descriptor, &thread);
}

class Bridge : public Listener {
 public:
  Bridge(JNIEnv* env, jobject sink) : _sink(env->NewGlobalRef(sink)) {
    jclass type = env->GetObjectClass(sink);
    _emit = env->GetMethodID(type, "emit", "(Ljava/lang/String;Ljava/lang/String;)V");
  }

  ~Bridge() override {
    engine.reset();
    attached_env()->DeleteGlobalRef(_sink);
  }

  void on_registration(const Registration& registration) override { emit("registration", json_of(registration)); }
  void on_call(const CallStatus& call) override { emit("call", json_of(call)); }
  void on_dtmf(int call_id, char digit) override {
    emit("dtmf", R"({"callId":)" + std::to_string(call_id) + R"(,"tone":")" + escaped(std::string(1, digit)) + "\"}");
  }
  void on_message(const SipMessage& message) override {
    emit("message", std::string(R"({"direction":")") + (message.sent ? "sent" : "received") + R"(","transport":")" + json_text(message.transport) +
                        R"(","text":")" + json_text(message.text) + "\"}");
  }

  std::unique_ptr<Engine> engine;

 private:
  void emit(const char* event, const std::string& json) {
    JNIEnv* env = attached_env();
    jstring name = env->NewStringUTF(event);
    jstring payload = env->NewStringUTF(json.c_str());
    env->CallVoidMethod(_sink, _emit, name, payload);
    env->DeleteLocalRef(name);
    env->DeleteLocalRef(payload);
    if (env->ExceptionCheck()) env->ExceptionClear();
  }

  jobject _sink;
  jmethodID _emit;
};

std::mutex bridge_mutex;
std::unique_ptr<Bridge> bridge;

std::string string_of(JNIEnv* env, jstring text) {
  if (!text) return {};
  const char* chars = env->GetStringUTFChars(text, nullptr);
  std::string out(chars);
  env->ReleaseStringUTFChars(text, chars);
  return out;
}

// Runs `body` on the engine, turning a C++ exception into a Java one.
template <typename Body>
auto with_engine(JNIEnv* env, Body body) -> decltype(body(std::declval<Engine&>())) {
  using Result = decltype(body(std::declval<Engine&>()));
  try {
    ensure_registered();
    std::lock_guard lock(bridge_mutex);
    if (!bridge || !bridge->engine) throw std::logic_error("the engine is not running");
    return body(*bridge->engine);
  } catch (const std::exception& error) {
    env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), error.what());
    return Result();
  }
}

Transport transport_of(const std::string& name) {
  if (name == "tcp") return Transport::tcp;
  if (name == "tls") return Transport::tls;
  if (name == "ws") return Transport::ws;
  if (name == "wss") return Transport::wss;
  return Transport::udp;
}

// PJSIP's log, to logcat as AthenaPhoneSip, a line at a time: logcat cuts an
// entry short at about 4 kB, and a SIP message is often longer.
void to_logcat(int level, std::string_view text) {
  int priority = level <= 1 ? ANDROID_LOG_ERROR : level == 2 ? ANDROID_LOG_WARN : ANDROID_LOG_INFO;
  while (!text.empty()) {
    std::size_t end = text.find('\n');
    std::string line(text.substr(0, end));
    if (!line.empty() && line.back() == '\r') line.pop_back();
    __android_log_write(priority, "AthenaPhoneSip", line.c_str());
    if (end == std::string_view::npos) break;
    text.remove_prefix(end + 1);
  }
}

}  // namespace
}  // namespace athenaphone::engine::android

using namespace athenaphone::engine;
using namespace athenaphone::engine::android;

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeCreate(JNIEnv* env, jobject self, jint log_level) {
  std::lock_guard lock(bridge_mutex);
  if (bridge) return;
  try {
    bridge = std::make_unique<Bridge>(env, self);
    bridge->engine = std::make_unique<Engine>(*bridge, EngineOptions{.log_level = log_level, .log_sink = to_logcat});
  } catch (const std::exception& error) {
    bridge.reset();
    env->ThrowNew(env->FindClass("java/lang/IllegalStateException"), error.what());
  }
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeDestroy(JNIEnv*, jobject) {
  ensure_registered();
  std::lock_guard lock(bridge_mutex);
  bridge.reset();
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSetLogLevel(JNIEnv* env, jobject, jint level) {
  with_engine(env, [&](Engine& engine) { engine.set_log_level(level); });
}

extern "C" JNIEXPORT jstring JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeMediaStats(JNIEnv* env, jobject, jint id, jboolean video) {
  std::string json = with_engine(env, [&](Engine& engine) {
    MediaStats s = engine.media_stats(id, video == JNI_TRUE ? Media::video : Media::audio);
    std::ostringstream out;
    out << R"({"packetsSent":)" << s.packets_sent << R"(,"packetsReceived":)" << s.packets_received << R"(,"packetsLost":)" << s.packets_lost
        << R"(,"jitterMs":)" << s.jitter_ms << R"(,"codec":")" << json_text(s.codec) << R"(","publishedAddress":")" << json_text(s.published_address)
        << "\"}";
    return out.str();
  });
  return json.empty() ? nullptr : env->NewStringUTF(json.c_str());
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSetMessageTrace(JNIEnv* env, jobject, jboolean on) {
  with_engine(env, [&](Engine& engine) { engine.set_message_trace(on == JNI_TRUE); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeStart(JNIEnv* env, jobject, jstring username, jstring domain,
                                                                                      jstring authorization_user, jstring display_name, jstring transport,
                                                                                      jstring websocket_uri, jstring server, jint port, jstring outbound_proxy,
                                                                                      jint register_expires,
                                                                                      jint keep_alive_interval, jstring media_encryption,
                                                                                      jobjectArray ice_servers, jstring password, jstring ca_pem) {
  AccountSettings settings;
  settings.username = string_of(env, username);
  settings.domain = string_of(env, domain);
  settings.authorization_user = string_of(env, authorization_user);
  settings.display_name = string_of(env, display_name);
  settings.transport = transport_of(string_of(env, transport));
  settings.websocket_uri = string_of(env, websocket_uri);
  settings.server = string_of(env, server);
  settings.port = port;
  settings.outbound_proxy = string_of(env, outbound_proxy);
  settings.register_expires = static_cast<unsigned>(register_expires);
  settings.keep_alive_interval = static_cast<unsigned>(keep_alive_interval);
  std::string encryption = string_of(env, media_encryption);
  settings.media_encryption = encryption == "required" ? MediaEncryption::required : encryption == "off" ? MediaEncryption::off : MediaEncryption::preferred;
  // Each entry is "uri\nusername\ncredential".
  jsize count = ice_servers ? env->GetArrayLength(ice_servers) : 0;
  for (jsize i = 0; i < count; ++i) {
    std::string entry = string_of(env, static_cast<jstring>(env->GetObjectArrayElement(ice_servers, i)));
    auto first = entry.find('\n');
    auto second = first == std::string::npos ? std::string::npos : entry.find('\n', first + 1);
    settings.ice_servers.push_back({entry.substr(0, first), first == std::string::npos ? "" : entry.substr(first + 1, second - first - 1),
                                    second == std::string::npos ? "" : entry.substr(second + 1)});
  }
  std::string secret = string_of(env, password);
  std::string ca = string_of(env, ca_pem);
  with_engine(env, [&](Engine& engine) { engine.start(settings, secret, ca); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeStop(JNIEnv* env, jobject) {
  with_engine(env, [](Engine& engine) { engine.stop(); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeUnregister(JNIEnv* env, jobject) {
  with_engine(env, [](Engine& engine) { engine.unregister(); });
}

extern "C" JNIEXPORT jint JNICALL Java_com_athenaphone_engine_PjsipEngine_nativePlaceCall(JNIEnv* env, jobject, jstring target, jboolean video) {
  std::string to = string_of(env, target);
  return with_engine(env, [&](Engine& engine) { return static_cast<jint>(engine.place_call(to, video == JNI_TRUE)); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeAnswer(JNIEnv* env, jobject, jint id, jboolean video) {
  with_engine(env, [&](Engine& engine) { engine.answer(id, video == JNI_TRUE); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeAddVideo(JNIEnv* env, jobject, jint id) {
  with_engine(env, [&](Engine& engine) { engine.add_video(id); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSetVideoSending(JNIEnv* env, jobject, jint id, jboolean sending) {
  with_engine(env, [&](Engine& engine) { engine.set_video_sending(id, sending == JNI_TRUE); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSwitchCamera(JNIEnv* env, jobject, jint id) {
  with_engine(env, [&](Engine& engine) { engine.switch_camera(id); });
}

// A Surface's window to the engine, which keeps its own reference; null
// takes it away, as must happen before the surface is destroyed.
extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSetVideoWindow(JNIEnv* env, jobject, jboolean preview, jobject surface) {
  ANativeWindow* window = surface ? ANativeWindow_fromSurface(env, surface) : nullptr;
  with_engine(env, [&](Engine& engine) {
    if (preview == JNI_TRUE) {
      engine.set_preview_window(window);
    } else {
      engine.set_remote_window(window);
    }
  });
  if (window) ANativeWindow_release(window);
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeReject(JNIEnv* env, jobject, jint id, jint status_code) {
  with_engine(env, [&](Engine& engine) { engine.reject(id, status_code); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeHangup(JNIEnv* env, jobject, jint id) {
  with_engine(env, [&](Engine& engine) { engine.hangup(id); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeHangupAll(JNIEnv* env, jobject) {
  with_engine(env, [](Engine& engine) { engine.hangup_all(); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSetHold(JNIEnv* env, jobject, jint id, jboolean held) {
  with_engine(env, [&](Engine& engine) { engine.set_hold(id, held); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSetMuted(JNIEnv* env, jobject, jint id, jboolean muted) {
  with_engine(env, [&](Engine& engine) { engine.set_muted(id, muted); });
}

extern "C" JNIEXPORT void JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeSendDtmf(JNIEnv* env, jobject, jint id, jstring digits, jstring method) {
  std::string tones = string_of(env, digits);
  std::string how = string_of(env, method);
  DtmfMethod chosen = how == "rfc4733" ? DtmfMethod::rfc4733 : how == "info" ? DtmfMethod::info : DtmfMethod::automatic;
  with_engine(env, [&](Engine& engine) { engine.send_dtmf(id, tones, chosen); });
}

extern "C" JNIEXPORT jstring JNICALL Java_com_athenaphone_engine_PjsipEngine_nativeCall(JNIEnv* env, jobject, jint id) {
  std::string json = with_engine(env, [&](Engine& engine) {
    std::optional<CallStatus> status = engine.call(id);
    return status ? json_of(*status) : std::string();
  });
  return json.empty() ? nullptr : env->NewStringUTF(json.c_str());
}
