//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// The life of a call through SipClient: an outgoing INVITE and its
// progress, an incoming INVITE refused with 488 when its offer cannot be
// answered (RFC 3261 21.4.26), answer, decline with 486 or 603, hang-up,
// the end reason and final response recorded for each way a call ends,
// remote media surfacing, the ICE wait cut short, and capture released at
// the end.

import { mediaDevices } from 'react-native-webrtc';

import type { Call, SipAccount } from '../src/types';

jest.mock('jssip', () => {
  const { EventEmitter: Emitter } = require('node:events');

  class RTCSession extends Emitter {
    ended = false;
    connection: unknown = undefined;
    remote_identity = {
      uri: { toString: () => 'sip:3003@example.com' },
      display_name: 'Example Caller',
    };
    terminate = jest.fn((_options?: unknown) => {
      this.ended = true;
    });
    answer = jest.fn();
    isEnded(): boolean {
      return this.ended;
    }
  }

  class UA extends Emitter {
    static instances: UA[] = [];
    config: Record<string, unknown>;
    stopped = false;
    connected = true;
    sessions: RTCSession[] = [];
    register = jest.fn();
    unregister = jest.fn();
    call = jest.fn((uri: string) => {
      const session = new RTCSession();
      session.remote_identity = {
        uri: { toString: () => uri },
        display_name: '',
      };
      this.sessions.push(session);
      return session;
    });

    constructor(config: Record<string, unknown>) {
      super();
      this.config = config;
      UA.instances.push(this);
    }

    start(): void {}

    stop(): void {
      this.stopped = true;
      this.emit('disconnected', { error: false });
    }

    isConnected(): boolean {
      return this.connected && !this.stopped;
    }
  }

  return { UA, RTCSession, WebSocketInterface: jest.fn() };
});

jest.mock('../src/sip/SipTrace', () => ({
  sipTrace: {
    traceSocket: (socket: unknown) => socket,
    watchPeerConnection: jest.fn(),
  },
}));

jest.mock('../src/sip/ClientConfig', () => {
  const actual = jest.requireActual('../src/sip/ClientConfig');
  const mocked = {
    fetchClientConfig: jest.fn(),
    usableIceServers: jest.fn((servers: unknown) => servers),
  };
  return {
    ...mocked,
    // The real lookup, over the mocked request and filter.
    accountIceServers: (account: unknown, password: string) =>
      actual.accountIceServers(account, password, mocked),
  };
});

interface FakeSession {
  ended: boolean;
  connection: unknown;
  remote_identity: { uri: { toString(): string }; display_name: string };
  terminate: jest.Mock;
  answer: jest.Mock;
  emit(event: string, data?: unknown): boolean;
}

interface FakeUa {
  connected: boolean;
  sessions: FakeSession[];
  call: jest.Mock;
  emit(event: string, data?: unknown): boolean;
}

const jssip = jest.requireMock('jssip') as {
  UA: { instances: FakeUa[] };
  RTCSession: new () => FakeSession;
};

import { fetchClientConfig } from '../src/sip/ClientConfig';
import { SipClient } from '../src/sip/SipClient';
import { sipTrace } from '../src/sip/SipTrace';

