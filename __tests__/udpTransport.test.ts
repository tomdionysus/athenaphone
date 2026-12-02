//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * SIP over UDP as a JsSIP socket (RFC 3261 section 18): one datagram carries
 * exactly one message in each direction, sent to the server's address and
 * port (5060 by default) from an OS-chosen local port; "connected" means
 * bound; and a disconnect is only reported for a transport JsSIP saw come up.
 */

import { Buffer } from 'buffer';

import { UdpTransport } from '../src/sip/transports/UdpTransport';
import {
  resetSocketFactories,
  setSocketFactories,
  type DatagramSocket,
} from '../src/sip/transports/sockets';

type Handler = (value: never) => void;

/** A datagram socket the test drives by hand: bind completes on `ready()`. */
function fakeDatagram() {
  const handlers: Record<string, Handler> = {};
  let bound: (() => void) | undefined;
  const socket = {
    on: jest.fn((event: string, handler: Handler) => {
      handlers[event] = handler;
    }),
    bind: jest.fn((_port: number, callback: () => void) => {
      bound = callback;
    }),
    send: jest.fn(),
    removeAllListeners: jest.fn(),
    close: jest.fn(),
  };
  return {
    socket,
    ready: () => bound?.(),
    receive: (bytes: Buffer) =>
      (handlers.message as (msg: Buffer) => void)(bytes),
    error: (error?: Error) =>
      (handlers.error as (error?: Error) => void)(error),
  };
}

let fakes: ReturnType<typeof fakeDatagram>[];

function install() {
  fakes = [];
  setSocketFactories({
    createDatagram: () => {
      const fake = fakeDatagram();
      fakes.push(fake);
      return fake.socket as unknown as DatagramSocket;
    },
    connectStream: () => {
      throw new Error('not used here');
    },
    connectTls: () => {
      throw new Error('not used here');
    },
  });
}

function transport(host = '192.0.2.10', port?: number) {
  const udp = new UdpTransport(host, port);
  const events = {
    connected: jest.fn(),
    disconnected: jest.fn(),
    received: [] as string[],
  };
  udp.onconnect = events.connected;
  udp.ondisconnect = events.disconnected;
  udp.ondata = data => events.received.push(data);
  return { udp, events };
}

/** A connected transport and its socket. */
function up(port?: number) {
  const made = transport('192.0.2.10', port);
  made.udp.connect();
  fakes[0].ready();
  return { ...made, fake: fakes[0] };
}

const OPTIONS = [
  'OPTIONS sip:1001@192.0.2.10 SIP/2.0',
  'Via: SIP/2.0/UDP 192.0.2.50:5060;branch=z9hG4bK776asdhds;rport',
  'Call-ID: a84b4c76e66710@192.0.2.50',
  'CSeq: 1 OPTIONS',
  'Content-Length: 0',
  '',
  '',
].join('\r\n');

beforeEach(() => {
  install();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  resetSocketFactories();
  jest.restoreAllMocks();
});

describe('UdpTransport identity', () => {
  it('names itself so JsSIP builds UDP Vias and a parseable SIP URI', () => {
    const { udp } = transport('pbx.example.com', 5080);

    expect(udp.via_transport).toBe('UDP');
    expect(udp.url).toBe('udp://pbx.example.com:5080');
    expect(udp.sip_uri).toBe('sip:pbx.example.com:5080;transport=udp');
  });

  it('defaults to port 5060 (RFC 3261 section 19.1.2)', () => {
    const { udp } = transport('pbx.example.com');

    expect(udp.url).toBe('udp://pbx.example.com:5060');
    expect(udp.sip_uri).toBe('sip:pbx.example.com:5060;transport=udp');
  });
});

describe('UdpTransport connect', () => {
  it('binds an OS-chosen local port and reports connected once bound', () => {
    const { udp, events } = transport();

    udp.connect();

    expect(fakes).toHaveLength(1);
    expect(fakes[0].socket.bind).toHaveBeenCalledWith(0, expect.any(Function));
    expect(udp.isConnecting()).toBe(true);
    expect(udp.isConnected()).toBe(false);
    expect(events.connected).not.toHaveBeenCalled();

    fakes[0].ready();

    expect(udp.isConnecting()).toBe(false);
    expect(udp.isConnected()).toBe(true);
    expect(events.connected).toHaveBeenCalledTimes(1);
  });

  it('does not open a second socket while binding or once bound', () => {
    const { udp } = transport();

    udp.connect();
    udp.connect();
    expect(fakes).toHaveLength(1);

    fakes[0].ready();
    udp.connect();
    expect(fakes).toHaveLength(1);
  });

  it('opens a fresh socket when connected again after a disconnect', () => {
    const { udp, events } = up();

    udp.disconnect();
    udp.connect();
    fakes[1].ready();

    expect(fakes).toHaveLength(2);
    expect(udp.isConnected()).toBe(true);
    expect(events.connected).toHaveBeenCalledTimes(2);
  });
});

describe('UdpTransport receive', () => {
  it('delivers each datagram as exactly one whole message', () => {
    const { events, fake } = up();
    const response = OPTIONS.replace(
      'OPTIONS sip:1001@192.0.2.10 SIP/2.0',
      'SIP/2.0 200 OK',
    );

    fake.receive(Buffer.from(OPTIONS, 'utf8'));
    fake.receive(Buffer.from(response, 'utf8'));

    expect(events.received).toEqual([OPTIONS, response]);
  });

  it('decodes the datagram as UTF-8', () => {
    const { events, fake } = up();
    const message = OPTIONS.replace(
      'Content-Length: 0',
      'Subject: café\r\nContent-Length: 0',
    );

    fake.receive(Buffer.from(message, 'utf8'));

    expect(events.received).toEqual([message]);
  });
});

