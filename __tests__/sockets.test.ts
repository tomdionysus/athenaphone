//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The socket injection point: the app uses the React Native UDP and TCP
 * modules unless something else is installed, a harness can swap in its own
 * sockets, a reset restores the app's so one test cannot leak into the
 * next, and the TLS factory passes a private CA only when one is given.
 */

import dgram from 'react-native-udp';
import TcpSocket from 'react-native-tcp-socket';

import {
  reactNativeSockets,
  resetSocketFactories,
  setSocketFactories,
  sockets,
  type SocketFactories,
} from '../src/sip/transports/sockets';

const PEM =
  '-----BEGIN CERTIFICATE-----\nMIIBexample\n-----END CERTIFICATE-----\n';

afterEach(() => {
  resetSocketFactories();
  jest.clearAllMocks();
});

describe('socket factories', () => {
  it('uses the React Native sockets by default', () => {
    expect(sockets()).toBe(reactNativeSockets);
  });

  it('uses installed factories until reset', () => {
    const custom = {} as SocketFactories;

    setSocketFactories(custom);
    expect(sockets()).toBe(custom);

    resetSocketFactories();
    expect(sockets()).toBe(reactNativeSockets);
  });
});

describe('reactNativeSockets', () => {
  it('creates an IPv4 datagram socket', () => {
    const socket = reactNativeSockets.createDatagram();

    expect(dgram.createSocket).toHaveBeenCalledWith({ type: 'udp4' });
    expect(socket).toBeDefined();
  });

  it('connects a TCP stream to the host and port', () => {
    const onReady = jest.fn();

    reactNativeSockets.connectStream(
      { host: '192.0.2.10', port: 5060, ca: PEM },
      onReady,
    );

    expect(TcpSocket.createConnection).toHaveBeenCalledWith(
      { host: '192.0.2.10', port: 5060 },
      onReady,
    );
    expect(onReady).toHaveBeenCalled();
  });

  it('connects TLS with a private CA when one is given', () => {
    const onReady = jest.fn();

    reactNativeSockets.connectTls(
      { host: 'pbx.example.com', port: 5061, ca: PEM },
      onReady,
    );

    expect(TcpSocket.connectTLS).toHaveBeenCalledWith(
      { host: 'pbx.example.com', port: 5061, ca: PEM },
      onReady,
    );
  });

  it('connects TLS against the system roots when no CA is given', () => {
    const onReady = jest.fn();

    reactNativeSockets.connectTls(
      { host: 'pbx.example.com', port: 5061 },
      onReady,
    );

    const [options] = jest.mocked(TcpSocket.connectTLS).mock.calls[0];
    expect(options).toEqual({ host: 'pbx.example.com', port: 5061 });
    expect(options).not.toHaveProperty('ca');
  });
});
