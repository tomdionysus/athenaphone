//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The UA lifecycle and registration: the UA is configured from the account
// (RFC 3261 section 10), the transport and its default port follow the
// account's transport (RFC 3261 sections 18 and 19.1.2), registration state
// follows the UA's events, a refused REGISTER is not repeated, stop() ends
// live calls and waits for the transport to close, and a hot reload shuts
// the previous client down.

import type { SipAccount } from '../src/types';

jest.mock('jssip', () => {
  const { EventEmitter: Emitter } = require('node:events');

  class RTCSession extends Emitter {
    ended = false;
    connection: unknown = undefined;
    remote_identity = {
      uri: { toString: () => 'sip:3003@example.com' },
      display_name: 'Example Caller',
    };
    terminate = jest.fn((_options?: unknown) => {
      this.ended = true;
    });
    isEnded(): boolean {
      return this.ended;
    }
  }

  class UA extends Emitter {
    static instances: UA[] = [];
    config: Record<string, unknown>;
    stopped = false;
    connected = true;
    register = jest.fn();
    unregister = jest.fn();
    call = jest.fn(() => new RTCSession());

    constructor(config: Record<string, unknown>) {
      super();
      this.config = config;
      UA.instances.push(this);
    }

    start(): void {}

    stop(): void {
      this.stopped = true;
      this.emit('disconnected', { error: false });
    }

    isConnected(): boolean {
      return this.connected && !this.stopped;
    }
  }

  const WebSocketInterface = jest.fn();

  return { UA, RTCSession, WebSocketInterface };
});

jest.mock('../src/sip/transports/UdpTransport', () => ({
  UdpTransport: jest.fn(),
}));
jest.mock('../src/sip/transports/StreamTransport', () => ({
  StreamTransport: jest.fn(),
}));
jest.mock('../src/sip/SipTrace', () => ({
  sipTrace: {
    traceSocket: jest.fn((socket: unknown) => socket),
    watchPeerConnection: jest.fn(() => () => undefined),
  },
}));

interface FakeSession {
  ended: boolean;
  terminate: jest.Mock;
  emit(event: string, data?: unknown): boolean;
}

interface FakeUa {
  config: Record<string, unknown>;
  stopped: boolean;
  connected: boolean;
  register: jest.Mock;
  unregister: jest.Mock;
  stop: () => void;
  emit(event: string, data?: unknown): boolean;
}

const jssip = jest.requireMock('jssip') as {
  UA: { instances: FakeUa[] };
  RTCSession: new () => FakeSession;
  WebSocketInterface: jest.Mock;
};

import { SipClient } from '../src/sip/SipClient';
import { sipTrace } from '../src/sip/SipTrace';
import { StreamTransport } from '../src/sip/transports/StreamTransport';
import { UdpTransport } from '../src/sip/transports/UdpTransport';
import type { Call, RegistrationStatus } from '../src/types';