describe('UdpTransport send', () => {
  it('refuses to send before the socket is bound', () => {
    const { udp } = transport();
    expect(udp.send(OPTIONS)).toBe(false);

    udp.connect();
    expect(udp.send(OPTIONS)).toBe(false);
    expect(fakes[0].socket.send).not.toHaveBeenCalled();
  });

  it('sends the whole message as one datagram to the server address and port', () => {
    const { udp, fake } = up(5080);

    expect(udp.send(OPTIONS)).toBe(true);

    expect(fake.socket.send).toHaveBeenCalledTimes(1);
    const [buffer, offset, length, port, host] = fake.socket.send.mock.calls[0];
    expect(Buffer.from(buffer).toString('utf8')).toBe(OPTIONS);
    expect(offset).toBe(0);
    expect(length).toBe(Buffer.byteLength(OPTIONS, 'utf8'));
    expect(port).toBe(5080);
    expect(host).toBe('192.0.2.10');
  });

  it('measures the datagram in UTF-8 bytes, not characters', () => {
    const { udp, fake } = up();
    const message = OPTIONS.replace('Content-Length: 0', 'Subject: ££');

    udp.send(message);

    const [buffer, , length] = fake.socket.send.mock.calls[0];
    expect(length).toBe(Buffer.byteLength(message, 'utf8'));
    expect(length).toBe(message.length + 2);
    expect(buffer.length).toBe(length);
  });

  it('sends a non-string payload as its string form', () => {
    const { udp, fake } = up();
    const payload = { toString: () => OPTIONS } as unknown as Blob;

    expect(udp.send(payload)).toBe(true);

    const [buffer] = fake.socket.send.mock.calls[0];
    expect(Buffer.from(buffer).toString('utf8')).toBe(OPTIONS);
  });

  it('warns about a message over 1300 bytes and still sends it whole', () => {
    const { udp, fake } = up();
    const big = OPTIONS + 'a'.repeat(1400);

    expect(udp.send(big)).toBe(true);

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining(`${Buffer.byteLength(big)} bytes`),
    );
    expect(fake.socket.send).toHaveBeenCalledTimes(1);
    expect(fake.socket.send.mock.calls[0][2]).toBe(Buffer.byteLength(big));
  });

  it('does not warn at 1300 bytes', () => {
    const { udp } = up();
    const exact = OPTIONS + 'a'.repeat(1300 - Buffer.byteLength(OPTIONS));

    udp.send(exact);

    expect(console.warn).not.toHaveBeenCalled();
  });

  it.todo(
    'sends a request over 1300 bytes (or within 200 bytes of the path MTU) over a congestion-controlled transport such as TCP, as RFC 3261 section 18.1.1 requires - currently UdpTransport.send (src/sip/transports/UdpTransport.ts:135-142) only warns and sends the datagram over UDP; PJSIP passes it (test/integration/routing.test.ts)',
  );

  it('logs a failed send rather than throwing', () => {
    const { udp, fake } = up();
    udp.send(OPTIONS);
    const callback = fake.socket.send.mock.calls[0][5] as (
      error?: Error,
    ) => void;

    callback(undefined);
    expect(console.warn).not.toHaveBeenCalled();

    const failure = new Error('EHOSTUNREACH');
    callback(failure);
    expect(console.warn).toHaveBeenCalledWith('[udp] send failed', failure);
  });
});

describe('UdpTransport disconnect and errors', () => {
  it('closes the socket and reports a clean disconnect once', () => {
    const { udp, events, fake } = up();

    udp.disconnect();
    udp.disconnect();

    expect(fake.socket.removeAllListeners).toHaveBeenCalled();
    expect(fake.socket.close).toHaveBeenCalledTimes(1);
    expect(events.disconnected).toHaveBeenCalledTimes(1);
    expect(events.disconnected).toHaveBeenCalledWith(false);
    expect(udp.isConnected()).toBe(false);
    expect(udp.send(OPTIONS)).toBe(false);
  });

  it('reports nothing for a transport that never came up', () => {
    const { udp, events } = transport();

    udp.disconnect();
    udp.connect();
    udp.disconnect();

    expect(events.disconnected).not.toHaveBeenCalled();
    expect(fakes[0].socket.close).toHaveBeenCalled();
    expect(udp.isConnecting()).toBe(false);
  });

  it('reports a failure to bind as an error', () => {
    const { udp, events } = transport();
    udp.connect();

    fakes[0].error(new Error('EADDRINUSE'));

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'Could not bind UDP socket: EADDRINUSE',
    );
    expect(udp.isConnecting()).toBe(false);
    expect(udp.isConnected()).toBe(false);
    expect(fakes[0].socket.close).toHaveBeenCalled();
    expect(events.connected).not.toHaveBeenCalled();
  });

  it('reports a socket error after binding as an error disconnect', () => {
    const { udp, events, fake } = up();

    fake.error(new Error('ENETDOWN'));

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'ENETDOWN',
    );
    expect(udp.isConnected()).toBe(false);
    expect(fake.socket.close).toHaveBeenCalled();
    expect(udp.send(OPTIONS)).toBe(false);
  });

  it('gives a reason even when the socket error has none', () => {
    const { events, fake } = up();

    fake.error(undefined);

    expect(events.disconnected).toHaveBeenCalledWith(
      true,
      undefined,
      'UDP socket error',
    );
  });

  it('tolerates a socket that throws while being closed', () => {
    const { udp, events, fake } = up();
    fake.socket.close.mockImplementation(() => {
      throw new Error('already closed');
    });

    expect(() => udp.disconnect()).not.toThrow();
    expect(events.disconnected).toHaveBeenCalledWith(false);
  });
});
