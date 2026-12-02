//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the Engine on PJSIP keeps the app's view of the engine true: an
// account starts the engine with its settings and CA, registration reports
// become the app's status, an outbound call keeps its own id even when the
// engine reports it before placeCall() has returned, an inbound call appears
// with the caller's name, each call ends exactly once, video reaches the
// engine and its reports reach the call, and what the engine cannot do yet
// (transfer) is reported rather than half done.

import { PjsipClient, type PjsipBinding } from '../src/sip/PjsipClient';
import type { PjsipCall } from '../src/sip/pjsipTypes';
import { sipTrace } from '../src/sip/SipTrace';
import type { EngineEvents } from '../src/sip/Engine';
import type { SipAccount } from '../src/types';

type Listener = (payload: never) => void;

function fakeBinding() {
  const listeners: Record<string, Listener[]> = {};
  const done = () => jest.fn().mockResolvedValue(undefined);
  const binding = {
    start: done(),
    stop: done(),
    unregister: done(),
    placeCall: jest.fn().mockResolvedValue(3),
    answer: done(),
    addVideo: done(),
    setVideoSending: done(),
    switchCamera: done(),
    reject: done(),
    hangup: done(),
    hangupAll: done(),
    setHold: done(),
    setMuted: done(),
    sendDtmf: done(),
    setLogLevel: done(),
    setMessageTrace: done(),
    mediaStats: jest.fn().mockResolvedValue({
      packetsSent: 100,
      packetsReceived: 98,
      packetsLost: 2,
      jitterMs: 3.25,
      codec: 'opus/48000',
      publishedAddress: '192.0.2.7:4000',
    }),
    on: jest.fn((event: string, listener: Listener) => {
      (listeners[event] ??= []).push(listener);
      return () => {};
    }),
  };
  const emit = (
    event: 'registration' | 'call' | 'dtmf' | 'message',
    payload: unknown,
  ) => listeners[event]?.forEach(listener => listener(payload as never));
  return { binding: binding as typeof binding & PjsipBinding, emit };
}

