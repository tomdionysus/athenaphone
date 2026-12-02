//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Registers one account with PJSIP and places one call, then reports what
// was negotiated and how many RTP packets went each way. Step 1 of the engine
// design uses it to settle what PJSIP does against a server (DTLS-SRTP,
// plain RTP, BUNDLE) before the engine depends on it.
//
//   engine-probe --server 127.0.0.1 --transport tcp --user 1001 --password secret \
//                --call 100 --srtp dtls [--ca ca.pem] [--seconds 8] [--video on]
//                [--reinvite on]
//
// With --video on it offers video from color bars, renders what arrives into
// nothing, and reports the video stream too. With --reinvite on it sends a
// re-INVITE carrying the same offer once the call is up, so the far end has
// to answer a new offer on an established call.
//
// The password may come from ENGINE_PROBE_PASSWORD instead of the command
// line. Exit status 0 means registered, answered, and RTP received.

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <map>
#include <memory>
#include <pjsua2.hpp>
#include <string>
#include <thread>

#include "engine/null_video.h"

namespace {

struct Options {
  std::string server = "127.0.0.1";
  std::string domain;
  std::string transport = "udp";
  int port = 0;
  std::string user;
  std::string password;
  std::string call;
  std::string srtp = "off";
  std::string ca;
  int seconds = 8;
  bool video = false;
  bool reinvite = false;
};

std::atomic<int> reg_status{0};
std::atomic<bool> call_confirmed{false};
std::atomic<bool> call_disconnected{false};
std::atomic<int> call_last_status{0};
bool offer_video = false;

// The call's media for offers and answers: audio, and video when asked for.
pj::CallOpParam media_param() {
  pj::CallOpParam op(true);
  op.opt.audioCount = 1;
  op.opt.videoCount = offer_video ? 1 : 0;
  op.opt.textCount = 0;
  return op;
}

// The video stream's state and packet counts, when the call has one.
void report_video(pj::Call& call) {
  for (const auto& media : call.getInfo().media) {
    if (media.type != PJMEDIA_TYPE_VIDEO) continue;
    long rx = 0, tx = 0;
    if (media.status == PJSUA_CALL_MEDIA_ACTIVE) {
      pj::StreamStat stat = call.getStreamStat(media.index);
      rx = static_cast<long>(stat.rtcp.rxStat.pkt);
      tx = static_cast<long>(stat.rtcp.txStat.pkt);
    }
    std::cout << "probe: video active=" << (media.status == PJSUA_CALL_MEDIA_ACTIVE) << " video_tx=" << tx << " video_rx=" << rx << std::endl;
    return;
  }
  std::cout << "probe: video active=0 video_tx=0 video_rx=0" << std::endl;
}

class ProbeCall;

class ProbeAccount : public pj::Account {
 public:
  void onRegState(pj::OnRegStateParam& prm) override {
    reg_status = prm.code;
    std::cout << "probe: registration " << prm.code << " " << prm.reason << std::endl;
  }

  void onIncomingCall(pj::OnIncomingCallParam& prm) override;

  std::unique_ptr<ProbeCall> incoming;
};

class ProbeCall : public pj::Call {
 public:
  using pj::Call::Call;

  void onCallState(pj::OnCallStateParam&) override {
    pj::CallInfo info = getInfo();
    std::cout << "probe: call " << info.stateText << " " << info.lastStatusCode << " " << info.lastReason << std::endl;
    call_last_status = info.lastStatusCode;
    if (info.state == PJSIP_INV_STATE_CONFIRMED) call_confirmed = true;
    if (info.state == PJSIP_INV_STATE_DISCONNECTED) call_disconnected = true;
  }

  void onCallMediaState(pj::OnCallMediaStateParam&) override {
    pj::CallInfo info = getInfo();
    for (const auto& media : info.media) {
      if (media.type == PJMEDIA_TYPE_AUDIO && media.status == PJSUA_CALL_MEDIA_ACTIVE) {
        pj::AudioMedia audio = getAudioMedia(static_cast<int>(media.index));
        pj::Endpoint::instance().audDevManager().getCaptureDevMedia().startTransmit(audio);
        audio.startTransmit(pj::Endpoint::instance().audDevManager().getPlaybackDevMedia());
      }
    }
  }

