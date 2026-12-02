//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import { PjsipClient } from '../../src/sip/PjsipClient';
import { sipTrace } from '../../src/sip/SipTrace';
import type { Call, RegistrationStatus } from '../../src/types';
import { liveEngines } from '../pjsip/liveEngines';
import {
  FIXTURE_HOST,
  FIXTURE_PASSWORD,
  fixtureAccount,
  PORTS,
  waitFor,
} from './fixture';
import { startRelay, type Relay } from './relay';

/**
 * The outbound proxy and the keep-alives an account names, seen on the wire
 * through a relay standing where the proxy would (relay.ts).
 *
 * PJSIP only: these are two of the JsSIP gaps the engine swap closes, and
 * JsSIP's unit suite holds them as it.todo until step 8 removes it.
 */

const available = process.env.ATHENA_FIXTURE_UP === '1';
const engine = liveEngines().find(e => e.name === 'PJSIP')!;
const up = available && engine.available;
const maybeIt = up ? it : it.skip;

// A domain that cannot resolve (RFC 6761 section 6.4): requests reach the
// fixture only by way of the proxy.
const UNROUTABLE = 'fixture.invalid';

describe('routing and keep-alives on PJSIP', () => {
  let relay: Relay;

  beforeEach(async () => {
    if (up) relay = await startRelay(FIXTURE_HOST, PORTS.tcp);
  });

  afterEach(async () => {
    await engine.stopAll();
    if (up) await relay.close();
  });

  afterAll(() => engine.close());

  // The proxy is a pre-loaded route for requests outside a dialog (RFC 3261
  // 8.1.2). Inside one, requests follow the route set the answer's
  // Record-Route gave (12.1.2, 12.2.1.1); Asterisk adds none, so they go to
  // its Contact, and a proxy that wants them must Record-Route itself.
  maybeIt(
    'sends requests outside a dialog through the outbound proxy, and those inside it by the route set (RFC 3261 8.1.2, 12.2.1.1)',
    async () => {
      const client = engine.client();
      const statuses: RegistrationStatus[] = [];
      const calls: Call[] = [];
      client.on('registration', status => statuses.push(status));
      client.on('call:update', call => calls.push(call));
      client.on('call:ended', call => calls.push(call));

      await client.start(
        {
          ...fixtureAccount('tcp'),
          domain: UNROUTABLE,
          port: undefined,
          outboundProxy: `127.0.0.1:${relay.port}`,
          iceServers: [],
          mediaEncryption: 'off',
        },
        FIXTURE_PASSWORD,
      );
      await waitFor(
        () => statuses.some(s => s.state === 'registered'),
        'registration through the proxy',
        15_000,
      );
      expect(client.registrationStatus.statusCode).toBe(200);

      // The echo extension (test/asterisk/README.md).
      const call = await client.placeCall('100');
      await waitFor(
        () => calls.some(c => c.id === call.id && c.state === 'active'),
        'the echo call answered',
        15_000,
      );
      client.hangup(call.id);
      await waitFor(
        () => calls.some(c => c.id === call.id && c.state === 'ended'),
        'the echo call ended',
        15_000,
      );

      const requests = relay.messages.filter(l => !l.startsWith('SIP/2.0'));
      expect(requests.filter(l => l.startsWith('REGISTER ')).length).toBe(
        2, // the first, and the answer to the challenge
      );
      // The INVITE names the account's domain as its target: the proxy is a
      // route, not the destination.
      const invites = requests.filter(l => l.startsWith('INVITE '));
      expect(invites.length).toBeGreaterThan(0);
      for (const line of invites) {
        expect(line).toMatch(new RegExp(`^INVITE sip:100@${UNROUTABLE}[;> ]`));
      }

      // Nothing inside the dialog reached the proxy. The BYE goes out as the
      // call ends; a second is ample for it to have arrived if it came here.
      await expect(
        waitFor(
          () => relay.messages.some(l => /^(BYE|UPDATE) /.test(l)),
          'an in-dialog request at the proxy',
          1_000,
        ),
      ).rejects.toThrow(/Timed out/);
    },
    40_000,
  );

  maybeIt(
    "sends CRLF keep-alives at the account's interval on a stream (RFC 5626 4.4.1)",
    async () => {
      const client = engine.client();
      const statuses: RegistrationStatus[] = [];
      client.on('registration', status => statuses.push(status));

      const interval = 2;
      await client.start(
        {
          ...fixtureAccount('tcp'),
          port: relay.port,
          keepAliveInterval: interval,
          iceServers: [],
        },
        FIXTURE_PASSWORD,
      );
      await waitFor(
        () => statuses.some(s => s.state === 'registered'),
        'registration',
        15_000,
      );

      await waitFor(
        () => relay.pings.length >= 3,
        'three CRLF keep-alives',
        interval * 1000 * 4 + 2000,
      );
      const ms = interval * 1000;
      // PJSIP pings a connection once it has been idle for the interval,
      // checking on a timer of that period, so other traffic can put a ping
      // off by up to one more interval but never leave the flow idle for two.
      const idle = relay.sent.slice(1).map((at, i) => at - relay.sent[i]);
      for (const gap of idle) {
        expect(gap).toBeLessThan(2 * ms);
      }
      // With nothing else on the flow, one ping follows another at the
      // account's interval.
      const pingToPing = relay.sent
        .slice(1)
        .map((at, i) => ({ at, before: relay.sent[i] }))
        .filter(
          ({ at, before }) =>
            relay.pings.includes(at) && relay.pings.includes(before),
        )
        .map(({ at, before }) => at - before);
      expect(pingToPing.length).toBeGreaterThan(0);
      for (const gap of pingToPing) {
        expect(gap).toBeGreaterThan(0.8 * ms);
        expect(gap).toBeLessThan(1.2 * ms);
      }
      // The pong is the registrar's to send, and Asterisk sends none; the
      // phone's part is the ping.
    },
    40_000,
  );
  // A request within 200 bytes of the path MTU, or over 1300 bytes where
  // that is unknown, goes over a congestion-controlled transport rather than
  // UDP (RFC 3261 18.1.1). A video offer with ICE and DTLS-SRTP is well over.
  maybeIt(
    'sends a request over 1300 bytes by TCP on a UDP account (RFC 3261 18.1.1)',
    async () => {
      const client = engine.client() as PjsipClient;
      const statuses: RegistrationStatus[] = [];
      const calls: Call[] = [];
      client.on('registration', status => statuses.push(status));
      client.on('call:update', call => calls.push(call));
      client.on('call:ended', call => calls.push(call));
      sipTrace.clear();
      sipTrace.setEnabled(true);
      client.setTrace(true);
      try {
        await client.start(
          { ...fixtureAccount('udp'), iceServers: [] },
          FIXTURE_PASSWORD,
        );
        await waitFor(
          () => statuses.some(s => s.state === 'registered'),
          'registration',
          15_000,
        );

        const call = await client.placeCall('100', { video: true });
        await waitFor(
          () => calls.some(c => c.id === call.id && c.state === 'active'),
          'the echo call answered',
          15_000,
        );
        client.hangup(call.id);
        await waitFor(
          () => calls.some(c => c.id === call.id && c.state === 'ended'),
          'the echo call ended',
          15_000,
        );

        const sent = sipTrace
          .all()
          .filter(e => e.direction === 'sent' && !e.summary.startsWith('SIP/'));
        const large = sent.filter(e => e.bytes > 1300);
        expect(large.map(e => e.summary)).toEqual(
          expect.arrayContaining([expect.stringMatching(/^INVITE /)]),
        );
        for (const entry of large) {
          expect({
            request: entry.summary,
            transport: entry.transport,
          }).toEqual({
            request: entry.summary,
            transport: 'TCP',
          });
        }
        // Requests outside the call stay on the account's transport; inside
        // it they follow the Contact the answer came with.
        const registers = sent.filter(e => e.summary.startsWith('REGISTER '));
        expect(registers.length).toBeGreaterThan(0);
        expect(registers.every(e => e.transport === 'UDP')).toBe(true);
      } finally {
        client.setTrace(false);
        sipTrace.setEnabled(false);
      }
    },
    40_000,
  );
});