const account: SipAccount = {
  id: 'acct-1',
  name: 'Work',
  username: '1001',
  domain: 'example.com',
  transport: 'tls',
  tlsCaPem: '-----BEGIN CERTIFICATE-----\n',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [{ urls: 'stun:stun.example.com' }],
  dtmfMode: 'info',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

function report(changes: Partial<PjsipCall> = {}): PjsipCall {
  return {
    id: 3,
    direction: 'outbound',
    state: 'calling',
    remote: '<sip:100@example.com>',
    statusCode: 0,
    reason: '',
    localHold: false,
    remoteHold: false,
    muted: false,
    endedLocally: false,
    encrypted: false,
    videoOffered: false,
    video: false,
    videoSending: false,
    ...changes,
  };
}

function record(client: PjsipClient) {
  const events: { event: keyof EngineEvents; payload: unknown }[] = [];
  const names: (keyof EngineEvents)[] = [
    'transport:state',
    'registration',
    'call:new',
    'call:update',
    'call:ended',
    'dtmf:received',
    'error',
  ];
  for (const event of names) {
    client.on(event, payload => events.push({ event, payload }));
  }
  return {
    events,
    of: <K extends keyof EngineEvents>(event: K) =>
      events
        .filter(e => e.event === event)
        .map(e => e.payload as EngineEvents[K]),
  };
}

async function started() {
  const fake = fakeBinding();
  const client = new PjsipClient(fake.binding);
  const recorded = record(client);
  await client.start(account, 'secret');
  return { ...fake, client, ...recorded };
}

const flush = () => new Promise<void>(resolve => setImmediate(() => resolve()));

describe('PjsipClient registration', () => {
  it("starts the engine with the account's settings, password and CA", async () => {
    const { binding, client, of } = await started();
    expect(binding.start).toHaveBeenCalledWith(
      expect.objectContaining({
        username: '1001',
        domain: 'example.com',
        transport: 'tls',
        iceServers: [
          {
            urls: 'stun:stun.example.com',
            username: undefined,
            credential: undefined,
          },
        ],
      }),
      'secret',
      '-----BEGIN CERTIFICATE-----',
    );
    expect(client.currentAccount).toBe(account);
    expect(of('registration')).toEqual([{ state: 'registering' }]);
  });

  it('asks for ICE servers when given a way to, and passes no CA when there is none', async () => {
    const { binding } = fakeBinding();
    const iceServersFor = jest
      .fn()
      .mockResolvedValue([
        { urls: 'turn:turn.example.com', username: 'u', credential: 'p' },
      ]);
    const client = new PjsipClient(binding, iceServersFor);
    await client.start({ ...account, tlsCaPem: '  ' }, 'secret');
    expect(iceServersFor).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'acct-1' }),
      'secret',
    );
    expect(binding.start).toHaveBeenCalledWith(
      expect.objectContaining({
        iceServers: [
          { urls: 'turn:turn.example.com', username: 'u', credential: 'p' },
        ],
      }),
      'secret',
      null,
    );
  });

  it('listens to the engine once, however often it starts', async () => {
    const { binding, client } = await started();
    await client.start(account, 'secret');
    // registration, call, message and dtmf
    expect(binding.on).toHaveBeenCalledTimes(4);
  });

  it('reports a failure to start, and passes it on', async () => {
    const { binding } = fakeBinding();
    binding.start.mockRejectedValueOnce(new Error('bad CA'));
    const client = new PjsipClient(binding);
    await expect(client.start(account, 'secret')).rejects.toThrow('bad CA');
    expect(client.registrationStatus).toEqual({
      state: 'failed',
      reason: 'bad CA',
    });
    binding.start.mockRejectedValueOnce('refused');
    await expect(client.start(account, 'secret')).rejects.toBe('refused');
    expect(client.registrationStatus.reason).toBe('refused');
  });

  it("follows the engine's registration, and calls it connected while registered", async () => {
    const { client, emit, of } = await started();
    emit('registration', {
      state: 'registered',
      statusCode: 200,
      reason: 'OK',
    });
    expect(client.registrationStatus).toMatchObject({
      state: 'registered',
      statusCode: 200,
    });
    expect(client.isConnected()).toBe(true);
    emit('registration', {
      state: 'failed',
      statusCode: 401,
      reason: 'Unauthorized',
    });
    expect(client.registrationStatus).toMatchObject({
      state: 'failed',
      reason: 'Username or password refused',
    });
    expect(client.isConnected()).toBe(false);
    expect(of('transport:state')).toEqual([
      { connected: true, reason: undefined },
      { connected: false, reason: 'Unauthorized' },
    ]);
  });

  it('registers again with the same account and password on request', async () => {
    const { binding, client } = await started();
    client.register();
    client.refreshRegistration();
    await flush();
    expect(binding.start).toHaveBeenCalledTimes(3);
    expect(binding.start).toHaveBeenLastCalledWith(
      expect.anything(),
      'secret',
      expect.anything(),
    );
  });

  it('does nothing to register without an account', () => {
    const { binding } = fakeBinding();
    new PjsipClient(binding).register();
    expect(binding.start).not.toHaveBeenCalled();
  });

  it('unregisters, reporting a failure as an error', async () => {
    const { binding, client, of } = await started();
    binding.unregister.mockRejectedValueOnce(new Error('not running'));
    client.unregister();
    await flush();
    expect(binding.unregister).toHaveBeenCalled();
    expect(of('error')).toEqual([
      { message: 'not running', cause: expect.any(Error) },
    ]);
  });

  it('reports a failure that is not an Error by its text', async () => {
    const { binding, client, of } = await started();
    binding.hangupAll.mockRejectedValueOnce('gone');
    client.hangupAll();
    await flush();
    expect(of('error')).toEqual([{ message: 'gone', cause: 'gone' }]);
  });
});

/**
 * A failed REGISTER that more attempts would only repeat stops the client
 * registering, as on the JsSIP engine (registrationHalt.ts): refused
 * credentials (401, 407) and a 403 stop it until the account is edited; a 403
 * with Retry-After (RFC 3261 20.33) is waited out. PJSIP retries by itself,
 * so the engine's account is dropped.
 */