const account: SipAccount = {
  id: 'fixture',
  name: 'Fixture',
  username: '1001',
  domain: 'example.com',
  transport: 'tcp',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [{ urls: 'stun:192.0.2.20:3478' }],
  dtmfMode: 'auto',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

const NOW = 1_700_000_000_000;

function offer(video = false): string {
  return [
    'v=0',
    'o=- 1 1 IN IP4 192.0.2.10',
    's=-',
    'c=IN IP4 192.0.2.10',
    't=0 0',
    'm=audio 49170 UDP/TLS/RTP/SAVPF 111',
    'a=fingerprint:sha-256 AB:CD:EF',
    ...(video ? ['m=video 49172 UDP/TLS/RTP/SAVPF 96'] : []),
    '',
  ].join('\r\n');
}

interface FakeTrack {
  kind: string;
  enabled: boolean;
  stop: jest.Mock;
}

interface FakeStream {
  id: string;
  tracks: FakeTrack[];
  getTracks(): FakeTrack[];
  getVideoTracks(): FakeTrack[];
  release: jest.Mock;
}

let streamCount = 0;

function fakeStream(kinds: string[], id = `stream-${++streamCount}`) {
  const tracks: FakeTrack[] = kinds.map(kind => ({
    kind,
    enabled: true,
    stop: jest.fn(),
  }));
  const stream: FakeStream = {
    id,
    tracks,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter(track => track.kind === 'video'),
    release: jest.fn(),
  };
  return stream;
}

const getUserMedia = mediaDevices.getUserMedia as unknown as jest.Mock;

/** A peer connection that remembers its listeners so a test can fire them. */
function fakePeerConnection() {
  const listeners: Record<string, (event: unknown) => void> = {};
  return {
    listeners,
    addEventListener: jest.fn(
      (type: string, listener: (event: unknown) => void) => {
        listeners[type] = listener;
      },
    ),
  };
}

interface Harness {
  client: SipClient;
  ua: FakeUa;
  news: Call[];
  updates: Call[];
  ended: Call[];
  streams: unknown[];
}

async function started(overrides: Partial<SipAccount> = {}): Promise<Harness> {
  const client = new SipClient();
  await client.start({ ...account, ...overrides }, 'secret');
  const harness: Harness = {
    client,
    ua: jssip.UA.instances[jssip.UA.instances.length - 1],
    news: [],
    updates: [],
    ended: [],
    streams: [],
  };
  client.on('call:new', call => harness.news.push(call));
  client.on('call:update', call => harness.updates.push(call));
  client.on('call:ended', call => harness.ended.push(call));
  client.on('call:streams', streams => harness.streams.push(streams));
  return harness;
}

/** An inbound INVITE; returns the session and the call it became, if any. */
function ring(
  harness: Harness,
  body: string | undefined = offer(),
  prepare?: (session: FakeSession) => void,
): { session: FakeSession; call?: Call } {
  const session = new jssip.RTCSession();
  prepare?.(session);
  const before = harness.news.length;
  harness.ua.emit('newRTCSession', {
    originator: 'remote',
    session,
    request: { body },
  });
  return { session, call: harness.news[before] };
}

async function dial(
  harness: Harness,
  target = '2002',
  options = {},
): Promise<{ session: FakeSession; call: Call }> {
  const call = await harness.client.placeCall(target, options);
  const session = harness.ua.sessions[harness.ua.sessions.length - 1];
  return { session, call };
}

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.clearAllMocks();
  jssip.UA.instances.length = 0;
  getUserMedia.mockImplementation(async (constraints: { video: unknown }) =>
    fakeStream(constraints.video ? ['audio', 'video'] : ['audio']),
  );
  (sipTrace.watchPeerConnection as jest.Mock).mockImplementation(() =>
    jest.fn(),
  );
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SipClient.placeCall', () => {
  it('refuses to dial with no account active', async () => {
    const client = new SipClient();
    await expect(client.placeCall('2002')).rejects.toThrow(
      'No SIP account is active',
    );
  });

  it('refuses to dial while the transport is down', async () => {
    const harness = await started();
    harness.ua.connected = false;
    await expect(harness.client.placeCall('2002')).rejects.toThrow(
      'Not connected to the SIP server',
    );
    expect(harness.ua.call).not.toHaveBeenCalled();
  });

  it('sends an audio INVITE to the extension at the account domain', async () => {
    const harness = await started({ extraHeaders: ['X-Account: 1'] });
    const { call } = await dial(harness, '2002', {
      extraHeaders: ['X-Call: 2'],
    });

    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    const [uri, options] = harness.ua.call.mock.calls[0];
    expect(uri).toBe('sip:2002@example.com');
    expect(options).toMatchObject({
      pcConfig: { iceServers: account.iceServers },
      rtcOfferConstraints: {
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      },
      extraHeaders: ['X-Account: 1', 'X-Call: 2'],
    });

    expect(call).toMatchObject({
      accountId: 'fixture',
      direction: 'outbound',
      state: 'connecting',
      remoteUri: '2002@example.com',
      hasVideo: false,
      videoEnabled: false,
      speakerOn: false,
      muted: false,
      createdAt: NOW,
    });
    expect(options.mediaStream.id).toBe(call.localStreamId);
    expect(harness.news).toEqual([call]);
    expect(harness.streams).toEqual([
      { callId: call.id, local: options.mediaStream },
    ]);
    expect(harness.client.calls).toEqual([call]);
    expect(harness.client.getCall(call.id)).toEqual(call);
    expect(harness.client.getLocalStream(call.id)).toBe(options.mediaStream);
    expect(harness.client.getRemoteStream(call.id)).toBeUndefined();
  });

  it('dials a full URI as given, with no headers beyond those asked for', async () => {
    const harness = await started();
    await dial(harness, 'sip:2002@example.org');
    const [uri, options] = harness.ua.call.mock.calls[0];
    expect(uri).toBe('sip:2002@example.org');
    expect(options.extraHeaders).toEqual([]);
  });

  it('captures the front camera and offers video for a video call, on the loudspeaker', async () => {
    const harness = await started();
    const { call } = await dial(harness, '2002', { video: true });

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: true,
      video: { facingMode: 'user' },
    });
    expect(harness.ua.call.mock.calls[0][1].rtcOfferConstraints).toEqual({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
    });
    expect(call).toMatchObject({
      hasVideo: true,
      videoEnabled: true,
      speakerOn: true,
    });
  });
});

