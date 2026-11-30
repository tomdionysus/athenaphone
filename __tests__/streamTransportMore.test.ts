//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The stream transport beyond the basic framing in streamTransport.test.ts:
 * the connection lifecycle (keep-alive and no-delay once ready, the TLS
 * socket and private CA), how errors and closes are reported, CRLFs before
 * a start line (RFC 3261 section 7.5), Content-Length read
 * case-insensitively, and the guard against a peer that would grow the
 * buffer without bound.
 */

import { Buffer } from 'buffer';

import { StreamTransport } from '../src/sip/transports/StreamTransport';
import {
  resetSocketFactories,
  setSocketFactories,
  type StreamOptions,
  type StreamSocket,
} from '../src/sip/transports/sockets';

type Handler = (value: never) => void;

const PEM =
  '-----BEGIN CERTIFICATE-----\nMIIBexample\n-----END CERTIFICATE-----\n';

function fakeStream() {
  const handlers: Record<string, Handler> = {};
  const socket = {
    on: jest.fn((event: string, handler: Handler) => {
      handlers[event] = handler;
    }),
    write: jest.fn(),
    destroy: jest.fn(),
    removeAllListeners: jest.fn(),
    setKeepAlive: jest.fn(),
    setNoDelay: jest.fn(),
  };
  return {
    socket,
    feed: (chunk: Buffer | string) =>
      (handlers.data as (data: Buffer | string) => void)(chunk),
    error: (error?: Error) =>
      (handlers.error as (error?: Error) => void)(error),
    close: (hadError: boolean) =>
      (handlers.close as (hadError: boolean) => void)(hadError),
  };
}

/**
 * Factories that, like the real sockets, call `onReady` later rather than
 * from inside the connect call.
 */
function install() {
  const made: {
    fake: ReturnType<typeof fakeStream>;
    options: StreamOptions;
    secure: boolean;
    ready: () => void;
  }[] = [];
  const connect =
    (secure: boolean) => (options: StreamOptions, onReady: () => void) => {
      const fake = fakeStream();
      made.push({ fake, options, secure, ready: onReady });
      return fake.socket as unknown as StreamSocket;
    };
  setSocketFactories({
    createDatagram: () => {
      throw new Error('not used here');
    },
    connectStream: connect(false),
    connectTls: connect(true),
  });
  return made;
}

let made: ReturnType<typeof install>;

function transport(secure = false, ca?: string) {
  const stream = new StreamTransport('192.0.2.20', 5061, secure, ca);
  const events = {
    connected: jest.fn(),
    disconnected: jest.fn(),
    received: [] as string[],
  };
  stream.onconnect = events.connected;
  stream.ondisconnect = events.disconnected;
  stream.ondata = data => events.received.push(data);
  return { stream, events };
}

function up(secure = false) {
  const made_ = transport(secure);
  made_.stream.connect();
  made[0].ready();
  return { ...made_, fake: made[0].fake };
}

function message(body = '', lengthHeader = 'Content-Length') {
  return [
    'SIP/2.0 200 OK',
    'Via: SIP/2.0/TCP 192.0.2.50;branch=z9hG4bK1',
    'CSeq: 1 OPTIONS',
    `${lengthHeader}: ${Buffer.byteLength(body, 'utf8')}`,
    '',
    body,
  ].join('\r\n');
}

beforeEach(() => {
  made = install();
});

afterEach(() => {
  resetSocketFactories();
  jest.restoreAllMocks();
});

describe('StreamTransport connect', () => {
  it('is connecting until the socket is ready, then sets keep-alive and no-delay', () => {
    const { stream, events } = transport();

    stream.connect();
    expect(stream.isConnecting()).toBe(true);
    expect(stream.isConnected()).toBe(false);

    made[0].ready();

    expect(stream.isConnecting()).toBe(false);
    expect(stream.isConnected()).toBe(true);
    expect(events.connected).toHaveBeenCalledTimes(1);
    expect(made[0].fake.socket.setNoDelay).toHaveBeenCalledWith(true);
    // No initial delay: react-native-tcp-socket ignores it and warns.
    expect(made[0].fake.socket.setKeepAlive).toHaveBeenCalledWith(true);
  });

  it('does not open a second connection while connecting or connected', () => {
    const { stream } = transport();

    stream.connect();
    stream.connect();
    made[0].ready();
    stream.connect();

    expect(made).toHaveLength(1);
  });

  it('uses the TCP socket for tcp and the TLS socket, with the CA, for tls', () => {
    transport(false).stream.connect();
    transport(true, PEM).stream.connect();

    expect(made[0].secure).toBe(false);
    expect(made[0].options).toMatchObject({ host: '192.0.2.20', port: 5061 });
    expect(made[1].secure).toBe(true);
    expect(made[1].options).toEqual({
      host: '192.0.2.20',
      port: 5061,
      ca: PEM,
    });
  });

  it('starts a reconnect with an empty buffer', () => {
    const { stream, events, fake } = up();
    fake.feed(Buffer.from('SIP/2.0 200 OK\r\nCSeq: 1 OPT', 'utf8'));

    stream.disconnect();
    stream.connect();
    made[1].ready();
    made[1].fake.feed(Buffer.from(message(), 'utf8'));

    expect(events.received).toEqual([message()]);
  });
});