describe('PjsipClient registration halts', () => {
  beforeEach(() => jest.useFakeTimers({ doNotFake: ['setImmediate'] }));
  afterEach(() => jest.useRealTimers());

  const failed = (statusCode: number, retryAfter = -1) => ({
    state: 'failed',
    statusCode,
    reason: 'Refused',
    retryAfter,
  });

  it.each([401, 407])(
    'stops for good when the credentials are refused (%i)',
    async statusCode => {
      const { binding, client, emit } = await started();
      emit('registration', failed(statusCode));
      await flush();
      expect(binding.stop).toHaveBeenCalledTimes(1);
      expect(client.registrationStatus).toMatchObject({
        state: 'failed',
        reason: 'Username or password refused',
        retryAt: undefined,
      });
      jest.advanceTimersByTime(24 * 60 * 60 * 1000);
      expect(binding.start).toHaveBeenCalledTimes(1);
    },
  );

  it('stops for good on a 403 without Retry-After', async () => {
    const { binding, client, emit } = await started();
    emit('registration', failed(403));
    await flush();
    expect(binding.stop).toHaveBeenCalledTimes(1);
    expect(client.registrationStatus.reason).toBe(
      'Refused by the server (403)',
    );
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(binding.start).toHaveBeenCalledTimes(1);
  });

  it('waits out a 403 with Retry-After, then registers again', async () => {
    const { binding, client, emit } = await started();
    const now = Date.now();
    emit('registration', failed(403, 30));
    await flush();
    expect(binding.stop).toHaveBeenCalledTimes(1);
    expect(client.registrationStatus.reason).toBe(
      'Refused by the server; retrying in 30 s',
    );
    expect(client.registrationStatus.retryAt).toBeGreaterThanOrEqual(
      now + 30_000,
    );
    jest.advanceTimersByTime(29_000);
    expect(binding.start).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1_000);
    await flush();
    expect(binding.start).toHaveBeenCalledTimes(2);
  });

  it.each([408, 480, 500, 503, 0])(
    'leaves a failure it may get past to the engine (%i)',
    async statusCode => {
      const { binding, client, emit } = await started();
      emit('registration', failed(statusCode));
      await flush();
      expect(binding.stop).not.toHaveBeenCalled();
      expect(client.registrationStatus.retryAt).toBeUndefined();
    },
  );

  it('does not cut off a call in progress: the halt waits for it to end', async () => {
    const { binding, client, emit } = await started();
    await client.placeCall('100');
    emit('call', report({ state: 'active', statusCode: 200 }));
    emit('registration', failed(401));
    await flush();
    expect(binding.stop).not.toHaveBeenCalled();
    emit('call', report({ state: 'ended', statusCode: 200 }));
    await flush();
    expect(binding.stop).toHaveBeenCalledTimes(1);
  });

  it('forgets a pending retry when stopped or started afresh', async () => {
    const { binding, client, emit } = await started();
    emit('registration', failed(403, 30));
    await client.start(account, 'secret');
    expect(binding.start).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(binding.start).toHaveBeenCalledTimes(2);

    emit('registration', failed(403, 30));
    await client.stop();
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(binding.start).toHaveBeenCalledTimes(2);
  });
});

