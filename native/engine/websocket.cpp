//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

#include "engine/websocket.h"

#include <pj/activesock.h>
#include <pj/addr_resolv.h>
#include <pj/ssl_sock.h>
#include <pjlib-util/base64.h>
#include <pjlib-util/sha1.h>

#include <algorithm>
#include <cctype>
#include <cstring>
#include <deque>
#include <mutex>
#include <random>
#include <stdexcept>

namespace athenaphone::engine::websocket {
namespace {

constexpr char kGuid[] = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
constexpr char kThisFile[] = "websocket.cpp";

bool equal_ignoring_case(std::string_view a, std::string_view b) {
  return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin(), [](char x, char y) {
           return std::tolower(static_cast<unsigned char>(x)) == std::tolower(static_cast<unsigned char>(y));
         });
}

std::string_view trim(std::string_view text) {
  while (!text.empty() && (text.front() == ' ' || text.front() == '\t')) text.remove_prefix(1);
  while (!text.empty() && (text.back() == ' ' || text.back() == '\t')) text.remove_suffix(1);
  return text;
}

// Whether a comma-separated header value holds `token`, ignoring case.
bool has_token(std::string_view value, std::string_view token) {
  while (!value.empty()) {
    auto comma = value.find(',');
    if (equal_ignoring_case(trim(value.substr(0, comma)), token)) return true;
    if (comma == std::string_view::npos) break;
    value.remove_prefix(comma + 1);
  }
  return false;
}

std::string base64(const std::uint8_t* data, std::size_t length) {
  std::string out(PJ_BASE256_TO_BASE64_LEN(length) + 1, '\0');
  int out_length = static_cast<int>(out.size());
  pj_base64_encode(data, static_cast<int>(length), out.data(), &out_length);
  out.resize(static_cast<std::size_t>(out_length));
  return out;
}

template <std::size_t N>
std::array<std::uint8_t, N> random_bytes() {
  static std::mutex mutex;
  static std::random_device source;
  std::lock_guard lock(mutex);
  std::array<std::uint8_t, N> bytes;
  for (auto& byte : bytes) byte = static_cast<std::uint8_t>(source());
  return bytes;
}

// Whether `text` is well-formed UTF-8 (RFC 3629): no overlong forms, no
// surrogates, nothing past U+10FFFF.
bool valid_utf8(std::string_view text) {
  std::size_t i = 0;
  while (i < text.size()) {
    auto c = static_cast<unsigned char>(text[i]);
    std::size_t extra;
    std::uint32_t code;
    if (c < 0x80) {
      ++i;
      continue;
    } else if (c >= 0xC2 && c <= 0xDF) {
      extra = 1;
      code = c & 0x1F;
    } else if (c >= 0xE0 && c <= 0xEF) {
      extra = 2;
      code = c & 0x0F;
    } else if (c >= 0xF0 && c <= 0xF4) {
      extra = 3;
      code = c & 0x07;
    } else {
      return false;
    }
    if (i + extra >= text.size()) return false;  // cut short
    for (std::size_t k = 1; k <= extra; ++k) {
      auto next = static_cast<unsigned char>(text[i + k]);
      if ((next & 0xC0) != 0x80) return false;
      code = (code << 6) | (next & 0x3F);
    }
    if ((extra == 2 && code < 0x800) || (extra == 3 && (code < 0x10000 || code > 0x10FFFF)) || (code >= 0xD800 && code <= 0xDFFF)) return false;
    i += extra + 1;
  }
  return true;
}

}  // namespace

std::optional<Uri> parse_uri(std::string_view text) {
  Uri uri;
  auto scheme_end = text.find("://");
  if (scheme_end == std::string_view::npos) return std::nullopt;
  std::string_view scheme = text.substr(0, scheme_end);
  if (equal_ignoring_case(scheme, "wss")) {
    uri.secure = true;
  } else if (!equal_ignoring_case(scheme, "ws")) {
    return std::nullopt;
  }
  std::string_view rest = text.substr(scheme_end + 3);
  if (rest.find('#') != std::string_view::npos) return std::nullopt;
  auto authority_end = rest.find_first_of("/?");
  std::string_view authority = rest.substr(0, authority_end);
  std::string_view path = authority_end == std::string_view::npos ? std::string_view() : rest.substr(authority_end);
  if (authority.empty() || authority.find('@') != std::string_view::npos) return std::nullopt;

  std::string_view port;
  if (authority.front() == '[') {
    auto close = authority.find(']');
    if (close == std::string_view::npos || close == 1) return std::nullopt;
    uri.host = std::string(authority.substr(1, close - 1));
    std::string_view after = authority.substr(close + 1);
    if (!after.empty()) {
      if (after.front() != ':') return std::nullopt;
      port = after.substr(1);
      if (port.empty()) return std::nullopt;
    }
  } else {
    auto colon = authority.find(':');
    uri.host = std::string(authority.substr(0, colon));
    if (colon != std::string_view::npos) {
      port = authority.substr(colon + 1);
      if (port.empty()) return std::nullopt;
    }
  }
  if (uri.host.empty()) return std::nullopt;

  uri.port = uri.secure ? 443 : 80;
  if (!port.empty()) {
    int value = 0;
    for (char c : port) {
      if (c < '0' || c > '9' || value > 65535) return std::nullopt;
      value = value * 10 + (c - '0');
    }
    if (value < 1 || value > 65535) return std::nullopt;
    uri.port = value;
  }
  uri.path = path.empty() || path.front() == '?' ? "/" + std::string(path) : std::string(path);
  return uri;
}

std::string accept_for(std::string_view key) {
  std::string joined = std::string(key) + kGuid;
  pj_sha1_context context;
  pj_uint8_t digest[PJ_SHA1_DIGEST_SIZE];
  pj_sha1_init(&context);
  pj_sha1_update(&context, reinterpret_cast<const pj_uint8_t*>(joined.data()), static_cast<unsigned>(joined.size()));
  pj_sha1_final(&context, digest);
  return base64(digest, sizeof(digest));
}

std::string new_key() {
  auto bytes = random_bytes<16>();
  return base64(bytes.data(), bytes.size());
}

std::string opening_request(const Uri& uri, std::string_view key) {
  std::string host = uri.host.find(':') != std::string::npos ? "[" + uri.host + "]" : uri.host;
  if (uri.port != (uri.secure ? 443 : 80)) host += ":" + std::to_string(uri.port);
  std::string request = "GET " + uri.path + " HTTP/1.1\r\n";
  request += "Host: " + host + "\r\n";
  request += "Upgrade: websocket\r\n";
  request += "Connection: Upgrade\r\n";
  request += "Sec-WebSocket-Key: " + std::string(key) + "\r\n";
  request += "Sec-WebSocket-Version: 13\r\n";
  request += "Sec-WebSocket-Protocol: sip\r\n";
  request += "\r\n";
  return request;
}