describe('SipClient ICE servers for a call', () => {
  it('asks the configuration server for fresh TURN credentials', async () => {
    const minted = [
      { urls: 'turn:192.0.2.21:3478', username: 'u', credential: 'c' },
    ];
    (fetchClientConfig as jest.Mock).mockResolvedValue({
      ice_servers: minted,
    });
    const harness = await started({
      configUrl: 'https://example.com:8443',
      authorizationUser: 'auth1001',
    });
    await dial(harness);

    expect(fetchClientConfig).toHaveBeenCalledWith({
      baseUrl: 'https://example.com:8443',
      realm: 'example.com',
      username: 'auth1001',
      password: 'secret',
    });
    expect(harness.ua.call.mock.calls[0][1].pcConfig.iceServers).toBe(minted);
  });

  it('authenticates as the AOR user when there is no separate auth user', async () => {
    (fetchClientConfig as jest.Mock).mockResolvedValue({ ice_servers: [] });
    const harness = await started({ configUrl: 'https://example.com:8443' });
    await dial(harness);
    expect(fetchClientConfig).toHaveBeenCalledWith(
      expect.objectContaining({ username: '1001' }),
    );
  });

  it.each([new Error('unreachable'), 'unreachable'])(
    'falls back to the account list when the server cannot be reached (%p)',
    async failure => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      (fetchClientConfig as jest.Mock).mockRejectedValue(failure);
      const harness = await started({ configUrl: 'https://example.com:8443' });
      await dial(harness);

      expect(harness.ua.call.mock.calls[0][1].pcConfig.iceServers).toBe(
        harness.client.currentAccount?.iceServers,
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('client configuration unavailable'),
        'unreachable',
      );
      warn.mockRestore();
    },
  );
});

