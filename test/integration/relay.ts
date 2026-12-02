//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import net from 'node:net';

/**
 * A TCP relay in front of the fixture, standing where an outbound proxy
 * would: it passes every byte on unchanged and records what the client sent,
 * so a test can see which requests went through it and every RFC 5626 CRLF
 * keep-alive between them (section 4.4.1: a ping is CRLF CRLF, the pong
 * CRLF).
 */

export interface RelayRecord {
  /** Start lines of the SIP messages the client sent, in order. */
  messages: string[];
  /** When each CRLF CRLF ping arrived from the client, in ms since epoch. */
  pings: number[];
  /** When anything arrived from the client, message or ping. */
  sent: number[];
  /** Bare CRLF pongs the server sent back. */
  pongs: number;
}

export interface Relay extends RelayRecord {
  port: number;
  close(): Promise<void>;
}

/** Reads a SIP stream (RFC 3261 18.3) into messages and keep-alives. */
class StreamReader {
  private buffer = Buffer.alloc(0);

  constructor(
    private readonly onMessage: (startLine: string) => void,
    private readonly onPing: () => void,
    private readonly onPong: () => void,
  ) {}

  push(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      if (this.buffer.subarray(0, 4).toString('latin1') === '\r\n\r\n') {
        this.onPing();
        this.buffer = this.buffer.subarray(4);
        continue;
      }
      if (
        this.buffer.subarray(0, 2).toString('latin1') === '\r\n' &&
        (this.buffer.length === 2 || this.buffer[2] !== 0x0d)
      ) {
        this.onPong();
        this.buffer = this.buffer.subarray(2);
        continue;
      }
      const end = this.buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = this.buffer.subarray(0, end).toString('latin1');
      const length = Number(
        /^(?:content-length|l)\s*:\s*(\d+)/im.exec(head)?.[1] ?? 0,
      );
      if (this.buffer.length < end + 4 + length) return;
      this.onMessage(head.split('\r\n')[0]);
      this.buffer = this.buffer.subarray(end + 4 + length);
    }
  }
}

/** Listen on a free local port and relay each connection to `host:port`. */
export function startRelay(host: string, port: number): Promise<Relay> {
  const record: RelayRecord = { messages: [], pings: [], sent: [], pongs: 0 };
  const sockets = new Set<net.Socket>();

  const server = net.createServer(client => {
    const upstream = net.connect({ host, port });
    sockets.add(client).add(upstream);
    const fromClient = new StreamReader(
      line => {
        record.messages.push(line);
        record.sent.push(Date.now());
      },
      () => {
        record.pings.push(Date.now());
        record.sent.push(Date.now());
      },
      () => undefined,
    );
    const fromServer = new StreamReader(
      () => undefined,
      () => undefined,
      () => record.pongs++,
    );
    client.on('data', chunk => {
      fromClient.push(chunk);
      upstream.write(chunk);
    });
    upstream.on('data', chunk => {
      fromServer.push(chunk);
      client.write(chunk);
    });
    const done = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('close', done).on('error', done);
    upstream.on('close', done).on('error', done);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo;
      resolve(
        Object.assign(record, {
          port: address.port,
          close: () =>
            new Promise<void>(closed => {
              sockets.forEach(socket => socket.destroy());
              server.close(() => closed());
            }),
        }),
      );
    });
  });
}