Opening check_opening(std::string_view response, std::string_view key) {
  Opening opening;
  auto end = response.find("\r\n\r\n");
  if (end == std::string_view::npos) {
    if (response.size() > 8192) {
      opening.outcome = Opening::Outcome::refused;
      opening.reason = "the server's answer to the opening handshake has no end";
    }
    return opening;
  }
  opening.length = end + 4;
  auto refuse = [&](std::string reason) {
    opening.outcome = Opening::Outcome::refused;
    opening.reason = std::move(reason);
    return opening;
  };

  std::string_view head = response.substr(0, end);
  auto line_end = head.find("\r\n");
  std::string_view status = head.substr(0, line_end);
  if (status.rfind("HTTP/1.1 101", 0) != 0 || (status.size() > 12 && status[12] != ' ')) {
    return refuse("the server answered \"" + std::string(status) + "\"");
  }

  std::string upgrade, connection, accept, extensions, protocol;
  bool saw_protocol = false;
  std::string_view rest = line_end == std::string_view::npos ? std::string_view() : head.substr(line_end + 2);
  while (!rest.empty()) {
    auto next = rest.find("\r\n");
    std::string_view line = rest.substr(0, next);
    rest = next == std::string_view::npos ? std::string_view() : rest.substr(next + 2);
    auto colon = line.find(':');
    if (colon == std::string_view::npos) continue;
    std::string_view name = trim(line.substr(0, colon));
    std::string value(trim(line.substr(colon + 1)));
    auto add = [&](std::string& to) { to = to.empty() ? value : to + "," + value; };
    if (equal_ignoring_case(name, "Upgrade"))
      add(upgrade);
    else if (equal_ignoring_case(name, "Connection"))
      add(connection);
    else if (equal_ignoring_case(name, "Sec-WebSocket-Accept"))
      add(accept);
    else if (equal_ignoring_case(name, "Sec-WebSocket-Extensions"))
      add(extensions);
    else if (equal_ignoring_case(name, "Sec-WebSocket-Protocol")) {
      add(protocol);
      saw_protocol = true;
    }
  }

  if (!has_token(upgrade, "websocket")) return refuse("the server's answer has no Upgrade: websocket");
  if (!has_token(connection, "Upgrade")) return refuse("the server's answer has no Connection: Upgrade");
  if (accept != accept_for(key)) return refuse("the server's Sec-WebSocket-Accept does not match the key");
  if (!extensions.empty()) return refuse("the server chose extensions that were not offered");
  if (!saw_protocol || protocol != "sip") return refuse("the server did not choose the sip subprotocol");
  opening.outcome = Opening::Outcome::accepted;
  return opening;
}

std::string encode_frame(Opcode opcode, std::string_view payload, std::array<std::uint8_t, 4> mask) {
  std::string frame;
  frame.reserve(payload.size() + 14);
  frame += static_cast<char>(0x80 | static_cast<std::uint8_t>(opcode));
  std::size_t length = payload.size();
  if (length < 126) {
    frame += static_cast<char>(0x80 | length);
  } else if (length <= 0xFFFF) {
    frame += static_cast<char>(0x80 | 126);
    frame += static_cast<char>((length >> 8) & 0xFF);
    frame += static_cast<char>(length & 0xFF);
  } else {
    frame += static_cast<char>(0x80 | 127);
    for (int shift = 56; shift >= 0; shift -= 8) frame += static_cast<char>((static_cast<std::uint64_t>(length) >> shift) & 0xFF);
  }
  for (std::uint8_t byte : mask) frame += static_cast<char>(byte);
  for (std::size_t i = 0; i < length; ++i) frame += static_cast<char>(static_cast<std::uint8_t>(payload[i]) ^ mask[i % 4]);
  return frame;
}

std::string encode_frame(Opcode opcode, std::string_view payload) { return encode_frame(opcode, payload, random_bytes<4>()); }

std::vector<Event> Reader::feed(std::string_view bytes) {
  std::vector<Event> events;
  if (_failed) return events;
  _buffer.append(bytes);
  auto fail = [&](std::string description) {
    events.push_back({Event::Kind::error, std::move(description)});
    _failed = true;
    _buffer.clear();
    _message.clear();
  };

  while (!_failed && _buffer.size() >= 2) {
    auto b0 = static_cast<std::uint8_t>(_buffer[0]);
    auto b1 = static_cast<std::uint8_t>(_buffer[1]);
    bool fin = b0 & 0x80;
    auto opcode = static_cast<std::uint8_t>(b0 & 0x0F);
    if (b0 & 0x70) {
      fail("a frame has reserved bits set");
      break;
    }
    if (b1 & 0x80) {
      fail("a frame from the server is masked");
      break;
    }
    bool control = opcode & 0x08;
    if (opcode != 0x0 && opcode != 0x1 && opcode != 0x2 && opcode != 0x8 && opcode != 0x9 && opcode != 0xA) {
      fail("a frame has an unknown opcode");
      break;
    }

    std::size_t header = 2;
    std::uint64_t length = b1 & 0x7F;
    if (length == 126) {
      if (_buffer.size() < 4) break;
      length = (static_cast<std::uint64_t>(static_cast<std::uint8_t>(_buffer[2])) << 8) | static_cast<std::uint8_t>(_buffer[3]);
      header = 4;
    } else if (length == 127) {
      if (_buffer.size() < 10) break;
      length = 0;
      for (std::size_t i = 2; i < 10; ++i) length = (length << 8) | static_cast<std::uint8_t>(_buffer[i]);
      if (length >> 63) {
        fail("a frame's length has its top bit set");
        break;
      }
      header = 10;
    }
    if (control && (!fin || length > 125)) {
      fail("a control frame is fragmented or longer than 125 bytes");
      break;
    }
    if (!control && _message.size() + length > _max_message) {
      fail("a message is longer than " + std::to_string(_max_message) + " bytes");
      break;
    }
    if (_buffer.size() < header + length) break;

    std::string payload = _buffer.substr(header, static_cast<std::size_t>(length));
    _buffer.erase(0, header + static_cast<std::size_t>(length));

    if (opcode == 0x0 || opcode == 0x1 || opcode == 0x2) {
      if (opcode == 0x0 && !_in_message) {
        fail("a continuation frame arrived with no message begun");
        break;
      }
      if (opcode != 0x0 && _in_message) {
        fail("a new message began before the last one ended");
        break;
      }
      if (opcode != 0x0) {
        _message_is_text = opcode == 0x1;
        _in_message = true;
      }
      _message += payload;
      if (fin) {
        _in_message = false;
        if (_message_is_text && !valid_utf8(_message)) {
          fail("a text message is not UTF-8");
          break;
        }
        events.push_back({Event::Kind::message, std::move(_message)});
        _message.clear();
      }
    } else if (opcode == 0x8) {
      if (payload.size() == 1) {
        fail("a close frame has a one-byte body");
        break;
      }
      std::uint16_t code = 1005;
      if (payload.size() >= 2) code = static_cast<std::uint16_t>((static_cast<std::uint8_t>(payload[0]) << 8) | static_cast<std::uint8_t>(payload[1]));
      events.push_back({Event::Kind::close, payload.size() > 2 ? payload.substr(2) : std::string(), code});
      _failed = true;  // nothing follows a close
      _buffer.clear();
    } else if (opcode == 0x9) {
      events.push_back({Event::Kind::ping, std::move(payload)});
    } else {
      events.push_back({Event::Kind::pong, std::move(payload)});
    }
  }
  return events;
}