describe('SipClient outgoing call progress', () => {
  it('rings on a provisional response and is active from the 200', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);

    session.emit('progress', { originator: 'remote' });
    expect(harness.client.getCall(call.id)?.state).toBe('ringing');

    jest.setSystemTime(NOW + 5_000);
    session.emit('accepted', { originator: 'remote' });
    expect(harness.client.getCall(call.id)).toMatchObject({
      state: 'active',
      answeredAt: NOW + 5_000,
    });

    jest.setSystemTime(NOW + 5_100);
    session.emit('confirmed', { originator: 'local' });
    expect(harness.client.getCall(call.id)?.state).toBe('active');
  });

  it('keeps the answer time of the 200 when the ACK follows', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);

    jest.setSystemTime(NOW + 5_000);
    session.emit('accepted', { originator: 'remote' });
    jest.setSystemTime(NOW + 5_100);
    session.emit('confirmed', { originator: 'local' });
    expect(harness.client.getCall(call.id)).toMatchObject({
      state: 'active',
      answeredAt: NOW + 5_000,
    });
  });

  it('keeps the answer time of the 200 it sent when the ACK arrives', async () => {
    const harness = await started();
    const { session, call } = ring(harness);
    await harness.client.answerCall(call!.id);

    jest.setSystemTime(NOW + 3_000);
    session.emit('accepted', { originator: 'local' });
    jest.setSystemTime(NOW + 3_200);
    session.emit('confirmed', { originator: 'remote' });
    expect(harness.client.getCall(call!.id)?.answeredAt).toBe(NOW + 3_000);
  });

  it('records the answer time on the ACK when the 200 went unreported', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    jest.setSystemTime(NOW + 2_000);
    session.emit('confirmed', { originator: 'local' });
    expect(harness.client.getCall(call.id)).toMatchObject({
      state: 'active',
      answeredAt: NOW + 2_000,
    });
  });

  it('ends the ICE wait once candidates have been quiet for 500 ms', async () => {
    const harness = await started();
    const { session } = await dial(harness);
    const ready = jest.fn();

    session.emit('icecandidate', { ready });
    jest.advanceTimersByTime(300);
    session.emit('icecandidate', { ready });
    jest.advanceTimersByTime(499);
    expect(ready).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(ready).toHaveBeenCalledTimes(1);
  });
});

