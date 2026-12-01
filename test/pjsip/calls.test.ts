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
  recordingEngine,
  waitFor,
} from './engine';

/**
 * Calls through the PJSIP engine to the fixture's test extensions
 * (test/asterisk/README.md): the echo answered with Opus both ways and
 * encrypted (DTLS-SRTP, the preferred policy), 486 from the busy extension,
 * and hold and resume by re-INVITE (RFC 3264 8.4) with media after resuming.
 */

const Engine = engineConstructor();
const up = process.env.ATHENA_FIXTURE_UP === '1' && Engine !== undefined;
const maybeIt = up ? it : it.skip;

describe('calls through the PJSIP engine', () => {
  let recorded: ReturnType<typeof recordingEngine>;

  beforeAll(async () => {
    if (!up) return;
    recorded = recordingEngine(Engine!);
    recorded.engine.start(
      {
        username: '1001',
        domain: FIXTURE_HOST,
        transport: 'tcp',
        registerExpires: 60,
      },
      FIXTURE_PASSWORD,
      null,
    );
    await waitFor(
      () => recorded.registrations.some(r => r.state === 'registered'),
      'registration',
      15_000,
    );
  });

  afterEach(() => {
    if (up) recorded.engine.hangupAll();
  });

  afterAll(() => {
    if (up) recorded.engine.close();
  });

  const reached =
    (
      id: number,
      check: (state: ReturnType<typeof recorded.engine.call>) => boolean,
    ) =>
    () =>
      recorded.calls.some(c => c.id === id && check(c));

  maybeIt('carries encrypted Opus both ways on an echo call', async () => {
    const id = recorded.engine.placeCall('100');
    await waitFor(
      reached(id, c => c?.state === 'active'),
      'answer',
      15_000,
    );
    await waitFor(
      () => {
        const stats = recorded.engine.mediaStats(id);
        return stats.packetsSent > 20 && stats.packetsReceived > 20;
      },
      'media both ways',
      10_000,
    );
    expect(recorded.engine.mediaStats(id).codec).toBe('opus/48000');
    expect(recorded.engine.call(id)?.encrypted).toBe(true);
  });

  maybeIt('reports busy with its 486', async () => {
    const id = recorded.engine.placeCall('104');
    await waitFor(
      reached(id, c => c?.state === 'ended'),
      'the end',
      15_000,
    );
    const ended = recorded.calls.find(c => c.id === id && c.state === 'ended');
    expect(ended?.statusCode).toBe(486);
    expect(ended?.endedLocally).toBe(false);
  });

  maybeIt('holds and resumes with media after resuming', async () => {
    const id = recorded.engine.placeCall('100');
    await waitFor(
      reached(id, c => c?.state === 'active'),
      'answer',
      15_000,
    );
    recorded.engine.setHold(id, true);
    await waitFor(
      reached(id, c => c?.localHold === true),
      'hold',
      15_000,
    );
    recorded.engine.setHold(id, false);
    await waitFor(
      reached(id, c => c?.localHold === false && c.state === 'active'),
      'resume',
      15_000,
    );
    const received = recorded.engine.mediaStats(id).packetsReceived;
    await waitFor(
      () => recorded.engine.mediaStats(id).packetsReceived > received + 10,
      'media after resuming',
      10_000,
    );
  });
});