describe('StreamTransport send', () => {
  it('writes the message as UTF-8 bytes', () => {
    const { stream, fake } = up();
    const wire = message('café');

    expect(stream.send(wire)).toBe(true);

    const written = fake.socket.write.mock.calls[0][0] as Buffer;
    expect(Buffer.from(written).toString('utf8')).toBe(wire);
    expect(written.length).toBe(Buffer.byteLength(wire, 'utf8'));
  });

  it('refuses to send while still connecting', () => {
    const { stream } = transport();
    stream.connect();

    expect(stream.send(message())).toBe(false);
    expect(made[0].fake.socket.write).not.toHaveBeenCalled();
  });

  it('sends a non-string payload as its string form', () => {
    const { stream, fake } = up();
    const payload = { toString: () => message() } as unknown as Blob;

    expect(stream.send(payload)).toBe(true);
    expect(
      Buffer.from(fake.socket.write.mock.calls[0][0]).toString('utf8'),
    ).toBe(message());
  });

  it('reports a failed write as not sent', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { stream, fake } = up();
    fake.socket.write.mockImplementation(() => {
      throw new Error('EPIPE');
    });

    expect(stream.send(message())).toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });
});

describe('StreamTransport framing edge cases', () => {
  it('ignores CRLFs before a start line (RFC 3261 section 7.5)', () => {
    const { events, fake } = up();

    fake.feed(Buffer.from('\r\n' + message(), 'utf8'));

    expect(events.received).toEqual([message()]);
  });

  it('reads Content-Length in any case and with space before the colon', () => {
    const { events, fake } = up();
    const lower = message('abc', 'content-length');
    const spaced = message('defg', 'CONTENT-LENGTH ');

    fake.feed(Buffer.from(lower + spaced, 'utf8'));

    expect(events.received).toEqual([lower, spaced]);
  });

  it('accepts string chunks from the socket', () => {
    const { events, fake } = up();
    const wire = message('hello');

    fake.feed(wire.slice(0, 20));
    fake.feed(wire.slice(20));

    expect(events.received).toEqual([wire]);
  });

  it('holds back headers until their terminator arrives', () => {
    const { events, fake } = up();
    const wire = message();

    fake.feed(Buffer.from(wire.slice(0, wire.length - 2), 'utf8'));
    expect(events.received).toEqual([]);

    fake.feed(Buffer.from(wire.slice(wire.length - 2), 'utf8'));
    expect(events.received).toEqual([wire]);
  });

  it('drops the connection when headers never end within the limit', () => {
    const { stream, events, fake } = up();

    fake.feed(Buffer.alloc(256 * 1024 + 1, 'a'));

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'SIP message headers exceeded the buffer limit',
    );
    expect(stream.isConnected()).toBe(false);
    expect(fake.socket.destroy).toHaveBeenCalled();
  });

  it('drops the connection when a declared body would exceed the limit', () => {
    const { events, fake } = up();
    const head =
      'SIP/2.0 200 OK\r\nCSeq: 1 OPTIONS\r\nContent-Length: 300000\r\n\r\n';

    fake.feed(Buffer.from(head, 'utf8'));

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      expect.stringContaining('exceeds the buffer limit'),
    );
    expect(events.received).toEqual([]);
  });
});

describe('StreamTransport errors and close', () => {
  it('reports a socket error as an error disconnect', () => {
    const { stream, events, fake } = up();

    fake.error(new Error('ECONNRESET'));

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'ECONNRESET',
    );
    expect(stream.isConnected()).toBe(false);
    expect(fake.socket.removeAllListeners).toHaveBeenCalled();
    expect(fake.socket.destroy).toHaveBeenCalled();
  });

  it('gives a reason even when the socket error has none', () => {
    const { events, fake } = up();

    fake.error(undefined);

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'Stream socket error',
    );
  });

  it('reports a failed connection attempt', () => {
    const { stream, events } = transport(true, PEM);
    stream.connect();

    made[0].fake.error(new Error('certificate verify failed'));

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'certificate verify failed',
    );
    expect(stream.isConnecting()).toBe(false);
    expect(events.connected).not.toHaveBeenCalled();
  });

  it('reports a close after an error as an error', () => {
    const { events, fake } = up();

    fake.close(true);

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'Connection closed after an error',
    );
  });

  it('reports one disconnect for an error followed by its close', () => {
    const { events, fake } = up();

    fake.error(new Error('ECONNRESET'));
    fake.close(true);

    expect(events.disconnected).toHaveBeenCalledTimes(1);
  });

  it('reports a clean local disconnect once, and nothing for one never connected', () => {
    const { stream, events, fake } = up();

    stream.disconnect();
    stream.disconnect();

    expect(events.disconnected).toHaveBeenCalledTimes(1);
    expect(events.disconnected).toHaveBeenCalledWith(false);
    expect(fake.socket.destroy).toHaveBeenCalledTimes(1);

    const idle = transport();
    idle.stream.disconnect();
    expect(idle.events.disconnected).not.toHaveBeenCalled();
  });

  it('tolerates a socket that throws while being torn down', () => {
    const { stream, events, fake } = up();
    fake.socket.destroy.mockImplementation(() => {
      throw new Error('already destroyed');
    });

    expect(() => stream.disconnect()).not.toThrow();
    expect(events.disconnected).toHaveBeenCalledWith(false);
  });
});