const account: SipAccount = {
  id: 'fixture',
  name: 'Fixture',
  username: '1001',
  domain: 'example.com',
  transport: 'udp',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [],
  dtmfMode: 'auto',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

/** A DTLS-SRTP audio offer, which this client can answer. */
const OFFER = [
  'v=0',
  'o=- 1 1 IN IP4 192.0.2.10',
  's=-',
  'c=IN IP4 192.0.2.10',
  't=0 0',
  'm=audio 49170 UDP/TLS/RTP/SAVPF 111',
  'a=fingerprint:sha-256 AB:CD:EF',
  '',
].join('\r\n');

async function started(
  overrides: Partial<SipAccount> = {},
): Promise<{ client: SipClient; ua: FakeUa }> {
  const client = new SipClient();
  await client.start({ ...account, ...overrides }, 'secret');
  return { client, ua: jssip.UA.instances[jssip.UA.instances.length - 1] };
}

function registrations(client: SipClient): RegistrationStatus[] {
  const seen: RegistrationStatus[] = [];
  client.on('registration', status => seen.push(status));
  return seen;
}

/** An inbound INVITE, as JsSIP reports it. */
function ring(ua: FakeUa): FakeSession {
  const session = new jssip.RTCSession();
  ua.emit('newRTCSession', {
    originator: 'remote',
    session,
    request: { body: OFFER },
  });
  return session;
}

function failRegistration(
  ua: FakeUa,
  status_code: number,
  headers: Record<string, string> = {},
): void {
  ua.emit('registrationFailed', {
    cause: 'SIP Failure Code',
    response: {
      status_code,
      getHeader: (name: string) => headers[name.toLowerCase()],
    },
  });
}

beforeEach(() => {
  jest.useFakeTimers({ now: 1_700_000_000_000 });
  jest.clearAllMocks();
  jssip.UA.instances.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SipClient UA configuration', () => {
  it('is idle and offline before start', () => {
    const client = new SipClient();
    expect(client.isConnected()).toBe(false);
    expect(client.currentAccount).toBeUndefined();
    expect(client.registrationStatus).toEqual({ state: 'unregistered' });
    expect(client.calls).toEqual([]);
  });

  it('registers the address of record sip:user@domain with the account settings', async () => {
    const { client, ua } = await started({
      displayName: 'Example User',
      authorizationUser: 'auth1001',
    });
    expect(ua.config).toMatchObject({
      uri: 'sip:1001@example.com',
      password: 'secret',
      display_name: 'Example User',
      authorization_user: 'auth1001',
      register: true,
      register_expires: 600,
    });
    expect(client.currentAccount?.id).toBe('fixture');
    expect(client.isConnected()).toBe(true);
  });

  it('does not register by itself when the account says not to', async () => {
    const { client, ua } = await started({ autoRegister: false });
    expect(ua.config.register).toBe(false);

    const seen = registrations(client);
    ua.emit('connected', {});
    expect(seen).toEqual([]);
  });

  it('keeps the REGISTER request-URI at the domain when an outbound proxy is set', async () => {
    const { ua } = await started({ outboundProxy: '192.0.2.50' });
    expect(ua.config).toMatchObject({
      registrar_server: 'sip:example.com',
      use_preloaded_route: true,
    });
  });

  it('sends nothing to a proxy when the account has none', async () => {
    const { ua } = await started();
    expect(ua.config.registrar_server).toBeUndefined();
    expect(ua.config.use_preloaded_route).toBeUndefined();
  });

  it.todo(
    'connects to the outbound proxy named on the account and sends every request outside a dialog through it, those inside following the route set (RFC 3261 8.1.2, 12.2.1.1) - currently the proxy address is never used and the socket goes to the server or domain; PJSIP passes it (test/integration/routing.test.ts)',
  );

  it.todo(
    "hands the account's keep-alive interval to the transport so it sends CRLF keep-alives (RFC 5626 4.4.1) - currently keepAliveInterval is never read; PJSIP passes it (test/integration/routing.test.ts)",
  );

  it('replaces the UA when started again with edited settings', async () => {
    const { client, ua: first } = await started();
    await client.start({ ...account, registerExpires: 300 }, 'secret');
    expect(first.stopped).toBe(true);
    expect(jssip.UA.instances).toHaveLength(2);
    expect(jssip.UA.instances[1].config.register_expires).toBe(300);
  });
});

describe('SipClient transport selection', () => {
  it('dials UDP on 5060 at the domain by default', async () => {
    const { ua } = await started({ transport: 'udp' });
    expect(UdpTransport).toHaveBeenCalledWith('example.com', 5060);
    expect(ua.config.sockets).toEqual([
      (UdpTransport as unknown as jest.Mock).mock.instances[0],
    ]);
    expect(sipTrace.traceSocket).toHaveBeenCalledWith(expect.anything(), 'UDP');
  });

  it('dials TCP on 5060 without TLS', async () => {
    await started({ transport: 'tcp' });
    expect(StreamTransport).toHaveBeenCalledWith('example.com', 5060, false);
    expect(sipTrace.traceSocket).toHaveBeenCalledWith(expect.anything(), 'TCP');
  });

  it('dials TLS on 5061 with the private CA', async () => {
    await started({ transport: 'tls', tlsCaPem: 'PEM' });
    expect(StreamTransport).toHaveBeenCalledWith(
      'example.com',
      5061,
      true,
      'PEM',
    );
  });

  it('uses the server and port the account names over the defaults', async () => {
    await started({ transport: 'tcp', server: ' 192.0.2.30 ', port: 5080 });
    expect(StreamTransport).toHaveBeenCalledWith('192.0.2.30', 5080, false);
  });

  it('falls back to the domain when the server is blank', async () => {
    await started({ transport: 'udp', server: '   ' });
    expect(UdpTransport).toHaveBeenCalledWith('example.com', 5060);
  });

  it('opens a WebSocket at the URI the account states', async () => {
    const { ua } = await started({
      transport: 'wss',
      wsUri: ' wss://example.com:7443/ws ',
    });
    expect(jssip.WebSocketInterface).toHaveBeenCalledWith(
      'wss://example.com:7443/ws',
    );
    expect(ua.config.sockets).toEqual([
      jssip.WebSocketInterface.mock.instances[0],
    ]);
  });

  it('refuses a WebSocket account with no URI, as RFC 7118 has no default port', async () => {
    const client = new SipClient();
    await expect(
      client.start({ ...account, transport: 'ws', wsUri: ' ' }, 'secret'),
    ).rejects.toThrow('needs a WebSocket URI');
    expect(jssip.UA.instances).toHaveLength(0);
  });
});

describe('SipClient registration state', () => {
  it('reports connection attempts and moves to registering once connected', async () => {
    const { client, ua } = await started();
    const transport: unknown[] = [];
    client.on('transport:state', state => transport.push(state));
    const seen = registrations(client);

    ua.emit('connecting', { attempts: 3 });
    ua.emit('connected', {});

    expect(transport).toEqual([
      { connected: false, attempts: 3 },
      { connected: true },
    ]);
    expect(seen).toEqual([{ state: 'registering' }]);
  });

  it('is registered with the time and status of the 200 to REGISTER', async () => {
    const { client, ua } = await started();
    ua.emit('registered', { response: { status_code: 200 } });
    expect(client.registrationStatus).toEqual({
      state: 'registered',
      registeredAt: 1_700_000_000_000,
      statusCode: 200,
    });
  });

  it('is unregistered when the binding is removed', async () => {
    const { client, ua } = await started();
    ua.emit('registered', { response: { status_code: 200 } });
    ua.emit('unregistered', {});
    expect(client.registrationStatus).toEqual({ state: 'unregistered' });
  });

  it('fails with a transport error when the connection drops on error', async () => {
    const { client, ua } = await started();
    const transport: unknown[] = [];
    client.on('transport:state', state => transport.push(state));

    ua.emit('disconnected', { error: true });
    expect(transport).toEqual([{ connected: false, reason: undefined }]);
    expect(client.registrationStatus).toEqual({
      state: 'failed',
      reason: 'Transport error',
    });
  });

  it('keeps the reason the transport gives', async () => {
    const { client, ua } = await started();
    ua.emit('disconnected', { error: true, reason: 'Connection refused' });
    expect(client.registrationStatus).toEqual({
      state: 'failed',
      reason: 'Connection refused',
    });
  });

  it('is unregistered, not failed, after a clean close', async () => {
    const { client, ua } = await started();
    ua.emit('disconnected', { error: false });
    expect(client.registrationStatus).toEqual({
      state: 'unregistered',
      reason: undefined,
    });
  });

  it('shows the cause of a REGISTER that got no response and leaves retrying to JsSIP', async () => {
    const { client, ua } = await started();
    ua.emit('registrationFailed', { cause: 'Request Timeout' });
    expect(client.registrationStatus).toEqual({
      state: 'failed',
      reason: 'Request Timeout',
      statusCode: undefined,
      retryAt: undefined,
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(false);
  });

  it('says registration failed when JsSIP gives no cause at all', async () => {
    const { client, ua } = await started();
    ua.emit('registrationFailed', {});
    expect(client.registrationStatus.reason).toBe('Registration failed');
  });
});

describe('SipClient after a refused REGISTER', () => {
  it('stops on 407 as on 401, as the proxy refused the credentials', async () => {
    const { client, ua } = await started();
    failRegistration(ua, 407);
    expect(client.registrationStatus).toMatchObject({
      state: 'failed',
      statusCode: 407,
      reason: 'Username or password refused',
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(true);
  });

  it('stops for good on a 403 with no Retry-After', async () => {
    const { client, ua } = await started();
    failRegistration(ua, 403);
    expect(client.registrationStatus.retryAt).toBeUndefined();
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(true);
    await jest.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(jssip.UA.instances).toHaveLength(1);
  });

  it('leaves a newer UA alone when the account was re-applied before the halt ran', async () => {
    const { client, ua: first } = await started();
    failRegistration(first, 401);
    await client.start(account, 'corrected');
    const second = jssip.UA.instances[1];

    await jest.advanceTimersByTimeAsync(0);
    expect(second.stopped).toBe(false);
    expect(client.isConnected()).toBe(true);
  });

  it('does not cut off a call in progress', async () => {
    const { client, ua } = await started();
    const session = ring(ua);

    failRegistration(ua, 401);
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(false);
    expect(session.terminate).not.toHaveBeenCalled();
    expect(client.calls).toHaveLength(1);
  });

  it('closes the UA once the call that delayed a halt has ended', async () => {
    const { client, ua } = await started();
    const session = ring(ua);
    failRegistration(ua, 401);
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(false);

    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(true);
    expect(client.isConnected()).toBe(false);
    expect(client.registrationStatus).toMatchObject({
      state: 'failed',
      statusCode: 401,
    });
  });

  it('leaves the UA up after a call when no halt was waiting on it', async () => {
    const { ua } = await started();
    const session = ring(ua);
    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(false);
  });

  it('does not cut off a call in progress when a Retry-After wait ends', async () => {
    const { client, ua } = await started();
    const session = ring(ua);
    failRegistration(ua, 403, { 'retry-after': '60' });

    await jest.advanceTimersByTimeAsync(60_000);
    expect(session.terminate).not.toHaveBeenCalled();
    expect(ua.stopped).toBe(false);
    expect(jssip.UA.instances).toHaveLength(1);
    expect(client.calls).toHaveLength(1);

    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    await jest.advanceTimersByTimeAsync(0);
    expect(ua.stopped).toBe(true);
    expect(jssip.UA.instances).toHaveLength(2);
    expect(client.isConnected()).toBe(true);
  });

  it('registers again when a Retry-After wait ends with no call up', async () => {
    const { client, ua } = await started();
    failRegistration(ua, 403, { 'retry-after': '60' });
    await jest.advanceTimersByTimeAsync(60_000);
    expect(jssip.UA.instances).toHaveLength(2);
    expect(client.isConnected()).toBe(true);
  });
});

describe('SipClient register, unregister and refresh', () => {
  it('does nothing before a UA exists', () => {
    const client = new SipClient();
    expect(() => {
      client.register();
      client.unregister();
      client.refreshRegistration();
    }).not.toThrow();
  });

  it('sends a REGISTER on request', async () => {
    const { client, ua } = await started();
    client.register();
    expect(ua.register).toHaveBeenCalledTimes(1);
  });

  it('removes the registration on request', async () => {
    const { client, ua } = await started();
    client.unregister();
    expect(ua.unregister).toHaveBeenCalledTimes(1);
  });

  it("removes only this device's binding, not every device's (RFC 3261 10.2.2)", async () => {
    const { client, ua } = await started();
    client.unregister();
    const [options] = ua.unregister.mock.calls[0];
    expect(options?.all).not.toBe(true);
  });

  it('refreshes the registration after a network change while connected', async () => {
    const { client, ua } = await started();
    client.refreshRegistration();
    expect(ua.register).toHaveBeenCalledTimes(1);
  });

  it('leaves the refresh to the reconnect while the transport is down', async () => {
    const { client, ua } = await started();
    ua.connected = false;
    client.refreshRegistration();
    expect(ua.register).not.toHaveBeenCalled();
  });
});

describe('SipClient.stop', () => {
  it('emits nothing when there was nothing to stop', async () => {
    const client = new SipClient();
    const seen = registrations(client);
    await client.stop();
    expect(seen).toEqual([]);
  });

  it('ends every live call, skips ended ones, and goes offline', async () => {
    const { client, ua } = await started();
    const live = ring(ua);
    const gone = ring(ua);
    gone.ended = true;
    ua.emit('registered', { response: { status_code: 200 } });
    const seen = registrations(client);

    await client.stop();

    expect(live.terminate).toHaveBeenCalledTimes(1);
    expect(gone.terminate).not.toHaveBeenCalled();
    expect(client.calls).toEqual([]);
    expect(ua.stopped).toBe(true);
    expect(client.isConnected()).toBe(false);
    expect(seen).toEqual([{ state: 'unregistered' }]);
  });

  it('carries on when a session is already gone', async () => {
    const { client, ua } = await started();
    const session = ring(ua);
    session.terminate.mockImplementation(() => {
      throw new Error('already terminated');
    });
    await expect(client.stop()).resolves.toBeUndefined();
    expect(ua.stopped).toBe(true);
  });

  it('reports the shutdown once, ignoring the UA events it causes', async () => {
    const { client, ua } = await started();
    ua.emit('registered', { response: { status_code: 200 } });
    ua.stop = () => {
      ua.stopped = true;
      ua.emit('unregistered', {});
      ua.emit('disconnected', { error: true });
    };
    const seen = registrations(client);

    await client.stop();
    expect(seen).toEqual([{ state: 'unregistered' }]);
  });

  it('waits for the transport to close even when UA.stop throws', async () => {
    const { client, ua } = await started();
    ua.stop = () => {
      ua.stopped = true;
      ua.emit('disconnected', { error: false });
      throw new Error('already stopping');
    };
    await expect(client.stop()).resolves.toBeUndefined();
    expect(client.isConnected()).toBe(false);
  });

  it('gives up waiting after 2.5 seconds when the transport never reports closing', async () => {
    const { client, ua } = await started();
    ua.stop = () => {
      ua.stopped = true;
    };
    let done = false;
    const stopping = client.stop().then(() => {
      done = true;
    });

    await jest.advanceTimersByTimeAsync(2_499);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await stopping;
    expect(done).toBe(true);
  });
});

describe('SipClient inbound messages and sessions', () => {
  it('passes on a MESSAGE from the far end with its bare sender', async () => {
    const { client, ua } = await started();
    const received: unknown[] = [];
    client.on('message:received', message => received.push(message));

    ua.emit('newMessage', {
      originator: 'remote',
      message: {
        remote_identity: {
          uri: { toString: () => 'sip:3003@example.com;transport=tcp' },
        },
      },
      request: { body: 'hello' },
    });
    ua.emit('newMessage', {
      originator: 'remote',
      message: {
        remote_identity: { uri: { toString: () => 'sips:3004@example.com' } },
      },
      request: {},
    });

    expect(received).toEqual([
      { from: '3003@example.com', body: 'hello' },
      { from: '3004@example.com', body: '' },
    ]);
  });

  it('ignores the MESSAGEs it sends itself', async () => {
    const { client, ua } = await started();
    const received: unknown[] = [];
    client.on('message:received', message => received.push(message));
    ua.emit('newMessage', { originator: 'local', message: {}, request: {} });
    expect(received).toEqual([]);
  });

  it('does not track a session it started itself twice', async () => {
    const { client, ua } = await started();
    const calls: Call[] = [];
    client.on('call:new', call => calls.push(call));
    ua.emit('newRTCSession', {
      originator: 'local',
      session: new jssip.RTCSession(),
      request: {},
    });
    expect(calls).toEqual([]);
    expect(client.calls).toEqual([]);
  });
});

describe('the shared sipClient across a hot reload', () => {
  it('silences and stops the previous client when the module is evaluated again', () => {
    const slot = globalThis as { __athenaPhoneSipClient?: unknown };
    const previous = {
      removeAllListeners: jest.fn(),
      stop: jest.fn().mockRejectedValue(new Error('already stopped')),
    };
    slot.__athenaPhoneSipClient = previous;

    let fresh: unknown;
    jest.isolateModules(() => {
      fresh = require('../src/sip/SipClient').sipClient;
    });

    expect(previous.removeAllListeners).toHaveBeenCalledTimes(1);
    expect(previous.stop).toHaveBeenCalledTimes(1);
    expect(slot.__athenaPhoneSipClient).toBe(fresh);
  });
});