describe('PjsipClient outbound calls', () => {
  it('dials the full URI and tracks the call by its own id', async () => {
    const { binding, client, of } = await started();
    const call = await client.placeCall('100');
    expect(binding.placeCall).toHaveBeenCalledWith(
      'sip:100@example.com',
      false,
    );
    expect(call).toMatchObject({
      accountId: 'acct-1',
      direction: 'outbound',
      state: 'connecting',
      remoteUri: '100@example.com',
    });
    expect(of('call:new')).toEqual([call]);
    expect(client.calls).toEqual([call]);
    expect(client.getCall(call.id)).toEqual(call);
  });

  it('applies reports the engine sent before placeCall() returned', async () => {
    const { binding, client, emit, of } = await started();
    binding.placeCall.mockImplementationOnce(async () => {
      emit('call', report({ state: 'early', statusCode: 180 }));
      emit('call', report({ state: 'active', statusCode: 200 }));
      return 3;
    });
    const call = await client.placeCall('100');
    expect(call.state).toBe('active');
    expect(call.answeredAt).toBeDefined();
    expect(of('call:update').map(c => c.state)).toEqual(['ringing', 'active']);
  });

  it('follows the call through ringing, answer, hold and the far end hanging up', async () => {
    const { client, emit, of } = await started();
    const { id } = await client.placeCall('100');
    emit('call', report({ state: 'early', statusCode: 180 }));
    emit('call', report({ state: 'active', statusCode: 200 }));
    emit('call', report({ state: 'active', localHold: true }));
    emit('call', report({ state: 'active', statusCode: 200 }));
    emit('call', report({ state: 'ended', statusCode: 200 }));
    expect(of('call:update').map(c => c.state)).toEqual([
      'ringing',
      'active',
      'held',
      'active',
    ]);
    const [ended] = of('call:ended');
    expect(ended).toMatchObject({
      id,
      state: 'ended',
      endReason: 'remote-hangup',
      endedLocally: false,
    });
    expect(client.calls).toEqual([]);
  });

  it('fails a call refused with busy, keeping the response', async () => {
    const { client, emit, of } = await started();
    await client.placeCall('104');
    emit(
      'call',
      report({ state: 'ended', statusCode: 486, reason: 'Busy Here' }),
    );
    expect(of('call:ended')[0]).toMatchObject({
      state: 'failed',
      endReason: 'busy',
      endStatus: { code: 486, phrase: 'Busy Here' },
    });
  });

  it('refuses to call without an account', async () => {
    const { binding } = fakeBinding();
    await expect(new PjsipClient(binding).placeCall('100')).rejects.toThrow(
      'No SIP account is active',
    );
  });

  it('calls with video when asked for video, and reports no error', async () => {
    const { client, of } = await started();
    const call = await client.placeCall('100', { video: true });
    expect(call.hasVideo).toBe(true);
    expect(of('error')).toEqual([]);
  });

  it('passes in-call requests on with the engine id', async () => {
    const { binding, client } = await started();
    const { id } = await client.placeCall('100');
    client.setHold(id, true);
    client.setMuted(id, true);
    client.sendDtmf(id, '1#');
    client.hangup(id);
    client.hangupAll();
    expect(binding.setHold).toHaveBeenCalledWith(3, true);
    expect(binding.setMuted).toHaveBeenCalledWith(3, true);
    expect(binding.sendDtmf).toHaveBeenCalledWith(3, '1#', 'info');
    expect(binding.hangup).toHaveBeenCalledWith(3);
    expect(binding.hangupAll).toHaveBeenCalled();
  });

  it('takes no in-call request for a call once the engine has stopped', async () => {
    const { binding, client } = await started();
    const { id } = await client.placeCall('100');
    await client.stop();
    expect(() => client.sendDtmf(id, '1')).toThrow(`No call ${id}`);
    expect(binding.sendDtmf).not.toHaveBeenCalled();
  });

  it('ignores a hang-up or decline for a call it does not have', async () => {
    const { binding, client } = await started();
    client.hangup('nope');
    client.rejectCall('nope');
    expect(binding.hangup).not.toHaveBeenCalled();
    expect(binding.reject).not.toHaveBeenCalled();
    expect(() => client.setHold('nope', true)).toThrow('No call nope');
  });
});

describe('PjsipClient inbound calls', () => {
  const inbound = (changes: Partial<PjsipCall> = {}) =>
    report({
      id: 9,
      direction: 'inbound',
      state: 'ringing',
      remote: '"Alice" <sip:1002@example.com;transport=tls>',
      ...changes,
    });

  it('shows a ringing call with the caller and their name', async () => {
    const { client, emit, of } = await started();
    emit('call', inbound());
    const [call] = of('call:new');
    expect(call).toMatchObject({
      direction: 'inbound',
      state: 'ringing',
      remoteUri: '1002@example.com',
      remoteDisplayName: 'Alice',
    });
    expect(client.getCall(call.id)).toEqual(call);
  });

  it('answers, and the call becomes active', async () => {
    const { binding, client, emit, of } = await started();
    emit('call', inbound());
    const [{ id }] = of('call:new');
    await client.answerCall(id);
    expect(binding.answer).toHaveBeenCalledWith(9, false);
    emit('call', inbound({ state: 'active', statusCode: 200 }));
    expect(of('call:update').map(c => c.state)).toEqual([
      'answering',
      'active',
    ]);
  });

  it('declines with 486 unless told 603, and records the decline as ours', async () => {
    const { binding, client, emit, of } = await started();
    emit('call', inbound());
    const [{ id }] = of('call:new');
    client.rejectCall(id);
    expect(binding.reject).toHaveBeenLastCalledWith(9, 486);
    client.rejectCall(id, 603);
    expect(binding.reject).toHaveBeenLastCalledWith(9, 603);
    emit(
      'call',
      inbound({
        state: 'ended',
        statusCode: 603,
        reason: 'Decline',
        endedLocally: true,
      }),
    );
    expect(of('call:ended')[0]).toMatchObject({
      state: 'failed',
      endReason: 'rejected',
      endedLocally: true,
    });
  });

  it('records a call the caller gave up on as cancelled (RFC 3261 9.2: 487)', async () => {
    const { emit, of } = await started();
    emit('call', inbound());
    emit('call', inbound({ state: 'ended', statusCode: 487 }));
    expect(of('call:ended')[0]).toMatchObject({ endReason: 'cancelled' });
  });

  it('passes on received DTMF under the app id, and drops it for unknown calls', async () => {
    const { emit, of } = await started();
    emit('call', inbound());
    const [{ id }] = of('call:new');
    emit('dtmf', { callId: 9, tone: '5' });
    emit('dtmf', { callId: 77, tone: '6' });
    expect(of('dtmf:received')).toEqual([{ callId: id, tone: '5' }]);
  });

  it('takes no new call for a report of one already ended, or with no account', async () => {
    const { client, emit, of } = await started();
    emit('call', inbound({ state: 'ended' }));
    await client.stop();
    emit('call', inbound());
    expect(of('call:new')).toEqual([]);
  });
});

