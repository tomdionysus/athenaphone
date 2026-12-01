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
//                --call 100 --srtp dtls [--ca ca.pem] [--seconds 8]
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
};

std::atomic<int> reg_status{0};
std::atomic<bool> call_confirmed{false};
std::atomic<bool> call_disconnected{false};
std::atomic<int> call_last_status{0};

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
  pj::CallOpParam answer;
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
    }
    account->incoming.reset();
  }
  if (registered && !options.call.empty()) {
    auto call = std::make_unique<ProbeCall>(*account);
    pj::CallOpParam op(true);
    op.opt.videoCount = 0;
    call->makeCall("sip:" + options.call + "@" + options.domain, op);
    for (int i = 0; i < 100 && !call_confirmed && !call_disconnected; ++i) std::this_thread::sleep_for(std::chrono::milliseconds(100));
    answered = call_confirmed;
    if (answered) {
      std::this_thread::sleep_for(std::chrono::seconds(options.seconds));
      pj::StreamStat stat = call->getStreamStat(0);
      rx = static_cast<long>(stat.rtcp.rxStat.pkt);
      tx = static_cast<long>(stat.rtcp.txStat.pkt);
      pj::StreamInfo stream = call->getStreamInfo(0);
      std::cout << "probe: codec " << stream.codecName << "/" << stream.codecClockRate << " transport " << stream.remoteRtpAddress << std::endl;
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
                 " [--srtp off|sdes|dtls] [--ca PEM] [--seconds N]"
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