  void onCallSdpCreated(pj::OnCallSdpCreatedParam& prm) override {
    std::cout << "probe: local SDP\n" << prm.sdp.wholeSdp << "probe: remote SDP\n" << prm.remSdp.wholeSdp << std::endl;
  }
};

// Writes whatever the transport manager refuses to ENGINE_PROBE_DUMP, whole:
// PJSIP's log cuts long entries short.
void dump_dropped(pjsip_tp_dropped_data* dropped) {
  const char* path = std::getenv("ENGINE_PROBE_DUMP");
  if (!path || !dropped->data) return;
  if (FILE* file = std::fopen(path, "ab")) {
    std::fprintf(file, "=== dropped %zu bytes, status %d\n", static_cast<size_t>(dropped->len), dropped->status);
    std::fwrite(dropped->data, 1, dropped->len, file);
    std::fprintf(file, "\n=== end\n");
    std::fclose(file);
  }
}

void ProbeAccount::onIncomingCall(pj::OnIncomingCallParam& prm) {
  incoming = std::make_unique<ProbeCall>(*this, prm.callId);
  pj::CallOpParam answer = media_param();
  answer.statusCode = PJSIP_SC_OK;
  incoming->answer(answer);
}

bool parse(int argc, char** argv, Options& options) {
  std::map<std::string, std::string*> strings = {
      {"--server", &options.server},     {"--domain", &options.domain}, {"--transport", &options.transport}, {"--user", &options.user},
      {"--password", &options.password}, {"--call", &options.call},     {"--srtp", &options.srtp},           {"--ca", &options.ca}};
  for (int i = 1; i < argc; ++i) {
    std::string flag = argv[i];
    if (i + 1 >= argc) return false;
    std::string value = argv[++i];
    if (auto found = strings.find(flag); found != strings.end()) {
      *found->second = value;
    } else if (flag == "--port") {
      options.port = std::stoi(value);
    } else if (flag == "--seconds") {
      options.seconds = std::stoi(value);
    } else if (flag == "--video") {
      options.video = value == "on";
    } else if (flag == "--reinvite") {
      options.reinvite = value == "on";
    } else {
      return false;
    }
  }
  if (options.password.empty()) {
    if (const char* env = std::getenv("ENGINE_PROBE_PASSWORD")) options.password = env;
  }
  if (options.domain.empty()) options.domain = options.server;
  return !options.user.empty() && !options.password.empty();
}

pjsip_transport_type_e transport_type(const std::string& name) {
  if (name == "tcp") return PJSIP_TRANSPORT_TCP;
  if (name == "tls") return PJSIP_TRANSPORT_TLS;
  return PJSIP_TRANSPORT_UDP;
}

int run(const Options& options) {
  pj::Endpoint endpoint;
  endpoint.libCreate();

  pj::EpConfig config;
  config.logConfig.level = 4;
  config.logConfig.consoleLevel = 4;
  config.medConfig.noVad = true;
  endpoint.libInit(config);

  pj::TransportConfig transport;
  transport.port = 0;
  if (options.transport == "tls") {
    transport.tlsConfig.CaListFile = options.ca;
    transport.tlsConfig.verifyServer = true;
  }
  endpoint.transportCreate(transport_type(options.transport), transport);
  endpoint.libStart();
  endpoint.audDevManager().setNullDev();
  offer_video = options.video;
  int capture = PJMEDIA_VID_DEFAULT_CAPTURE_DEV;
  int render = PJMEDIA_VID_DEFAULT_RENDER_DEV;
  if (options.video) {
    if (!athenaphone::engine::null_video::register_renderer()) {
      std::cerr << "probe: PJSIP refused the null video renderer" << std::endl;
      return 2;
    }
    for (const pj::VideoDevInfo& device : endpoint.vidDevManager().enumDev2()) {
      if (device.driver == "Colorbar" && device.name == "Colorbar generator") capture = device.id;
      if (device.driver == athenaphone::engine::null_video::driver) render = device.id;
    }
  }
  pjsip_tpmgr_set_drop_data_cb(pjsip_endpt_get_tpmgr(pjsua_get_pjsip_endpt()), &dump_dropped);

  std::string hostport = options.server + (options.port ? ":" + std::to_string(options.port) : "");
  std::string params = options.transport == "udp" ? "" : ";transport=" + options.transport;

  pj::AccountConfig account_config;
  account_config.idUri = "sip:" + options.user + "@" + options.domain;
  account_config.regConfig.registrarUri = "sip:" + hostport + params;
  account_config.sipConfig.proxies.push_back("sip:" + hostport + params + ";lr");
  account_config.sipConfig.authCreds.push_back(pj::AuthCredInfo("digest", "*", options.user, 0, options.password));
  account_config.natConfig.iceEnabled = true;
  account_config.mediaConfig.rtcpMuxEnabled = true;
  account_config.videoConfig.autoShowIncoming = true;
  account_config.videoConfig.autoTransmitOutgoing = true;
  account_config.videoConfig.defaultCaptureDevice = capture;
  account_config.videoConfig.defaultRenderDevice = render;
  if (options.srtp != "off") {
    // optional: offer RTP/AVP carrying both keyings, accept a plain answer.
    account_config.mediaConfig.srtpUse = options.srtp == "optional" ? PJMEDIA_SRTP_OPTIONAL : PJMEDIA_SRTP_MANDATORY;
    account_config.mediaConfig.srtpSecureSignaling = 0;
    account_config.mediaConfig.srtpOpt.keyings.clear();
    if (options.srtp == "dtls" || options.srtp == "optional") account_config.mediaConfig.srtpOpt.keyings.push_back(PJMEDIA_SRTP_KEYING_DTLS_SRTP);
    account_config.mediaConfig.srtpOpt.keyings.push_back(PJMEDIA_SRTP_KEYING_SDES);
  }

  auto account = std::make_unique<ProbeAccount>();
  account->create(account_config);

  for (int i = 0; i < 100 && reg_status == 0; ++i) std::this_thread::sleep_for(std::chrono::milliseconds(100));
  bool registered = reg_status / 100 == 2;

  long rx = 0, tx = 0;
  bool answered = false;
  if (registered && options.call.empty()) {
    // Answering mode: stay registered and answer whatever comes in.
    std::this_thread::sleep_for(std::chrono::seconds(options.seconds));
    if (account->incoming && call_confirmed) {
      pj::StreamStat stat = account->incoming->getStreamStat(0);
      rx = static_cast<long>(stat.rtcp.rxStat.pkt);
      tx = static_cast<long>(stat.rtcp.txStat.pkt);
      answered = true;
      report_video(*account->incoming);
    }
    account->incoming.reset();
  }
  if (registered && !options.call.empty()) {
    auto call = std::make_unique<ProbeCall>(*account);
    pj::CallOpParam op = media_param();
    call->makeCall("sip:" + options.call + "@" + options.domain, op);
    for (int i = 0; i < 100 && !call_confirmed && !call_disconnected; ++i) std::this_thread::sleep_for(std::chrono::milliseconds(100));
    answered = call_confirmed;
    if (answered) {
      if (options.reinvite) {
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
        call->reinvite(media_param());
        std::cout << "probe: re-INVITE sent" << std::endl;
      }
      std::this_thread::sleep_for(std::chrono::seconds(options.seconds));
      pj::StreamStat stat = call->getStreamStat(0);
      rx = static_cast<long>(stat.rtcp.rxStat.pkt);
      tx = static_cast<long>(stat.rtcp.txStat.pkt);
      pj::StreamInfo stream = call->getStreamInfo(0);
      std::cout << "probe: codec " << stream.codecName << "/" << stream.codecClockRate << " transport " << stream.remoteRtpAddress << std::endl;
      report_video(*call);
      pj::CallOpParam hangup;
      call->hangup(hangup);
      for (int i = 0; i < 50 && !call_disconnected; ++i) std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
  }

  std::cout << "probe: result registered=" << registered << " answered=" << answered << " last_status=" << call_last_status << " rtp_tx=" << tx
            << " rtp_rx=" << rx << std::endl;
  account.reset();
  endpoint.libDestroy();
  return registered && (options.call.empty() || (answered && rx > 0)) ? 0 : 1;
}

}  // namespace

int main(int argc, char** argv) {
  Options options;
  if (!parse(argc, argv, options)) {
    std::cerr << "usage: engine-probe --server HOST [--port N] [--domain D] --transport udp|tcp|tls --user U [--password P] [--call EXT]"
                 " [--srtp off|sdes|dtls] [--ca PEM] [--seconds N] [--video on] [--reinvite on]"
              << std::endl;
    return 2;
  }
  try {
    return run(options);
  } catch (const pj::Error& error) {
    std::cerr << "probe: PJSIP error: " << error.info() << std::endl;
    return 1;
  }
}
