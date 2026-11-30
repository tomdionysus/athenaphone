//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

import { StreamTransport } from '../src/sip/transports/StreamTransport';
import {
  resetSocketFactories,
  setSocketFactories,
} from '../src/sip/transports/sockets';
import { nodeSockets } from '../test/integration/nodeSockets';

/**
 * The phone talks to servers it does not run, and many of them present RSA
 * certificates. Nothing we run or serve uses RSA, but a SIP provider's TLS
 * listener is an external system, so the phone's TLS client must accept an
 * RSA certificate, a chain signed with RSA, and ECDHE-RSA suites, while still
 * verifying the chain.
 *
 * The server here is Node's TLS with a throwaway RSA CA and leaf made by
 * openssl under build/. The client is the shipping StreamTransport with
 * Node's sockets swapped in, the same substitution the integration suites use.
 */

const DIR = path.resolve(__dirname, '..', 'build', 'test-rsa-server');

function openssl(...args: string[]): void {
  execFileSync('openssl', args, { stdio: 'pipe' });
}

/** An RSA CA and an RSA leaf for 127.0.0.1, signed with sha256WithRSA. */
function makeRsaChain(): { ca: string; key: string; cert: string } {
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  const file = (name: string) => path.join(DIR, name);

  openssl(
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-sha256',
    '-days',
    '1',
    '-keyout',
    file('ca.key'),
    '-out',
    file('ca.crt'),
    '-subj',
    '/CN=AthenaPhone RSA Test CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  );
  openssl(
    'req',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-sha256',
    '-keyout',
    file('server.key'),
    '-out',
    file('server.csr'),
    '-subj',
    '/CN=127.0.0.1',
  );
  fs.writeFileSync(
    file('server.ext'),
    [
      'subjectAltName = IP:127.0.0.1, DNS:localhost',
      'extendedKeyUsage = serverAuth',
      'keyUsage = critical,digitalSignature,keyEncipherment',
      'basicConstraints = critical,CA:FALSE',
      '',
    ].join('\n'),
  );
  openssl(
    'x509',
    '-req',
    '-in',
    file('server.csr'),
    '-sha256',
    '-days',
    '1',
    '-CA',
    file('ca.crt'),
    '-CAkey',
    file('ca.key'),
    '-CAcreateserial',
    '-out',
    file('server.crt'),
    '-extfile',
    file('server.ext'),
  );

  return {
    ca: fs.readFileSync(file('ca.crt'), 'utf8'),
    key: fs.readFileSync(file('server.key'), 'utf8'),
    cert: fs.readFileSync(file('server.crt'), 'utf8'),
  };
}

const REGISTER = [
  'REGISTER sip:127.0.0.1 SIP/2.0',
  'Via: SIP/2.0/TLS 127.0.0.1:5061;branch=z9hG4bK-rsa-test',
  'From: <sip:phone@127.0.0.1>;tag=1',
  'To: <sip:phone@127.0.0.1>',
  'Call-ID: rsa-server-test',
  'CSeq: 1 REGISTER',
  'Content-Length: 0',
  '',
  '',
].join('\r\n');

interface Session {
  /** The first SIP request the server read, once it has the whole header. */
  request: Promise<string>;
  /** The suite and protocol the server negotiated. */
  negotiated: Promise<{ cipher: string; protocol: string | null }>;
  port: number;
  close: () => Promise<void>;
}

async function rsaServer(options: tls.TlsOptions): Promise<Session> {
  let resolveRequest!: (request: string) => void;
  let resolveNegotiated!: (n: {
    cipher: string;
    protocol: string | null;
  }) => void;
  const request = new Promise<string>(resolve => (resolveRequest = resolve));
  const negotiated = new Promise<{ cipher: string; protocol: string | null }>(
    resolve => (resolveNegotiated = resolve),
  );
  const open = new Set<tls.TLSSocket>();

  const server = tls.createServer(options, socket => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    resolveNegotiated({
      cipher: socket.getCipher().name,
      protocol: socket.getProtocol(),
    });
    let received = '';
    socket.on('data', chunk => {
      received += chunk.toString('utf8');
      if (received.includes('\r\n\r\n')) {
        resolveRequest(received);
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    request,
    negotiated,
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>(resolve => {
        open.forEach(socket => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

/** Connect the shipping transport and resolve once it is up, or reject. */
function connect(
  port: number,
  ca: string | undefined,
): Promise<StreamTransport> {
  const transport = new StreamTransport('127.0.0.1', port, true, ca);
  return new Promise((resolve, reject) => {
    transport.onconnect = () => resolve(transport);
    transport.ondisconnect = (_error, _code, reason) =>
      reject(new Error(reason ?? 'disconnected'));
    transport.connect();
  });
}

describe('TLS to a server with an RSA certificate', () => {
  let chain: ReturnType<typeof makeRsaChain>;
  const sessions: Session[] = [];
  const transports: StreamTransport[] = [];

  beforeAll(() => {
    chain = makeRsaChain();
    setSocketFactories(nodeSockets);
  });

  afterEach(async () => {
    transports.splice(0).forEach(transport => transport.disconnect());
    await Promise.all(sessions.splice(0).map(session => session.close()));
  });

  afterAll(() => resetSocketFactories());

  it('connects over TLS 1.2 with ECDHE-RSA and carries a REGISTER', async () => {
    const session = await rsaServer({
      key: chain.key,
      cert: chain.cert,
      maxVersion: 'TLSv1.2',
      ciphers: 'ECDHE-RSA-AES128-GCM-SHA256',
    });
    sessions.push(session);

    const transport = await connect(session.port, chain.ca);
    transports.push(transport);
    expect(transport.send(REGISTER)).toBe(true);

    await expect(session.negotiated).resolves.toEqual({
      cipher: 'ECDHE-RSA-AES128-GCM-SHA256',
      protocol: 'TLSv1.2',
    });
    await expect(session.request).resolves.toMatch(
      /^REGISTER sip:127\.0\.0\.1 SIP\/2\.0\r\n/,
    );
  });

  it('connects over TLS 1.3 to the same RSA certificate', async () => {
    const session = await rsaServer({
      key: chain.key,
      cert: chain.cert,
      minVersion: 'TLSv1.3',
    });
    sessions.push(session);

    const transport = await connect(session.port, chain.ca);
    transports.push(transport);
    expect(transport.send(REGISTER)).toBe(true);

    await expect(session.negotiated).resolves.toMatchObject({
      protocol: 'TLSv1.3',
    });
    await expect(session.request).resolves.toMatch(/^REGISTER /);
  });

  it('still refuses the RSA server when its CA is not trusted', async () => {
    const session = await rsaServer({ key: chain.key, cert: chain.cert });
    sessions.push(session);

    await expect(connect(session.port, undefined)).rejects.toThrow();
  });
});