describe('SipClient incoming calls', () => {
  it('presents an answerable INVITE as a ringing call', async () => {
    const harness = await started();
    const { session, call } = ring(harness);

    expect(session.terminate).not.toHaveBeenCalled();
    expect(call).toMatchObject({
      accountId: 'fixture',
      direction: 'inbound',
      state: 'ringing',
      remoteUri: '3003@example.com',
      remoteDisplayName: 'Example Caller',
      hasVideo: false,
      videoEnabled: false,
      speakerOn: false,
      muted: false,
      createdAt: NOW,
    });
    expect(harness.client.calls).toEqual([call]);
  });

  it('marks a call whose offer has a video stream as video, on the loudspeaker', async () => {
    const harness = await started();
    const { call } = ring(harness, offer(true));
    expect(call).toMatchObject({ hasVideo: true, speakerOn: true });
  });

  it('accepts an INVITE with no offer, as the offer then comes in the 200 (RFC 3261 13.2.1)', async () => {
    const harness = await started();
    const { session, call } = ring(harness, undefined, s => {
      s.remote_identity = {
        uri: { toString: () => 'sip:3003@example.com' },
        display_name: '',
      };
    });
    expect(session.terminate).not.toHaveBeenCalled();
    expect(call).toMatchObject({ state: 'ringing', hasVideo: false });
    expect(call?.remoteDisplayName).toBeUndefined();
  });

  it('refuses with 488 an offer it cannot answer, before ringing', async () => {
    const harness = await started();
    const plain = offer().replace('UDP/TLS/RTP/SAVPF', 'RTP/AVP');
    const { session, call } = ring(harness, plain);

    expect(session.terminate).toHaveBeenCalledWith({
      status_code: 488,
      reason_phrase: 'Not Acceptable Here',
    });
    expect(call).toBeUndefined();
    expect(harness.client.calls).toEqual([]);
  });

  it('does not go back to ringing when its own 180 is reported', async () => {
    const harness = await started();
    const { session } = ring(harness);
    session.emit('progress', { originator: 'local' });
    expect(harness.updates).toEqual([]);
  });

  it('answers with audio only for an audio offer', async () => {
    const harness = await started();
    const { session, call } = ring(harness);
    await harness.client.answerCall(call!.id);

    expect(getUserMedia).toHaveBeenCalledWith({ audio: true, video: false });
    const [options] = session.answer.mock.calls[0];
    expect(options).toMatchObject({
      pcConfig: { iceServers: account.iceServers },
      rtcAnswerConstraints: {
        offerToReceiveAudio: true,
        offerToReceiveVideo: false,
      },
    });
    expect(harness.client.getCall(call!.id)).toMatchObject({
      state: 'answering',
      videoEnabled: false,
      localStreamId: options.mediaStream.id,
    });
    expect(harness.streams).toEqual([
      { callId: call!.id, local: options.mediaStream },
    ]);
  });

  it('answers a video offer with video unless told otherwise', async () => {
    const harness = await started();
    const first = ring(harness, offer(true));
    await harness.client.answerCall(first.call!.id);
    expect(
      first.session.answer.mock.calls[0][0].rtcAnswerConstraints,
    ).toMatchObject({ offerToReceiveVideo: true });

    const second = ring(harness, offer(true));
    await harness.client.answerCall(second.call!.id, false);
    expect(
      second.session.answer.mock.calls[0][0].rtcAnswerConstraints,
    ).toMatchObject({ offerToReceiveVideo: false });
    expect(harness.client.getCall(second.call!.id)?.videoEnabled).toBe(false);
  });

  it('is active once the ACK confirms the answer', async () => {
    const harness = await started();
    const { session, call } = ring(harness);
    await harness.client.answerCall(call!.id);
    jest.setSystemTime(NOW + 3_000);
    session.emit('confirmed', { originator: 'remote' });
    expect(harness.client.getCall(call!.id)).toMatchObject({
      state: 'active',
      answeredAt: NOW + 3_000,
    });
  });

  it("stays 'answering' from the 200 until the ACK arrives, as CallState defines it", async () => {
    const harness = await started();
    const { session, call } = ring(harness);
    await harness.client.answerCall(call!.id);

    jest.setSystemTime(NOW + 3_000);
    session.emit('accepted', { originator: 'local' });
    expect(harness.client.getCall(call!.id)).toMatchObject({
      state: 'answering',
      answeredAt: NOW + 3_000,
    });

    jest.setSystemTime(NOW + 3_200);
    session.emit('confirmed', { originator: 'remote' });
    expect(harness.client.getCall(call!.id)?.state).toBe('active');
  });

  it('cannot answer a call it does not know', async () => {
    const harness = await started();
    await expect(harness.client.answerCall('missing')).rejects.toThrow(
      'No such call: missing',
    );
  });

  it('declines with 486 Busy Here by default', async () => {
    const harness = await started();
    const { session, call } = ring(harness);
    harness.client.rejectCall(call!.id);
    expect(session.terminate).toHaveBeenCalledWith({
      status_code: 486,
      reason_phrase: 'Busy Here',
    });
  });

  it('declines with 603 Decline when asked', async () => {
    const harness = await started();
    const { session, call } = ring(harness);
    harness.client.rejectCall(call!.id, 603);
    expect(session.terminate).toHaveBeenCalledWith({
      status_code: 603,
      reason_phrase: 'Decline',
    });
  });

  it('ignores a decline for a call it does not know', async () => {
    const harness = await started();
    expect(() => harness.client.rejectCall('missing')).not.toThrow();
  });
});

