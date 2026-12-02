//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the translation between the app and the PJSIP engine: an account
// becomes the engine's settings, a final response becomes the reason a call
// ended (RFC 3261 section 21, grouped as the JsSIP engine groups them), an
// answered call ends rather than fails, and a refused registration reads as
// the JsSIP engine words it.

import {
  accountSettings,
  callChanges,
  callState,
  dtmfMethod,
  endReason,
  haltFor,
  mediaSummary,
  registrationStatus,
  remoteParty,
} from '../src/sip/pjsipMapping';
import type { PjsipCall } from '../src/sip/pjsipTypes';
import type { Call, SipAccount } from '../src/types';

const account: SipAccount = {
  id: 'acct-1',
  name: 'Work',
  username: '1001',
  domain: 'example.com',
  transport: 'tls',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [],
  dtmfMode: 'auto',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

function reported(changes: Partial<PjsipCall> = {}): PjsipCall {
  return {
    id: 3,
    direction: 'outbound',
    state: 'active',
    remote: '<sip:100@example.com>',
    statusCode: 200,
    reason: 'OK',
    localHold: false,
    remoteHold: false,
    muted: false,
    endedLocally: false,
    encrypted: true,
    videoOffered: false,
    video: false,
    videoSending: false,
    ...changes,
  };
}

const call: Call = {
  id: 'c1',
  accountId: 'acct-1',
  direction: 'outbound',
  state: 'connecting',
  remoteUri: '100@example.com',
  hasVideo: false,
  muted: false,
  videoEnabled: false,
  speakerOn: false,
  createdAt: 0,
};

describe('accountSettings', () => {
  it('carries the account, with blank optional fields left out', () => {
    expect(
      accountSettings({
        ...account,
        authorizationUser: ' ',
        displayName: 'Desk',
        server: 'sip.example.com',
        port: 5061,
        outboundProxy: '',
      }),
    ).toEqual({
      username: '1001',
      domain: 'example.com',
      transport: 'tls',
      authorizationUser: undefined,
      displayName: 'Desk',
      server: 'sip.example.com',
      port: 5061,
      outboundProxy: undefined,
      registerExpires: 600,
      keepAliveInterval: 30,
      mediaEncryption: 'preferred',
      iceServers: [],
    });
  });

  it("gives a WebSocket account's URI to the engine, and no other account's", () => {
    const wsUri = ' wss://pbx.example.com:8089/ws ';
    expect(
      accountSettings({ ...account, transport: 'wss', wsUri }).websocketUri,
    ).toBe('wss://pbx.example.com:8089/ws');
    expect(
      accountSettings({ ...account, transport: 'ws', wsUri: 'ws://p/ws' })
        .websocketUri,
    ).toBe('ws://p/ws');
    expect(
      accountSettings({ ...account, transport: 'tls', wsUri }).websocketUri,
    ).toBeUndefined();
  });

  it('gives the engine one ICE server per URI, each with its credentials', () => {
    const settings = accountSettings(account, [
      { urls: 'stun:stun.example.com' },
      {
        urls: ['turn:turn.example.com', 'turns:turn.example.com:5349'],
        username: 'u',
        credential: 'p',
      },
    ]);
    expect(settings.iceServers).toEqual([
      {
        urls: 'stun:stun.example.com',
        username: undefined,
        credential: undefined,
      },
      { urls: 'turn:turn.example.com', username: 'u', credential: 'p' },
      { urls: 'turns:turn.example.com:5349', username: 'u', credential: 'p' },
    ]);
  });

  it("passes the account's media encryption, Preferred when it has none", () => {
    expect(
      accountSettings({ ...account, mediaEncryption: 'off' }).mediaEncryption,
    ).toBe('off');
    expect(
      accountSettings({ ...account, mediaEncryption: 'required' })
        .mediaEncryption,
    ).toBe('required');
    expect(accountSettings(account).mediaEncryption).toBe('preferred');
  });

  it("uses the account's own ICE servers unless given others", () => {
    const settings = accountSettings({
      ...account,
      iceServers: [{ urls: 'stun:a.example.com' }],
    });
    expect(settings.iceServers?.map(s => s.urls)).toEqual([
      'stun:a.example.com',
    ]);
  });
});

describe('remoteParty', () => {
  it('reads a quoted display name and strips URI parameters (RFC 3261 25.1 name-addr)', () => {
    expect(
      remoteParty('"Alice \\"A\\" Smith" <sip:1001@example.com;transport=tcp>'),
    ).toEqual({ uri: '1001@example.com', displayName: 'Alice "A" Smith' });
  });

  it('reads an unquoted display name', () => {
    expect(remoteParty('Bob <sips:bob@example.com>')).toEqual({
      uri: 'bob@example.com',
      displayName: 'Bob',
    });
  });

  it('has no display name for a bare name-addr or addr-spec', () => {
    expect(remoteParty('<sip:1002@example.com>')).toEqual({
      uri: '1002@example.com',
      displayName: undefined,
    });
    expect(remoteParty(' sip:1003@example.com;user=phone ')).toEqual({
      uri: '1003@example.com',
    });
  });
});

describe('dtmfMethod', () => {
  it.each([
    ['rfc4733', 'rfc4733'],
    ['rfc2833', 'rfc4733'],
    ['info', 'info'],
    ['auto', 'automatic'],
    ['inband', 'automatic'],
    [undefined, 'automatic'],
  ] as const)('sends %s as %s', (mode, method) => {
    expect(dtmfMethod(mode)).toBe(method);
  });
});

describe('registrationStatus', () => {
  it('stamps a registration', () => {
    expect(
      registrationStatus(
        { state: 'registered', statusCode: 200, reason: 'OK' },
        { state: 'registering' },
        42,
      ),
    ).toEqual({ state: 'registered', statusCode: 200, registeredAt: 42 });
  });

  it('words a refused password as the JsSIP engine does (401 and 407)', () => {
    for (const statusCode of [401, 407]) {
      expect(
        registrationStatus(
          { state: 'failed', statusCode, reason: 'Unauthorized' },
          { state: 'registered', registeredAt: 7 },
        ),
      ).toEqual({
        state: 'failed',
        statusCode,
        reason: 'Username or password refused',
        registeredAt: 7,
      });
    }
  });

  it("keeps the server's reason otherwise, or says it failed", () => {
    expect(
      registrationStatus(
        { state: 'failed', statusCode: 503, reason: 'Service Unavailable' },
        { state: 'registering' },
      ).reason,
    ).toBe('Service Unavailable');
    expect(
      registrationStatus(
        { state: 'failed', statusCode: 0, reason: '' },
        { state: 'registering' },
      ),
    ).toEqual({ state: 'failed', reason: 'Registration failed' });
  });

  it("waits out a 403's Retry-After (RFC 3261 20.33), and only a 403's", () => {
    const forbidden = {
      state: 'failed' as const,
      statusCode: 403,
      reason: 'Forbidden',
    };
    expect(
      registrationStatus(
        { ...forbidden, retryAfter: 30 },
        { state: 'registering' },
        1_000,
      ),
    ).toMatchObject({
      reason: 'Refused by the server; retrying in 30 s',
      retryAt: 31_000,
    });
    expect(haltFor({ ...forbidden, retryAfter: -1 })?.retryAt).toBeUndefined();
    expect(
      haltFor({ ...forbidden, statusCode: 503, retryAfter: 30 }),
    ).toBeUndefined();
    expect(
      haltFor({ state: 'registered', statusCode: 200, reason: 'OK' }),
    ).toBeUndefined();
  });

  it('reports an unregistration as nothing more', () => {
    expect(
      registrationStatus(
        { state: 'unregistered', statusCode: 0, reason: '' },
        { state: 'registered', registeredAt: 7 },
      ),
    ).toEqual({ state: 'unregistered' });
  });
});

describe('callState', () => {
  it.each([
    ['calling', 'connecting'],
    ['early', 'ringing'],
    ['ringing', 'ringing'],
    ['answering', 'answering'],
  ] as const)('reads %s as %s', (state, expected) => {
    expect(callState(reported({ state }), false)).toBe(expected);
  });

  it('tells our hold from the far end holding us (RFC 3264 8.4)', () => {
    expect(callState(reported(), true)).toBe('active');
    expect(callState(reported({ localHold: true }), true)).toBe('held');
    expect(
      callState(reported({ localHold: true, remoteHold: true }), true),
    ).toBe('held');
    expect(callState(reported({ remoteHold: true }), true)).toBe('remote-held');
  });

  it('ends an answered call, and fails one that never was', () => {
    expect(callState(reported({ state: 'ended' }), true)).toBe('ended');
    expect(callState(reported({ state: 'ended' }), false)).toBe('failed');
  });
});

describe('endReason', () => {
  it.each([
    [486, 'busy'],
    [600, 'busy'],
    [403, 'rejected'],
    [603, 'rejected'],
    [487, 'cancelled'],
    [404, 'unavailable'],
    [604, 'unavailable'],
    [410, 'unavailable'],
    [430, 'unavailable'],
    [480, 'unavailable'],
    [408, 'no-answer'],
    [503, 'network-error'],
    [488, 'error'],
    [500, 'error'],
  ] as const)(
    'reads an unanswered call ending %i as %s',
    (statusCode, reason) => {
      expect(endReason(reported({ state: 'ended', statusCode }), false)).toBe(
        reason,
      );
    },
  );

  it('says who hung up an answered call', () => {
    expect(
      endReason(reported({ state: 'ended', endedLocally: true }), true),
    ).toBe('local-hangup');
    expect(endReason(reported({ state: 'ended' }), true)).toBe('remote-hangup');
  });

  it('blames the network for an answered call lost to a timeout or the transport', () => {
    for (const statusCode of [408, 503]) {
      expect(
        endReason(
          reported({ state: 'ended', statusCode, endedLocally: true }),
          true,
        ),
      ).toBe('network-error');
    }
  });
});

describe('callChanges', () => {
  it('stamps the answer once', () => {
    expect(callChanges(call, reported(), 5)).toEqual({
      state: 'active',
      muted: false,
      hasVideo: false,
      videoEnabled: false,
      answeredAt: 5,
    });
    expect(
      callChanges({ ...call, answeredAt: 5 }, reported({ muted: true }), 9),
    ).toEqual({
      state: 'active',
      muted: true,
      hasVideo: false,
      videoEnabled: false,
    });
  });

  it('keeps the response that failed a call when the far end sent it', () => {
    expect(
      callChanges(
        call,
        reported({ state: 'ended', statusCode: 486, reason: 'Busy Here' }),
        9,
      ),
    ).toEqual({
      state: 'failed',
      muted: false,
      hasVideo: false,
      videoEnabled: false,
      endedAt: 9,
      endReason: 'busy',
      endedLocally: false,
      endStatus: { code: 486, phrase: 'Busy Here' },
    });
  });

  it('has no response for a call this side declined', () => {
    const changes = callChanges(
      { ...call, direction: 'inbound' },
      reported({
        direction: 'inbound',
        state: 'ended',
        statusCode: 603,
        reason: 'Decline',
        endedLocally: true,
      }),
    );
    expect(changes.endReason).toBe('rejected');
    expect(changes.endedLocally).toBe(true);
    expect(changes.endStatus).toBeUndefined();
  });

  it('does not count a network failure as this side ending the call', () => {
    const changes = callChanges(
      { ...call, answeredAt: 1 },
      reported({ state: 'ended', statusCode: 503, endedLocally: true }),
    );
    expect(changes).toMatchObject({
      state: 'ended',
      endReason: 'network-error',
      endedLocally: false,
    });
    expect(changes.endStatus).toBeUndefined();
  });

  it('marks our own hang-up of an answered call', () => {
    expect(
      callChanges(
        { ...call, answeredAt: 1 },
        reported({ state: 'ended', endedLocally: true }),
      ),
    ).toMatchObject({
      state: 'ended',
      endReason: 'local-hangup',
      endedLocally: true,
    });
  });
});

describe('mediaSummary', () => {
  it('says what left, what arrived, what was lost and how', () => {
    expect(
      mediaSummary(
        {
          packetsSent: 250,
          packetsReceived: 0,
          packetsLost: 0,
          jitterMs: 0,
          codec: 'PCMU/8000',
          publishedAddress: '203.0.113.9:4002',
        },
        false,
      ),
    ).toBe(
      'PCMU/8000 rtp out=250 in=0 lost=0 jitter=0.0ms at=203.0.113.9:4002',
    );
  });

  it('says so when there is no codec or address yet', () => {
    expect(
      mediaSummary(
        {
          packetsSent: 0,
          packetsReceived: 0,
          packetsLost: 0,
          jitterMs: 0,
          codec: '',
          publishedAddress: '',
        },
        true,
      ),
    ).toBe('no codec srtp out=0 in=0 lost=0 jitter=0.0ms at=?');
  });
});