describe('PjsipClient stop', () => {
  it('stops the engine and ends any call it has not reported over', async () => {
    const { binding, client, emit, of } = await started();
    const outbound = await client.placeCall('100');
    emit('call', report({ state: 'active', statusCode: 200 }));
    await client.stop();
    expect(binding.stop).toHaveBeenCalled();
    expect(of('call:ended')).toEqual([
      expect.objectContaining({
        id: outbound.id,
        state: 'ended',
        endReason: 'local-hangup',
        endedLocally: true,
      }),
    ]);
    expect(client.registrationStatus).toEqual({ state: 'unregistered' });
    expect(client.currentAccount).toBeUndefined();
    // A late report for the call changes nothing.
    emit('call', report({ state: 'ended', statusCode: 200 }));
    expect(of('call:ended')).toHaveLength(1);
  });

  it('fails a call that was never answered when it stops', async () => {
    const { client, of } = await started();
    await client.placeCall('100');
    await client.stop();
    expect(of('call:ended')[0]).toMatchObject({ state: 'failed' });
  });

  it('does nothing when no account is running', async () => {
    const { binding } = fakeBinding();
    await new PjsipClient(binding).stop();
    expect(binding.stop).not.toHaveBeenCalled();
  });
});

describe('PjsipClient trace', () => {
  afterEach(() => {
    sipTrace.setEnabled(false);
    sipTrace.clear();
  });

  it('asks the engine for every SIP message only while on, telling it only of changes', async () => {
    const { binding, client } = await started();
    client.setTrace(false);
    expect(binding.setMessageTrace).not.toHaveBeenCalled();
    client.setTrace(true);
    client.setTrace(true);
    expect(binding.setMessageTrace).toHaveBeenCalledTimes(1);
    expect(binding.setMessageTrace).toHaveBeenLastCalledWith(true);
    client.setTrace(false);
    expect(binding.setMessageTrace).toHaveBeenLastCalledWith(false);
  });

  it('logs the media of each call with media up every two seconds while on', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const { binding, client, emit } = await started();
      const call = await client.placeCall('100');
      client.setTrace(true);
      jest.advanceTimersByTime(2000);
      await flush();
      expect(binding.mediaStats).not.toHaveBeenCalled(); // still connecting

      emit(
        'call',
        report({ state: 'active', statusCode: 200, encrypted: true }),
      );
      jest.advanceTimersByTime(2000);
      await flush();
      expect(binding.mediaStats).toHaveBeenCalledWith(3);
      expect(log).toHaveBeenCalledWith(
        `[media] ${call.id.slice(
          0,
          8,
        )} opus/48000 srtp out=100 in=98 lost=2 jitter=3.3ms at=192.0.2.7:4000`,
      );

      client.setTrace(false);
      binding.mediaStats.mockClear();
      jest.advanceTimersByTime(10_000);
      await flush();
      expect(binding.mediaStats).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it("never sets PJSIP's own log to the level that prints messages unredacted", async () => {
    const { binding, client } = await started();
    client.setTrace(true);
    client.setTrace(false);
    for (const [level] of binding.setLogLevel.mock.calls) {
      expect(level).toBeLessThan(4);
    }
  });

  it("keeps the engine's messages in the app's trace, digest responses redacted", async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    sipTrace.setEnabled(true);
    sipTrace.clear();
    const { emit } = await started();
    emit('message', {
      direction: 'sent',
      transport: 'WSS',
      text:
        'REGISTER sip:example.com SIP/2.0\r\nCall-ID: abc\r\nCSeq: 2 REGISTER\r\n' +
        'Authorization: Digest username="1001", response="0123456789abcdef"\r\n\r\n',
    });
    emit('message', {
      direction: 'received',
      transport: 'WSS',
      text: 'SIP/2.0 200 OK\r\nCall-ID: abc\r\nCSeq: 2 REGISTER\r\n\r\n',
    });
    const entries = sipTrace.all();
    expect(entries.map(e => [e.direction, e.transport, e.summary])).toEqual([
      ['sent', 'WSS', 'REGISTER sip:example.com SIP/2.0'],
      ['received', 'WSS', 'SIP/2.0 200 OK'],
    ]);
    expect(entries[0].raw).not.toContain('0123456789abcdef');
    expect(entries[0].callId).toBe('abc');
  });
});