describe('SipClient hang-up', () => {
  it('terminates the session', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.hangup(call.id);
    expect(session.terminate).toHaveBeenCalledTimes(1);
  });

  it('ignores an unknown call and a session that already ended', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    session.terminate.mockImplementation(() => {
      throw new Error('already terminated');
    });
    expect(() => harness.client.hangup(call.id)).not.toThrow();
    expect(() => harness.client.hangup('missing')).not.toThrow();
  });

  it('hangs up every call', async () => {
    const harness = await started();
    const first = await dial(harness, '2002');
    const second = ring(harness);
    harness.client.hangupAll();
    expect(first.session.terminate).toHaveBeenCalledTimes(1);
    expect(second.session.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('SipClient end of a call', () => {
  type Case = [
    string,
    'ended' | 'failed',
    string,
    string,
    { status_code?: number; reason_phrase?: string } | undefined,
    string,
    { code: number; phrase: string } | undefined,
  ];

  const cases: Case[] = [
    [
      'our BYE',
      'ended',
      'local',
      'Terminated',
      undefined,
      'local-hangup',
      undefined,
    ],
    [
      'their BYE',
      'ended',
      'remote',
      'Terminated',
      {},
      'remote-hangup',
      undefined,
    ],
    [
      '486 Busy Here',
      'failed',
      'remote',
      'Busy',
      { status_code: 486, reason_phrase: 'Busy Here' },
      'busy',
      { code: 486, phrase: 'Busy Here' },
    ],
    [
      '603 Decline',
      'failed',
      'remote',
      'Rejected',
      { status_code: 603, reason_phrase: 'Decline' },
      'rejected',
      { code: 603, phrase: 'Decline' },
    ],
    [
      'our CANCEL',
      'failed',
      'local',
      'Canceled',
      undefined,
      'cancelled',
      undefined,
    ],
    [
      'their CANCEL',
      'failed',
      'remote',
      'Canceled',
      {},
      'cancelled',
      undefined,
    ],
    [
      'no answer in time',
      'failed',
      'local',
      'No Answer',
      undefined,
      'no-answer',
      undefined,
    ],
    [
      'the INVITE expiring',
      'failed',
      'remote',
      'Expires',
      { status_code: 487, reason_phrase: 'Request Terminated' },
      'no-answer',
      { code: 487, phrase: 'Request Terminated' },
    ],
    [
      '480 Temporarily Unavailable',
      'failed',
      'remote',
      'Unavailable',
      { status_code: 480, reason_phrase: 'Temporarily Unavailable' },
      'unavailable',
      { code: 480, phrase: 'Temporarily Unavailable' },
    ],
    [
      '404 Not Found',
      'failed',
      'remote',
      'Not Found',
      { status_code: 404 },
      'unavailable',
      { code: 404, phrase: '' },
    ],
    [
      'a lost connection',
      'failed',
      'system',
      'Connection Error',
      undefined,
      'network-error',
      undefined,
    ],
    [
      'a transaction timeout',
      'failed',
      'system',
      'Request Timeout',
      undefined,
      'network-error',
      undefined,
    ],
    [
      'RTP stopping',
      'ended',
      'system',
      'RTP Timeout',
      undefined,
      'network-error',
      undefined,
    ],
    [
      'a 302 redirect',
      'failed',
      'remote',
      'Redirected',
      { status_code: 302, reason_phrase: 'Moved Temporarily' },
      'error',
      { code: 302, phrase: 'Moved Temporarily' },
    ],
    [
      '500 Server Internal Error',
      'failed',
      'remote',
      'SIP Failure Code',
      { status_code: 500, reason_phrase: 'Server Internal Error' },
      'error',
      { code: 500, phrase: 'Server Internal Error' },
    ],
  ];

  it.each(cases)(
    'records %s',
    async (_label, eventName, originator, cause, message, reason, status) => {
      const harness = await started();
      const { session, call } = await dial(harness);
      jest.setSystemTime(NOW + 9_000);
      session.emit(eventName, { originator, cause, message });

      expect(harness.ended).toHaveLength(1);
      const [ended] = harness.ended;
      expect(ended).toMatchObject({
        id: call.id,
        state: eventName,
        endedAt: NOW + 9_000,
        endReason: reason,
        endedLocally: originator === 'local',
      });
      expect(ended.endStatus).toEqual(status);
    },
  );

  it.each([
    ['failed', 'WebRTC Error'],
    ['failed', 'User Denied Media Access'],
    ['ended', 'Bad Media Description'],
  ])(
    "reports a call %s by the local cause '%s' as an error, not our hang-up",
    async (eventName, cause) => {
      const harness = await started();
      const { session } = await dial(harness);
      session.emit(eventName, { originator: 'local', cause });
      expect(harness.ended[0]).toMatchObject({
        state: eventName,
        endReason: 'error',
        endedLocally: false,
      });
    },
  );

  it('reports the end once even when JsSIP reports it twice', async () => {
    const harness = await started();
    const { session } = await dial(harness);
    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    session.emit('failed', { originator: 'remote', cause: 'Terminated' });
    expect(harness.ended).toHaveLength(1);
  });

  it('forgets the call and releases its capture and media watchers', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    const local = harness.client.getLocalStream(
      call.id,
    ) as unknown as FakeStream;
    const pc = fakePeerConnection();
    session.emit('peerconnection', { peerconnection: pc });
    const stopWatching = (sipTrace.watchPeerConnection as jest.Mock).mock
      .results[0].value as jest.Mock;

    session.emit('ended', { originator: 'remote', cause: 'Terminated' });

    expect(harness.client.getCall(call.id)).toBeUndefined();
    expect(harness.client.calls).toEqual([]);
    expect(local.tracks[0].stop).toHaveBeenCalled();
    expect(local.release).toHaveBeenCalled();
    expect(stopWatching).toHaveBeenCalledTimes(1);
  });

  it('copes with a stream that has no release method', async () => {
    getUserMedia.mockImplementationOnce(async () => {
      const stream = fakeStream(['audio']) as Partial<FakeStream>;
      delete stream.release;
      return stream;
    });
    const harness = await started();
    const { session } = await dial(harness);
    expect(() =>
      session.emit('ended', { originator: 'local', cause: 'Terminated' }),
    ).not.toThrow();
  });
});

describe('SipClient remote media', () => {
  it('surfaces the first remote stream and notes video in it', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    const pc = fakePeerConnection();
    session.emit('peerconnection', { peerconnection: pc });
    expect(sipTrace.watchPeerConnection).toHaveBeenCalledWith(pc, call.id);

    const remote = fakeStream(['audio', 'video'], 'remote-1');
    pc.listeners.track({ streams: [remote] });

    expect(harness.client.getCall(call.id)).toMatchObject({
      remoteStreamId: 'remote-1',
      hasVideo: true,
    });
    expect(harness.client.getRemoteStream(call.id)).toBe(remote);
    expect(harness.streams[harness.streams.length - 1]).toEqual({
      callId: call.id,
      local: harness.client.getLocalStream(call.id),
      remote,
    });
  });

  it('keeps an audio call audio-only when the remote stream has no video', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    const pc = fakePeerConnection();
    session.emit('peerconnection', { peerconnection: pc });
    pc.listeners.track({ streams: [fakeStream(['audio'], 'remote-1')] });
    expect(harness.client.getCall(call.id)?.hasVideo).toBe(false);
  });

  it('reports a stream once however many of its tracks arrive, and ignores trackless events', async () => {
    const harness = await started();
    const { session } = await dial(harness);
    const pc = fakePeerConnection();
    session.emit('peerconnection', { peerconnection: pc });
    const before = harness.streams.length;

    const remote = fakeStream(['audio', 'video'], 'remote-1');
    pc.listeners.track({ streams: [remote] });
    pc.listeners.track({ streams: [remote] });
    pc.listeners.track({ streams: [] });
    expect(harness.streams.length - before).toBe(1);
  });

  it('binds a peer connection that existed before the session was tracked', async () => {
    const harness = await started();
    const pc = fakePeerConnection();
    const { call } = ring(harness, offer(), s => {
      s.connection = pc;
    });
    expect(pc.addEventListener).toHaveBeenCalledWith(
      'track',
      expect.any(Function),
    );
    expect(sipTrace.watchPeerConnection).toHaveBeenCalledWith(pc, call!.id);
  });
});