std::string with_content_length(std::string_view message) {
  auto end = message.find("\r\n\r\n");
  if (end == std::string_view::npos) return std::string(message);
  std::string_view head = message.substr(0, end);
  auto first = head.find("\r\n");
  std::string_view rest = first == std::string_view::npos ? std::string_view() : head.substr(first + 2);
  while (!rest.empty()) {
    auto next = rest.find("\r\n");
    std::string_view line = rest.substr(0, next);
    rest = next == std::string_view::npos ? std::string_view() : rest.substr(next + 2);
    auto colon = line.find(':');
    if (colon == std::string_view::npos || line.front() == ' ' || line.front() == '\t') continue;
    std::string_view name = trim(line.substr(0, colon));
    if (equal_ignoring_case(name, "Content-Length") || equal_ignoring_case(name, "l")) return std::string(message);
  }
  std::size_t body = message.size() - (end + 4);
  std::string out(message.substr(0, end + 2));
  out += "Content-Length: " + std::to_string(body) + "\r\n";
  out += message.substr(end + 2);
  return out;
}

// ---------------------------------------------------------------- transport

namespace {

class Connection;

struct Factory {
  pjsip_tpfactory base;
  pjsip_endpoint* endpoint;
  bool secure;
};

// The account's WebSocket server, and its one connection there. A client
// sends every request over that connection (RFC 7118 section 5), whatever
// the request's target says: a server's Contact names an address the client
// is not expected to reach, often not even the scheme it connected with.
struct Target {
  std::mutex mutex;
  bool configured = false;
  Uri uri;
  std::string ca_pem;
  Factory* factories[2] = {nullptr, nullptr};  // ws, wss
  Connection* current = nullptr;
};

Target& target() {
  static Target instance;
  return instance;
}

int registered_ws = PJSIP_TRANSPORT_UNSPECIFIED;
int registered_wss = PJSIP_TRANSPORT_UNSPECIFIED;
std::once_flag types_registered;

// What PJSIP sees: its transport, first, so a pjsip_transport* is this.
struct Link {
  pjsip_transport base;
  Connection* connection;
};

// A send of our own (the opening request, a ping, a pong, a close), with
// its frame kept until the socket is done with it.
struct OwnSend {
  pj_ioqueue_op_key_t key;
  bool busy = false;
  std::string data;
};

class Connection {
 public:
  static pj_status_t create(Factory* factory, pjsip_tpmgr* manager, const pj_sockaddr* remote, int remote_length, pjsip_tx_data* tdata, pjsip_transport** out);

 private:
  Connection() : _reader(PJSIP_MAX_PKT_LEN) {}

  static Connection* of(pjsip_transport* transport) { return reinterpret_cast<Link*>(transport)->connection; }
  pjsip_transport& base() { return _link.base; }

  pj_status_t connect(const pj_sockaddr* remote, int remote_length);
  pj_status_t send_bytes(pj_ioqueue_op_key_t* key, const void* data, pj_ssize_t* size);
  bool send_own(std::string data);
  pj_status_t transmit(pjsip_tx_data* tdata, pj_ssize_t* sent);
  void flush_pending();
  void fail_pending(pj_status_t status);
  bool verify_server();
  pj_status_t start_read();
  void report_state(pjsip_transport_state state, pj_status_t status);
  void init_shutdown(pj_status_t status);
  pj_status_t destroy(pj_status_t reason);
  void schedule_ping();

  bool on_connected(pj_status_t status);
  bool on_read(void* data, pj_size_t size, pj_status_t status);
  void on_sent(pj_ioqueue_op_key_t* key, pj_ssize_t sent);
  bool handle(std::string_view bytes);
  void deliver(const std::string& message);

  static pj_status_t on_send_msg(pjsip_transport* transport, pjsip_tx_data* tdata, const pj_sockaddr_t* remote, int remote_length, void* token,
                                 pjsip_transport_callback callback);
  static pj_status_t on_shutdown(pjsip_transport* transport);
  static pj_status_t on_destroy(pjsip_transport* transport);
  static void on_group_destroyed(void* data);
  static void on_ping_timer(pj_timer_heap_t*, pj_timer_entry* entry);

  static pj_bool_t on_ssl_connect(pj_ssl_sock_t* socket, pj_status_t status);
  static pj_bool_t on_ssl_read(pj_ssl_sock_t* socket, void* data, pj_size_t size, pj_status_t status, pj_size_t* remainder);
  static pj_bool_t on_ssl_sent(pj_ssl_sock_t* socket, pj_ioqueue_op_key_t* key, pj_ssize_t sent);
  static pj_bool_t on_plain_connect(pj_activesock_t* socket, pj_status_t status);
  static pj_bool_t on_plain_read(pj_activesock_t* socket, void* data, pj_size_t size, pj_status_t status, pj_size_t* remainder);
  static pj_bool_t on_plain_sent(pj_activesock_t* socket, pj_ioqueue_op_key_t* key, pj_ssize_t sent);

  Link _link{};
  Factory* _factory = nullptr;
  pj_grp_lock_t* _group = nullptr;
  pj_ssl_sock_t* _ssl = nullptr;
  pj_activesock_t* _plain = nullptr;
  pj_sock_t _plain_fd = PJ_INVALID_SOCKET;

  Uri _uri;  // host, port and path asked for
  std::string _ca_pem;
  std::string _key;
  bool _registered = false;
  bool _open = false;  // the opening handshake is done
  bool _closing = false;
  bool _close_sent = false;
  pj_status_t _close_reason = PJ_SUCCESS;
  std::deque<pjsip_tx_data*> _pending;  // sent before the connection opened; under base().lock

