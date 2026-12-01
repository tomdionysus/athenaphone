//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The end-of-call message for every ending callOutcome.test.ts does not
 * reach: phone words rather than SIP's for each reason, a cancel the user
 * made is not a failure, the server's response is kept as the detail, and
 * an outgoing call that failed stays on screen.
 */

import type { Call } from '../src/types';
import {
  describeOutcome,
  isDeclined,
  shouldHoldOutcome,
  wasMissed,
} from '../src/utils/callOutcome';

function call(changes: Partial<Call>): Call {
  return {
    id: 'c1',
    accountId: 'a1',
    direction: 'outbound',
    state: 'failed',
    remoteUri: '1002',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: 1_000,
    ...changes,
  };
}

describe('describeOutcome, answered calls', () => {
  it('calls a transfer a normal ending, with the call length', () => {
    expect(
      describeOutcome(
        call({ endReason: 'transferred', answeredAt: 2_000, endedAt: 32_000 }),
      ),
    ).toEqual({ headline: 'Transferred', detail: '0:30', failed: false });
  });

  it('gives no length when the end time is not known', () => {
    expect(
      describeOutcome(call({ endReason: 'local-hangup', answeredAt: 2_000 })),
    ).toEqual({ headline: 'Call ended', detail: undefined, failed: false });
  });

  it('gives the length of a dropped connection', () => {
    expect(
      describeOutcome(
        call({ endReason: 'network-error', answeredAt: 2_000, endedAt: 9_000 }),
      ),
    ).toEqual({ headline: 'Connection lost', detail: '0:07', failed: true });
  });
});

describe('describeOutcome, calls never answered', () => {
  it('says the far end declined, with its response', () => {
    expect(
      describeOutcome(
        call({
          endReason: 'rejected',
          endStatus: { code: 603, phrase: 'Decline' },
        }),
      ),
    ).toEqual({ headline: 'Declined', detail: '603 Decline', failed: true });
  });

  it('keeps the server response for busy and no answer', () => {
    expect(
      describeOutcome(
        call({
          endReason: 'busy',
          endStatus: { code: 486, phrase: 'Busy Here' },
        }),
      ).detail,
    ).toBe('486 Busy Here');
    expect(
      describeOutcome(
        call({
          endReason: 'no-answer',
          endStatus: { code: 408, phrase: 'Request Timeout' },
        }),
      ).detail,
    ).toBe('408 Request Timeout');
  });

  it('says it could not connect, with the response or a plain reason', () => {
    expect(
      describeOutcome(
        call({
          endReason: 'network-error',
          endStatus: { code: 503, phrase: 'Service Unavailable' },
        }),
      ),
    ).toEqual({
      headline: 'Could not connect',
      detail: '503 Service Unavailable',
      failed: true,
    });
    expect(describeOutcome(call({ endReason: 'network-error' }))).toEqual({
      headline: 'Could not connect',
      detail: 'No response from the server',
      failed: true,
    });
  });

  it('does not call a cancel or a local hang-up before answer a failure', () => {
    for (const endReason of ['cancelled', 'local-hangup'] as const) {
      expect(describeOutcome(call({ endReason }))).toEqual({
        headline: 'Cancelled',
        failed: false,
      });
    }
  });

  it('shows a status with an empty reason phrase as just its code', () => {
    expect(
      describeOutcome(
        call({ endReason: 'error', endStatus: { code: 500, phrase: '' } }),
      ).detail,
    ).toBe('500');
  });

  it('falls back to a generic failure with no detail when nothing is known', () => {
    expect(describeOutcome(call({}))).toEqual({
      headline: 'Call failed',
      detail: undefined,
      failed: true,
    });
  });
});

describe('declined and missed', () => {
  it('calls an inbound call the user turned down declined, not missed', () => {
    const declined = call({
      direction: 'inbound',
      endReason: 'rejected',
      endedLocally: true,
    });
    expect(isDeclined(declined)).toBe(true);
    expect(wasMissed(declined)).toBe(false);
    expect(shouldHoldOutcome(declined)).toBe(false);
  });

  it('calls an inbound call that rang out or was cancelled missed', () => {
    for (const endReason of ['cancelled', 'no-answer'] as const) {
      const rangOut = call({ direction: 'inbound', endReason });
      expect(isDeclined(rangOut)).toBe(false);
      expect(wasMissed(rangOut)).toBe(true);
    }
  });

  it('calls neither an answered inbound call nor an outgoing one missed', () => {
    expect(wasMissed(call({ direction: 'inbound', answeredAt: 2_000 }))).toBe(
      false,
    );
    expect(wasMissed(call({ endReason: 'no-answer' }))).toBe(false);
    // The far end declining our call is not a call we declined.
    expect(isDeclined(call({ endReason: 'rejected' }))).toBe(false);
  });
});

describe('shouldHoldOutcome', () => {
  it('holds an outgoing call that failed before answer', () => {
    expect(shouldHoldOutcome(call({ endReason: 'unavailable' }))).toBe(true);
  });

  it('lets the screen go when the user ended an answered inbound call', () => {
    expect(
      shouldHoldOutcome(
        call({ direction: 'inbound', answeredAt: 2_000, endedLocally: true }),
      ),
    ).toBe(false);
  });
});