describe('PjsipClient where the engine has no support yet', () => {
  it('reports transfer as unavailable', async () => {
    const { client, of } = await started();
    client.blindTransfer();
    client.attendedTransfer();
    expect(of('error').map(e => e.message)).toEqual([
      'Transfer is not available on the PJSIP engine yet',
      'Transfer is not available on the PJSIP engine yet',
    ]);
  });

  it('has no media streams: the engine draws video itself', async () => {
    const { client } = await started();
    expect(client.getLocalStream()).toBeUndefined();
    expect(client.getRemoteStream()).toBeUndefined();
  });
});

describe('PjsipClient video', () => {
  it('places a video call with video, and an audio call without', async () => {
    const { binding, client } = await started();
    const video = await client.placeCall('100', { video: true });
    expect(binding.placeCall).toHaveBeenLastCalledWith(
      'sip:100@example.com',
      true,
    );
    expect(video).toEqual(
      expect.objectContaining({ hasVideo: true, videoEnabled: true }),
    );
    binding.placeCall.mockResolvedValueOnce(4);
    const audio = await client.placeCall('101');
    expect(binding.placeCall).toHaveBeenLastCalledWith(
      'sip:101@example.com',
      false,
    );
    expect(audio.hasVideo).toBe(false);
  });

  it('rings a video offer as a video call, and answers with video by default', async () => {
    const { binding, client, emit, of } = await started();
    emit(
      'call',
      report({
        id: 8,
        direction: 'inbound',
        state: 'ringing',
        videoOffered: true,
      }),
    );
    const [ringing] = of('call:new');
    expect(ringing.hasVideo).toBe(true);
    await client.answerCall(ringing.id);
    expect(binding.answer).toHaveBeenCalledWith(8, true);
  });

  it('answers a video offer with audio only when asked to', async () => {
    const { binding, client, emit, of } = await started();
    emit(
      'call',
      report({
        id: 8,
        direction: 'inbound',
        state: 'ringing',
        videoOffered: true,
      }),
    );
    const [ringing] = of('call:new');
    await client.answerCall(ringing.id, false);
    expect(binding.answer).toHaveBeenCalledWith(8, false);
    // Answered without video, the call is not a video call any more.
    emit(
      'call',
      report({
        id: 8,
        direction: 'inbound',
        state: 'active',
        videoOffered: true,
      }),
    );
    expect(client.getCall(ringing.id)?.hasVideo).toBe(false);
  });

  it('follows the engine on whether there is video and our camera is going out', async () => {
    const { client, emit } = await started();
    const call = await client.placeCall('100', { video: true });
    emit('call', report({ state: 'active', video: true, videoSending: true }));
    expect(client.getCall(call.id)).toEqual(
      expect.objectContaining({ hasVideo: true, videoEnabled: true }),
    );
    emit('call', report({ state: 'active', video: true, videoSending: false }));
    expect(client.getCall(call.id)).toEqual(
      expect.objectContaining({ hasVideo: true, videoEnabled: false }),
    );
    emit('call', report({ state: 'active', video: false }));
    expect(client.getCall(call.id)?.hasVideo).toBe(false);
  });

  it('passes camera changes and an upgrade to the engine', async () => {
    const { binding, client } = await started();
    const call = await client.placeCall('100');
    client.setVideoEnabled(call.id, false);
    client.switchCamera(call.id);
    await client.upgradeToVideo(call.id);
    expect(binding.setVideoSending).toHaveBeenCalledWith(3, false);
    expect(binding.switchCamera).toHaveBeenCalledWith(3);
    expect(binding.addVideo).toHaveBeenCalledWith(3);
  });
});
