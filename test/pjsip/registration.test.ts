//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import {
  engineConstructor,
  FIXTURE_HOST,
  FIXTURE_PASSWORD,
  fixtureCaPem,
  recordingEngine,
  waitFor,
  type PjsipAccountSettings,
} from './engine';

/**
 * Registration against the Asterisk fixture through the PJSIP engine, the
 * scenarios `test:integration` runs on JsSIP (RFC 3261 section 10): 200 on
 * every transport, WebSocket included (RFC 7118), a 401 for a wrong password reported as a
 * failure, a server that is not there reported without throwing, and an
 * unregistration.
 */

const Engine = engineConstructor();
const up = process.env.ATHENA_FIXTURE_UP === '1' && Engine !== undefined;
const maybeIt = up ? it : it.skip;

if (!Engine) {
  console.warn(
    '\n  build/native/engine.node is not built - the PJSIP suite is skipped. See test/pjsip/engine.ts.\n',
  );
}

function account(
  transport: PjsipAccountSettings['transport'],
  port?: number,
): PjsipAccountSettings {
  return {
    username: '1001',
    domain: FIXTURE_HOST,
    transport,
    port,
    registerExpires: 60,
  };
}

describe('registration through the PJSIP engine', () => {
  let recorded: ReturnType<typeof recordingEngine>;

  beforeAll(() => {
    if (up) recorded = recordingEngine(Engine!);
  });

  afterEach(() => {
    if (up) {
      recorded.engine.stop();
      recorded.registrations.length = 0;
    }
  });

  afterAll(() => {
    if (up) recorded.engine.close();
  });

  const reached = (state: string) =>
    recorded.registrations.some(r => r.state === state);

  it.each(['udp', 'tcp'] as const)('registers over %s', async transport => {
    if (!up) return;
    recorded.engine.start(account(transport), FIXTURE_PASSWORD, null);
    await waitFor(
      () => reached('registered'),
      `${transport} registration`,
      15_000,
    );
    expect(recorded.engine.registration().statusCode).toBe(200);
  });

  maybeIt(
    'registers over tls, verifying the fixture against its CA',
    async () => {
      const ca = fixtureCaPem();
      expect(ca).toBeDefined();
      recorded.engine.start(account('tls'), FIXTURE_PASSWORD, ca!);
      await waitFor(() => reached('registered'), 'tls registration', 15_000);
      expect(recorded.engine.registration().statusCode).toBe(200);
    },
  );

  maybeIt('registers over ws (RFC 7118)', async () => {
    recorded.engine.start(
      { ...account('ws'), websocketUri: `ws://${FIXTURE_HOST}:8088/ws` },
      FIXTURE_PASSWORD,
      null,
    );
    await waitFor(() => reached('registered'), 'ws registration', 15_000);
    expect(recorded.engine.registration().statusCode).toBe(200);
  });

  maybeIt(
    'registers over wss, verifying the fixture against its CA',
    async () => {
      const ca = fixtureCaPem();
      expect(ca).toBeDefined();
      recorded.engine.start(
        { ...account('wss'), websocketUri: `wss://${FIXTURE_HOST}:8089/ws` },
        FIXTURE_PASSWORD,
        ca!,
      );
      await waitFor(() => reached('registered'), 'wss registration', 15_000);
      expect(recorded.engine.registration().statusCode).toBe(200);
    },
  );

  maybeIt(
    'hands over each SIP message with its transport while traced',
    async () => {
      recorded.messages.length = 0;
      recorded.engine.setMessageTrace(true);
      recorded.engine.start(
        { ...account('ws'), websocketUri: `ws://${FIXTURE_HOST}:8088/ws` },
        FIXTURE_PASSWORD,
        null,
      );
      await waitFor(() => reached('registered'), 'ws registration', 15_000);
      recorded.engine.setMessageTrace(false);
      await waitFor(
        () =>
          recorded.messages.some(
            m => m.direction === 'received' && m.text.startsWith('SIP/2.0 200'),
          ),
        'the 200 in the trace',
      );
      expect(recorded.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            direction: 'sent',
            transport: 'WS',
            text: expect.stringMatching(/^REGISTER sip:/),
          }),
        ]),
      );
    },
  );

  maybeIt('reports a wrong password as a 401 failure', async () => {
    recorded.engine.start(account('tcp'), 'wrong-password', null);
    await waitFor(() => reached('failed'), 'failure', 15_000);
    expect(
      recorded.registrations.find(r => r.state === 'failed')?.statusCode,
    ).toBe(401);
  });

  maybeIt(
    'reports an unreachable server as a failure without throwing',
    async () => {
      // Port 9 is discard: the host is there, nothing speaks SIP.
      expect(() =>
        recorded.engine.start(account('tcp', 9), FIXTURE_PASSWORD, null),
      ).not.toThrow();
      await waitFor(() => reached('failed'), 'transport failure', 20_000);
      expect(recorded.engine.registration().state).not.toBe('registered');
    },
  );

  maybeIt('unregisters on request', async () => {
    recorded.engine.start(account('tcp'), FIXTURE_PASSWORD, null);
    await waitFor(() => reached('registered'), 'registration', 15_000);
    recorded.engine.unregister();
    await waitFor(() => reached('unregistered'), 'unregistration', 10_000);
    expect(recorded.engine.registration().state).toBe('unregistered');
  });
});