  std::string _response;  // the opening handshake's answer, as it arrives
  Reader _reader;
  pjsip_rx_data _rdata{};
  std::array<char, 4096> _read_buffer{};
  std::array<OwnSend, 4> _own{};
  pj_timer_entry _ping_timer{};
};

pj_status_t Connection::create(Factory* factory, pjsip_tpmgr* manager, const pj_sockaddr* remote, int remote_length, pjsip_tx_data* tdata,
                               pjsip_transport** out) {
  PJ_ASSERT_RETURN(remote->addr.sa_family == pj_AF_INET() || remote->addr.sa_family == pj_AF_INET6(), PJ_EINVAL);

  char printed[PJ_INET6_ADDRSTRLEN + 10];
  Uri uri;
  std::string ca_pem;
  bool to_target = false;
  {
    Target& configured = target();
    std::lock_guard lock(configured.mutex);
    if (configured.current) {
      pjsip_transport& open = configured.current->base();
      if (!open.is_shutdown && !open.is_destroying) {
        *out = &open;  // the transport manager takes its reference
        return PJ_SUCCESS;
      }
    }
    if (configured.configured) {
      to_target = true;
      uri = configured.uri;
      ca_pem = configured.ca_pem;
      if (Factory* own = configured.factories[uri.secure ? 1 : 0]) factory = own;
    }
  }

  // A new connection goes to the account's WebSocket server; with none
  // configured, to the address asked for.
  pj_sockaddr address;
  int address_length = remote_length;
  if (to_target) {
    pj_str_t host = pj_str(const_cast<char*>(uri.host.c_str()));
    pj_addrinfo found;
    unsigned count = 1;
    pj_status_t resolved = pj_getaddrinfo(pj_AF_INET(), &host, &count, &found);
    if (resolved != PJ_SUCCESS || count == 0) return resolved != PJ_SUCCESS ? resolved : PJ_ERESOLVE;
    pj_sockaddr_cp(&address, &found.ai_addr);
    pj_sockaddr_set_port(&address, static_cast<pj_uint16_t>(uri.port));
    address_length = pj_sockaddr_get_len(&address);
  } else {
    pj_sockaddr_cp(&address, remote);
    uri.secure = factory->secure;
    uri.host = tdata && tdata->dest_info.name.slen ? std::string(tdata->dest_info.name.ptr, static_cast<std::size_t>(tdata->dest_info.name.slen))
                                                   : std::string(pj_sockaddr_print(remote, printed, sizeof(printed), 0));
    uri.port = pj_sockaddr_get_port(remote);
    uri.path = "/";
  }
  remote = &address;
  remote_length = address_length;
  std::string name = uri.host;
  int port = uri.port;

  auto* connection = new Connection;
  connection->_factory = factory;
  connection->_uri = uri;
  connection->_ca_pem = ca_pem;
  connection->_key = new_key();
  connection->_link.connection = connection;
  for (OwnSend& own : connection->_own) pj_ioqueue_op_key_init(&own.key, sizeof(own.key));

  pjsip_transport& base = connection->base();
  base.pool = pjsip_endpt_create_pool(factory->endpoint, "ws", 512, 512);
  if (!base.pool) {
    delete connection;
    return PJ_ENOMEM;
  }
  pj_ansi_snprintf(base.obj_name, PJ_MAX_OBJ_NAME, factory->secure ? "wssc%p" : "wsc%p", static_cast<void*>(connection));
  pj_status_t status = pj_atomic_create(base.pool, 0, &base.ref_cnt);
  if (status == PJ_SUCCESS) status = pj_lock_create_recursive_mutex(base.pool, "ws", &base.lock);
  if (status == PJ_SUCCESS) status = pj_grp_lock_create(base.pool, nullptr, &connection->_group);
  if (status != PJ_SUCCESS) {
    on_group_destroyed(connection);
    return status;
  }

  base.key.type = factory->base.type;
  pj_sockaddr_cp(&base.key.rem_addr, remote);
  base.type_name = const_cast<char*>(pjsip_transport_get_type_name(factory->base.type));
  base.flag = pjsip_transport_get_flag_from_type(factory->base.type);
  base.info = static_cast<char*>(pj_pool_alloc(base.pool, 96));
  pj_ansi_snprintf(base.info, 96, "%s to %s", base.type_name, pj_sockaddr_print(remote, printed, sizeof(printed), 3));
  base.addr_len = remote_length;
  pj_sockaddr_init(remote->addr.sa_family, &base.local_addr, nullptr, 0);
  base.local_name.host = pj_str(const_cast<char*>(remote->addr.sa_family == pj_AF_INET6() ? "::" : "0.0.0.0"));
  base.local_name.port = 0;
  pj_strdup2(base.pool, &base.remote_name.host, name.c_str());
  base.remote_name.port = port;
  base.dir = PJSIP_TP_DIR_OUTGOING;
  base.endpt = factory->endpoint;
  base.tpmgr = manager;
  base.factory = &factory->base;
  base.send_msg = &on_send_msg;
  base.do_shutdown = &on_shutdown;
  base.destroy = &on_destroy;

  base.grp_lock = connection->_group;
  pj_grp_lock_add_ref(connection->_group);
  pj_grp_lock_add_handler(connection->_group, base.pool, connection, &on_group_destroyed);
  pj_timer_entry_init(&connection->_ping_timer, 0, connection, &on_ping_timer);

  status = pjsip_transport_register(manager, &base);
  if (status != PJ_SUCCESS) {
    connection->destroy(status);
    return status;
  }
  connection->_registered = true;

  status = connection->connect(remote, remote_length);
  if (status != PJ_SUCCESS && status != PJ_EPENDING) {
    connection->destroy(status);
    return status;
  }
  PJ_LOG(4, (base.obj_name, "%s connecting to %s:%d%s", base.type_name, name.c_str(), port, connection->_uri.path.c_str()));
  if (to_target) {
    Target& configured = target();
    std::lock_guard lock(configured.mutex);
    configured.current = connection;
  }
  *out = &base;
  return PJ_SUCCESS;
}

pj_status_t Connection::connect(const pj_sockaddr* remote, int remote_length) {
  pjsip_transport& base = this->base();
  pj_ioqueue_t* ioqueue = pjsip_endpt_get_ioqueue(_factory->endpoint);
  pj_status_t status;
  if (_uri.secure) {
    pj_ssl_sock_param param;
    pj_ssl_sock_param_default(&param);
    param.sock_af = remote->addr.sa_family;
    param.cb.on_connect_complete = &on_ssl_connect;
    param.cb.on_data_read = &on_ssl_read;
    param.cb.on_data_sent = &on_ssl_sent;
    param.async_cnt = 1;
    param.ioqueue = ioqueue;
    param.timer_heap = pjsip_endpt_get_timer_heap(_factory->endpoint);
    param.server_name = pj_str(const_cast<char*>(_uri.host.c_str()));
    param.user_data = this;
    param.verify_peer = PJ_FALSE;  // checked here, as PJSIP's TLS transport does
    param.grp_lock = _group;
    if (param.send_buffer_size < PJSIP_MAX_PKT_LEN + 14) param.send_buffer_size = PJSIP_MAX_PKT_LEN + 14;
    if (param.read_buffer_size < PJSIP_MAX_PKT_LEN + 14) param.read_buffer_size = PJSIP_MAX_PKT_LEN + 14;
    status = pj_ssl_sock_create(base.pool, &param, &_ssl);
    if (status != PJ_SUCCESS) return status;
    if (!_ca_pem.empty()) {
      pj_ssl_cert_t* cert = nullptr;
      pj_str_t ca = pj_str(const_cast<char*>(_ca_pem.c_str()));
      pj_str_t none = {nullptr, 0};
      status = pj_ssl_cert_load_from_buffer(base.pool, &ca, &none, &none, &none, &cert);
      if (status == PJ_SUCCESS) status = pj_ssl_sock_set_certificate(_ssl, base.pool, cert);
      if (status != PJ_SUCCESS) return status;
    }
    pj_sockaddr local;
    pj_sockaddr_init(remote->addr.sa_family, &local, nullptr, 0);
    status = pj_ssl_sock_start_connect(_ssl, base.pool, &local, remote, remote_length);
  } else {
    status = pj_sock_socket(remote->addr.sa_family, pj_SOCK_STREAM(), 0, &_plain_fd);
    if (status != PJ_SUCCESS) return status;
    pj_activesock_cfg config;
    pj_activesock_cfg_default(&config);
    config.grp_lock = _group;
    pj_activesock_cb callbacks{};
    callbacks.on_connect_complete = &on_plain_connect;
    callbacks.on_data_read = &on_plain_read;
    callbacks.on_data_sent = &on_plain_sent;
    status = pj_activesock_create(base.pool, _plain_fd, pj_SOCK_STREAM(), &config, ioqueue, &callbacks, this, &_plain);
    if (status != PJ_SUCCESS) {
      pj_sock_close(_plain_fd);
      _plain_fd = PJ_INVALID_SOCKET;
      return status;
    }
    status = pj_activesock_start_connect(_plain, base.pool, remote, remote_length);
  }
  if (status == PJ_SUCCESS) on_connected(PJ_SUCCESS);
  return status;
}

pj_status_t Connection::send_bytes(pj_ioqueue_op_key_t* key, const void* data, pj_ssize_t* size) {
  if (_ssl) return pj_ssl_sock_send(_ssl, key, data, size, 0);
  if (_plain) return pj_activesock_send(_plain, key, data, size, 0);
  return PJ_EINVALIDOP;
}

// A frame of our own, sent from a free slot; false when none is free (a
// ping or pong can wait for the next).
bool Connection::send_own(std::string data) {
  pj_lock_acquire(base().lock);
  OwnSend* slot = nullptr;
  for (OwnSend& own : _own) {
    if (!own.busy) {
      slot = &own;
      break;
    }
  }
  if (!slot) {
    pj_lock_release(base().lock);
    return false;
  }
  slot->busy = true;
  slot->data = std::move(data);
  pj_ssize_t size = static_cast<pj_ssize_t>(slot->data.size());
  pj_status_t status = send_bytes(&slot->key, slot->data.data(), &size);
  if (status != PJ_EPENDING) slot->busy = false;
  pj_lock_release(base().lock);
  if (status != PJ_SUCCESS && status != PJ_EPENDING) {
    init_shutdown(status);
    return false;
  }
  return true;
}

// One SIP message as one text frame (RFC 7118 section 5), kept in the
// message's own pool until the socket is done with it.
pj_status_t Connection::transmit(pjsip_tx_data* tdata, pj_ssize_t* sent) {
  std::string frame = encode_frame(Opcode::text, std::string_view(tdata->buf.start, static_cast<std::size_t>(tdata->buf.cur - tdata->buf.start)));
  auto* copy = static_cast<char*>(pj_pool_alloc(tdata->pool, frame.size()));
  std::memcpy(copy, frame.data(), frame.size());
  *sent = static_cast<pj_ssize_t>(frame.size());
  return send_bytes(reinterpret_cast<pj_ioqueue_op_key_t*>(&tdata->op_key), copy, sent);
}

void Connection::flush_pending() {
  std::deque<pjsip_tx_data*> pending;
  pj_lock_acquire(base().lock);
  pending.swap(_pending);
  pj_lock_release(base().lock);
  for (pjsip_tx_data* tdata : pending) {
    pj_ssize_t sent = 0;
    pj_status_t status = transmit(tdata, &sent);
    if (status != PJ_EPENDING) on_sent(reinterpret_cast<pj_ioqueue_op_key_t*>(&tdata->op_key), status == PJ_SUCCESS ? sent : -status);
  }
}

void Connection::fail_pending(pj_status_t status) {
  std::deque<pjsip_tx_data*> pending;
  pj_lock_acquire(base().lock);
  pending.swap(_pending);
  pj_lock_release(base().lock);
  for (pjsip_tx_data* tdata : pending) on_sent(reinterpret_cast<pj_ioqueue_op_key_t*>(&tdata->op_key), -(status ? status : PJ_ECANCELLED));
}

// The server's certificate chains to the trusted CA and names the host
// asked for: its subjectAltName entries, else its common name, as PJSIP's
// TLS transport checks (RFC 5922 section 7.2).
bool Connection::verify_server() {
  pj_ssl_sock_info info;
  if (pj_ssl_sock_get_info(_ssl, &info) != PJ_SUCCESS || !info.remote_cert_info || !info.remote_cert_info->version) return false;
  pj_ssl_cert_info* cert = info.remote_cert_info;
  pj_str_t name = pj_str(const_cast<char*>(_uri.host.c_str()));
  bool matched = false;
  for (unsigned i = 0; i < cert->subj_alt_name.cnt && !matched; ++i) {
    pj_str_t* entry = &cert->subj_alt_name.entry[i].name;
    switch (cert->subj_alt_name.entry[i].type) {
      case PJ_SSL_CERT_NAME_DNS:
      case PJ_SSL_CERT_NAME_IP:
        matched = pj_stricmp(&name, entry) == 0;
        break;
      case PJ_SSL_CERT_NAME_URI:
        if (pj_strnicmp2(entry, "sip:", 4) == 0 || pj_strnicmp2(entry, "sips:", 5) == 0) {
          char* host = pj_strchr(entry, ':') + 1;
          pj_str_t host_part;
          pj_strset(&host_part, host, entry->slen - (host - entry->ptr));
          matched = pj_stricmp(&name, &host_part) == 0;
        }
        break;
      default:
        break;
    }
  }
  if (!matched) matched = pj_stricmp(&name, &cert->subject.cn) == 0;
  if (!matched) info.verify_status |= PJ_SSL_CERT_EIDENTITY_NOT_MATCH;
  if (info.verify_status != PJ_SSL_CERT_ESUCCESS) {
    PJ_LOG(2, (base().obj_name, "WSS server %s failed verification (status 0x%x)", _uri.host.c_str(), info.verify_status));
    return false;
  }
  return true;
}

pj_status_t Connection::start_read() {
  pjsip_transport& base = this->base();
  _rdata.tp_info.pool = pjsip_endpt_create_pool(base.endpt, "rtd%p", PJSIP_POOL_RDATA_LEN, PJSIP_POOL_RDATA_INC);
  if (!_rdata.tp_info.pool) return PJ_ENOMEM;
  _rdata.tp_info.transport = &base;
  _rdata.tp_info.tp_data = this;
  _rdata.tp_info.op_key.rdata = &_rdata;
  pj_ioqueue_op_key_init(&_rdata.tp_info.op_key.op_key, sizeof(pj_ioqueue_op_key_t));
  _rdata.pkt_info.src_addr = base.key.rem_addr;
  _rdata.pkt_info.src_addr_len = sizeof(_rdata.pkt_info.src_addr);
  pj_sockaddr_print(&base.key.rem_addr, _rdata.pkt_info.src_name, sizeof(_rdata.pkt_info.src_name), 0);
  _rdata.pkt_info.src_port = pj_sockaddr_get_port(&base.key.rem_addr);

  void* buffers[1] = {_read_buffer.data()};
  pj_status_t status = _ssl ? pj_ssl_sock_start_read2(_ssl, base.pool, static_cast<unsigned>(_read_buffer.size()), buffers, 0)
                            : pj_activesock_start_read2(_plain, base.pool, static_cast<unsigned>(_read_buffer.size()), buffers, 0);
  return status == PJ_EPENDING ? PJ_SUCCESS : status;
}

void Connection::report_state(pjsip_transport_state state, pj_status_t status) {
  pjsip_tp_state_callback callback = pjsip_tpmgr_get_state_cb(base().tpmgr);
  if (!callback) return;
  pjsip_transport_state_info info;
  pj_bzero(&info, sizeof(info));
  info.status = status;
  callback(&base(), state, &info);
}

// As PJSIP's TCP transport: tell the application the connection is gone,
// then let the transport manager shut it down once nothing holds it.
void Connection::init_shutdown(pj_status_t status) {
  pjsip_transport& base = this->base();
  if (_close_reason == PJ_SUCCESS) _close_reason = status;
  if (base.is_shutdown || base.is_destroying) return;
  pjsip_transport_add_ref(&base);
  report_state(PJSIP_TP_STATE_DISCONNECTED, _close_reason);
  if (!base.is_shutdown && !base.is_destroying) pjsip_transport_shutdown(&base);
  pjsip_transport_dec_ref(&base);
}

pj_status_t Connection::destroy(pj_status_t reason) {
  pjsip_transport& base = this->base();
  if (_close_reason == PJ_SUCCESS) _close_reason = reason;
  if (_registered) {
    _registered = false;
    pjsip_transport_destroy(&base);  // calls back into on_destroy, and so here
    return PJ_SUCCESS;
  }
  _closing = true;
  {
    Target& configured = target();
    std::lock_guard lock(configured.mutex);
    if (configured.current == this) configured.current = nullptr;
  }
  if (_ping_timer.id) {
    pjsip_endpt_cancel_timer(base.endpt, &_ping_timer);
    _ping_timer.id = PJ_FALSE;
  }
  fail_pending(_close_reason ? _close_reason : PJ_ECANCELLED);
  if (_ssl) {
    pj_ssl_sock_close(_ssl);
    _ssl = nullptr;
  }
  if (_plain) {
    pj_activesock_close(_plain);  // closes the socket too
    _plain = nullptr;
    _plain_fd = PJ_INVALID_SOCKET;
  } else if (_plain_fd != PJ_INVALID_SOCKET) {
    pj_sock_close(_plain_fd);
    _plain_fd = PJ_INVALID_SOCKET;
  }
  if (_group) {
    pj_grp_lock_t* group = _group;
    _group = nullptr;
    pj_grp_lock_dec_ref(group);  // this may be gone after
  }
  return PJ_SUCCESS;
}

void Connection::schedule_ping() {
  long interval = pjsip_cfg()->tcp.keep_alive_interval;
  if (interval <= 0 || _closing) return;
  pj_time_val delay = {interval, 0};
  pjsip_endpt_schedule_timer_w_grp_lock(base().endpt, &_ping_timer, &delay, PJ_TRUE, _group);
}

bool Connection::on_connected(pj_status_t status) {
  pjsip_transport& base = this->base();
  if ((base.is_shutdown || base.is_destroying) && status == PJ_SUCCESS) status = PJ_ECANCELLED;
  if (status == PJ_SUCCESS && _ssl && !verify_server()) {
    _close_reason = PJSIP_TLS_ECERTVERIF;
    status = PJSIP_TLS_ECERTVERIF;
  }
  if (status == PJ_SUCCESS) {
    pj_sockaddr local;
    int length = sizeof(local);
    pj_status_t found = PJ_EINVALIDOP;
    if (_ssl) {
      pj_ssl_sock_info info;
      if (pj_ssl_sock_get_info(_ssl, &info) == PJ_SUCCESS) {
        pj_sockaddr_cp(&local, &info.local_addr);
        found = PJ_SUCCESS;
      }
    } else {
      found = pj_sock_getsockname(_plain_fd, &local, &length);
    }
    if (found == PJ_SUCCESS && local.addr.sa_family == base.local_addr.addr.sa_family) {
      pj_sockaddr_cp(&base.local_addr, &local);
      base.local_name.host.ptr = static_cast<char*>(pj_pool_alloc(base.pool, PJ_INET6_ADDRSTRLEN + 4));
      pj_sockaddr_print(&local, base.local_name.host.ptr, PJ_INET6_ADDRSTRLEN + 4, 0);
      base.local_name.host.slen = static_cast<pj_ssize_t>(std::strlen(base.local_name.host.ptr));
      base.local_name.port = pj_sockaddr_get_port(&local);
    }
    status = start_read();
  }
  if (status == PJ_SUCCESS && !send_own(opening_request(_uri, _key))) status = PJ_EUNKNOWN;
  if (status != PJ_SUCCESS) {
    PJ_PERROR(3, (base.obj_name, status, "%s connection to %s failed", base.type_name, _uri.host.c_str()));
    fail_pending(status);
    init_shutdown(status);
    return false;
  }
  return true;
}

bool Connection::on_read(void* data, pj_size_t size, pj_status_t status) {
  if (_closing) return false;
  if (status != PJ_SUCCESS) {
    PJ_LOG(4, (base().obj_name, "%s connection closed", base().type_name));
    if (!_open) fail_pending(status);
    init_shutdown(status);
    return false;
  }
  std::string_view bytes(static_cast<const char*>(data), size);
  if (_open) return handle(bytes);

  _response.append(bytes);
  Opening opening = check_opening(_response, _key);
  if (opening.outcome == Opening::Outcome::incomplete) return true;
  if (opening.outcome == Opening::Outcome::refused) {
    PJ_LOG(2, (base().obj_name, "%s handshake with %s refused: %s", base().type_name, _uri.host.c_str(), opening.reason.c_str()));
    fail_pending(PJSIP_ETPNOTAVAIL);
    init_shutdown(PJSIP_ETPNOTAVAIL);
    return false;
  }
  std::string rest = _response.substr(opening.length);
  _response.clear();
  pj_lock_acquire(base().lock);
  _open = true;
  pj_lock_release(base().lock);
  PJ_LOG(4, (base().obj_name, "%s connected to %s:%d%s", base().type_name, _uri.host.c_str(), _uri.port, _uri.path.c_str()));
  report_state(PJSIP_TP_STATE_CONNECTED, PJ_SUCCESS);
  schedule_ping();
  flush_pending();
  return rest.empty() || handle(rest);
}

bool Connection::handle(std::string_view bytes) {
  for (Event& event : _reader.feed(bytes)) {
    switch (event.kind) {
      case Event::Kind::message:
        deliver(event.data);
        break;
      case Event::Kind::ping:
        send_own(encode_frame(Opcode::pong, event.data));
        break;
      case Event::Kind::pong:
        break;
      case Event::Kind::close: {
        // Echo the close (RFC 6455 section 5.5.1), then let the server end
        // the TCP connection.
        if (!_close_sent) {
          _close_sent = true;
          std::string body;
          if (event.code != 1005) {
            body += static_cast<char>(event.code >> 8);
            body += static_cast<char>(event.code & 0xFF);
          }
          send_own(encode_frame(Opcode::close, body));
        }
        PJ_LOG(4, (base().obj_name, "%s closed by the server (%u)", base().type_name, event.code));
        init_shutdown(PJ_EEOF);
        return false;
      }
      case Event::Kind::error: {
        PJ_LOG(2, (base().obj_name, "%s protocol error from %s: %s", base().type_name, _uri.host.c_str(), event.data.c_str()));
        if (!_close_sent) {
          _close_sent = true;
          send_own(encode_frame(Opcode::close, std::string("\x03\xEA", 2)));  // 1002, protocol error
        }
        init_shutdown(PJSIP_EINVALIDMSG);
        return false;
      }
    }
  }
  return true;
}

void Connection::deliver(const std::string& message) {
  std::string sip = with_content_length(message);
  if (sip.size() >= sizeof(_rdata.pkt_info.packet)) {
    PJ_LOG(2, (base().obj_name, "dropped a %zu-byte SIP message, past the %zu PJSIP takes", sip.size(), sizeof(_rdata.pkt_info.packet) - 1));
    return;
  }
  std::memcpy(_rdata.pkt_info.packet, sip.data(), sip.size());
  _rdata.pkt_info.packet[sip.size()] = '\0';
  _rdata.pkt_info.len = static_cast<pj_ssize_t>(sip.size());
  _rdata.pkt_info.zero = 0;
  pj_gettimeofday(&_rdata.pkt_info.timestamp);
  pjsip_tpmgr_receive_packet(base().tpmgr, &_rdata);
  pj_pool_reset(_rdata.tp_info.pool);
}

void Connection::on_sent(pj_ioqueue_op_key_t* key, pj_ssize_t sent) {
  for (OwnSend& own : _own) {
    if (key == &own.key) {
      pj_lock_acquire(base().lock);
      own.busy = false;
      pj_lock_release(base().lock);
      if (sent <= 0) init_shutdown(sent == 0 ? PJ_RETURN_OS_ERROR(OSERR_ENOTCONN) : static_cast<pj_status_t>(-sent));
      return;
    }
  }
  auto* op = reinterpret_cast<pjsip_tx_data_op_key*>(key);
  op->tdata = nullptr;
  if (op->callback) {
    if (sent == 0) sent = -PJ_RETURN_OS_ERROR(OSERR_ENOTCONN);
    op->callback(&base(), op->token, sent);
  }
  if (sent <= 0) init_shutdown(static_cast<pj_status_t>(-sent));
}

pj_status_t Connection::on_send_msg(pjsip_transport* transport, pjsip_tx_data* tdata, const pj_sockaddr_t*, int, void* token,
                                    pjsip_transport_callback callback) {
  Connection* connection = of(transport);
  PJ_ASSERT_RETURN(tdata->op_key.tdata == nullptr, PJSIP_EPENDINGTX);
  tdata->op_key.tdata = tdata;
  tdata->op_key.token = token;
  tdata->op_key.callback = callback;

  pj_lock_acquire(transport->lock);
  if (!connection->_open) {
    connection->_pending.push_back(tdata);
    pj_lock_release(transport->lock);
    return PJ_EPENDING;
  }
  pj_lock_release(transport->lock);

  pj_ssize_t sent = 0;
  pj_status_t status = connection->transmit(tdata, &sent);
  if (status != PJ_EPENDING) {
    tdata->op_key.tdata = nullptr;
    if (status == PJ_SUCCESS && sent <= 0) status = PJ_RETURN_OS_ERROR(OSERR_ENOTCONN);
    if (status != PJ_SUCCESS) connection->init_shutdown(status);
  }
  return status;
}

pj_status_t Connection::on_shutdown(pjsip_transport* transport) {
  Connection* connection = of(transport);
  if (connection->_ping_timer.id) {
    pjsip_endpt_cancel_timer(transport->endpt, &connection->_ping_timer);
    connection->_ping_timer.id = PJ_FALSE;
  }
  // A clean close for the server (1000, normal closure), if it is still
  // there to read it.
  if (connection->_open && !connection->_close_sent) {
    connection->_close_sent = true;
    connection->send_own(encode_frame(Opcode::close, std::string("\x03\xE8", 2)));
  }
  return PJ_SUCCESS;
}

pj_status_t Connection::on_destroy(pjsip_transport* transport) {
  Connection* connection = of(transport);
  connection->_registered = false;
  return connection->destroy(connection->_close_reason);
}

void Connection::on_group_destroyed(void* data) {
  auto* connection = static_cast<Connection*>(data);
  pjsip_transport& base = connection->base();
  {
    Target& configured = target();
    std::lock_guard lock(configured.mutex);
    if (configured.current == connection) configured.current = nullptr;
  }
  if (connection->_rdata.tp_info.pool) pj_pool_release(connection->_rdata.tp_info.pool);
  if (base.lock) pj_lock_destroy(base.lock);
  if (base.ref_cnt) pj_atomic_destroy(base.ref_cnt);
  if (base.pool) pj_pool_release(base.pool);
  delete connection;
}

void Connection::on_ping_timer(pj_timer_heap_t*, pj_timer_entry* entry) {
  auto* connection = static_cast<Connection*>(entry->user_data);
  entry->id = PJ_FALSE;
  if (connection->_closing || !connection->_open) return;
  connection->send_own(encode_frame(Opcode::ping, ""));
  connection->schedule_ping();
}

pj_bool_t Connection::on_ssl_connect(pj_ssl_sock_t* socket, pj_status_t status) {
  return static_cast<Connection*>(pj_ssl_sock_get_user_data(socket))->on_connected(status) ? PJ_TRUE : PJ_FALSE;
}

pj_bool_t Connection::on_ssl_read(pj_ssl_sock_t* socket, void* data, pj_size_t size, pj_status_t status, pj_size_t* remainder) {
  *remainder = 0;
  return static_cast<Connection*>(pj_ssl_sock_get_user_data(socket))->on_read(data, size, status) ? PJ_TRUE : PJ_FALSE;
}

pj_bool_t Connection::on_ssl_sent(pj_ssl_sock_t* socket, pj_ioqueue_op_key_t* key, pj_ssize_t sent) {
  static_cast<Connection*>(pj_ssl_sock_get_user_data(socket))->on_sent(key, sent);
  return sent > 0 ? PJ_TRUE : PJ_FALSE;
}

pj_bool_t Connection::on_plain_connect(pj_activesock_t* socket, pj_status_t status) {
  return static_cast<Connection*>(pj_activesock_get_user_data(socket))->on_connected(status) ? PJ_TRUE : PJ_FALSE;
}

pj_bool_t Connection::on_plain_read(pj_activesock_t* socket, void* data, pj_size_t size, pj_status_t status, pj_size_t* remainder) {
  *remainder = 0;
  return static_cast<Connection*>(pj_activesock_get_user_data(socket))->on_read(data, size, status) ? PJ_TRUE : PJ_FALSE;
}

pj_bool_t Connection::on_plain_sent(pj_activesock_t* socket, pj_ioqueue_op_key_t* key, pj_ssize_t sent) {
  static_cast<Connection*>(pj_activesock_get_user_data(socket))->on_sent(key, sent);
  return sent > 0 ? PJ_TRUE : PJ_FALSE;
}

pj_status_t factory_create(pjsip_tpfactory* factory, pjsip_tpmgr* manager, pjsip_endpoint*, const pj_sockaddr* remote, int remote_length, pjsip_tx_data* tdata,
                           pjsip_transport** out) {
  return Connection::create(reinterpret_cast<Factory*>(factory), manager, remote, remote_length, tdata, out);
}

pj_status_t factory_destroy(pjsip_tpfactory* factory) {
  {
    Target& configured = target();
    std::lock_guard lock(configured.mutex);
    for (Factory*& own : configured.factories)
      if (own == reinterpret_cast<Factory*>(factory)) own = nullptr;
  }
  pj_lock_destroy(factory->lock);
  pj_pool_release(factory->pool);
  return PJ_SUCCESS;
}

void add_factory(pjsip_endpoint* endpoint, bool secure) {
  pj_pool_t* pool = pjsip_endpt_create_pool(endpoint, secure ? "wssf" : "wsf", 512, 512);
  if (!pool) throw std::runtime_error("no memory for the WebSocket transport");
  auto* factory = PJ_POOL_ZALLOC_T(pool, Factory);
  factory->endpoint = endpoint;
  factory->secure = secure;
  pjsip_tpfactory& base = factory->base;
  base.pool = pool;
  pj_ansi_snprintf(base.obj_name, PJ_MAX_OBJ_NAME, "%s", secure ? "wssf" : "wsf");
  if (pj_lock_create_recursive_mutex(pool, base.obj_name, &base.lock) != PJ_SUCCESS) {
    pj_pool_release(pool);
    throw std::runtime_error("no lock for the WebSocket transport");
  }
  base.type = secure ? wss_type() : ws_type();
  base.type_name = const_cast<char*>(pjsip_transport_get_type_name(base.type));
  base.flag = pjsip_transport_get_flag_from_type(base.type);
  base.info = const_cast<char*>(secure ? "SIP over secure WebSocket (RFC 7118)" : "SIP over WebSocket (RFC 7118)");
  pj_sockaddr_init(pj_AF_INET(), &base.local_addr, nullptr, 0);
  // The address a Contact or Via names before a connection exists: this
  // host's own. A connection's own local address replaces it.
  pj_sockaddr host;
  if (pj_gethostip(pj_AF_INET(), &host) == PJ_SUCCESS) {
    base.addr_name.host.ptr = static_cast<char*>(pj_pool_alloc(pool, PJ_INET6_ADDRSTRLEN));
    pj_sockaddr_print(&host, base.addr_name.host.ptr, PJ_INET6_ADDRSTRLEN, 0);
    base.addr_name.host.slen = static_cast<pj_ssize_t>(std::strlen(base.addr_name.host.ptr));
  } else {
    base.addr_name.host = pj_str(const_cast<char*>("127.0.0.1"));
  }
  base.addr_name.port = pjsip_transport_get_default_port_for_type(base.type);
  base.create_transport2 = &factory_create;
  base.destroy = &factory_destroy;
  if (pjsip_tpmgr_register_tpfactory(pjsip_endpt_get_tpmgr(endpoint), &base) != PJ_SUCCESS) {
    factory_destroy(&base);
    throw std::runtime_error("PJSIP refused the WebSocket transport");
  }
  Target& configured = target();
  std::lock_guard lock(configured.mutex);
  configured.factories[secure ? 1 : 0] = factory;
}

}  // namespace

pjsip_transport_type_e ws_type() { return static_cast<pjsip_transport_type_e>(registered_ws); }
pjsip_transport_type_e wss_type() { return static_cast<pjsip_transport_type_e>(registered_wss); }

void register_transports(pjsip_endpoint* endpoint) {
  std::call_once(types_registered, [] {
    pjsip_transport_register_type(PJSIP_TRANSPORT_RELIABLE, "WS", 80, &registered_ws);
    pjsip_transport_register_type(PJSIP_TRANSPORT_RELIABLE | PJSIP_TRANSPORT_SECURE, "WSS", 443, &registered_wss);
  });
  if (registered_ws == PJSIP_TRANSPORT_UNSPECIFIED || registered_wss == PJSIP_TRANSPORT_UNSPECIFIED) {
    throw std::runtime_error("PJSIP refused the WebSocket transport types");
  }
  add_factory(endpoint, false);
  add_factory(endpoint, true);
  PJ_LOG(4, (kThisFile, "SIP over WebSocket ready"));
}

void set_target(const Uri& uri, const std::string& ca_pem) {
  Target& configured = target();
  std::lock_guard lock(configured.mutex);
  configured.configured = true;
  configured.uri = uri;
  configured.ca_pem = ca_pem;
  // A new account never inherits the last one's connection, which was
  // verified under whatever that account trusted.
  configured.current = nullptr;
}

}  // namespace athenaphone::engine::websocket
