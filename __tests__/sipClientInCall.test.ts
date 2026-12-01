//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// What a user does to a call in progress: hold and resume as either side
// sees it (RFC 3264 section 8.4), mute, the camera, adding video with a
// re-INVITE, and blind and attended transfer with REFER (RFC 3515, with
// Replaces per RFC 3891).

import { mediaDevices } from 'react-native-webrtc';

import type { SipAccount } from '../src/types';

jest.mock('jssip', () => {
  const { EventEmitter: Emitter } = require('node:events');

  class RTCSession extends Emitter {
    ended = false;
    localHold = false;
    connection: unknown = undefined;
    remote_identity: { uri: unknown; display_name: string } = {
      uri: { toString: () => 'sip:3003@example.com' },
      display_name: '',
    };
    terminate = jest.fn(() => {
      this.ended = true;
    });
    hold = jest.fn((_options: unknown, _done: () => void) => true);
    unhold = jest.fn((_options: unknown, _done: () => void) => true);
    mute = jest.fn();
    unmute = jest.fn();
    renegotiate = jest.fn(() => true);
    refer = jest.fn();
    isEnded(): boolean {
      return this.ended;
    }
    isOnHold(): { local: boolean; remote: boolean } {
      return { local: this.localHold, remote: false };
    }
  }

  class UA extends Emitter {
    static instances: UA[] = [];
    sessions: RTCSession[] = [];
    call = jest.fn((uri: string) => {
      const session = new RTCSession();
      session.remote_identity = {
        uri: { toString: () => uri },
        display_name: '',
      };
      this.sessions.push(session);
      return session;
    });

    constructor() {
      super();
      UA.instances.push(this);
    }

    start(): void {}

    stop(): void {
      this.emit('disconnected', { error: false });
    }

    isConnected(): boolean {
      return true;
    }
  }

  return { UA, RTCSession, WebSocketInterface: jest.fn() };
});

jest.mock('../src/sip/SipTrace', () => ({
  sipTrace: {
    traceSocket: (socket: unknown) => socket,
    watchPeerConnection: () => () => undefined,
  },
}));

interface FakeSession {
  ended: boolean;
  localHold: boolean;
  connection: unknown;
  remote_identity: { uri: unknown; display_name: string };
  hold: jest.Mock;
  unhold: jest.Mock;
  mute: jest.Mock;
  unmute: jest.Mock;
  renegotiate: jest.Mock;
  refer: jest.Mock;
  emit(event: string, data?: unknown): boolean;
}

interface FakeUa {
  sessions: FakeSession[];
  emit(event: string, data?: unknown): boolean;
}

const jssip = jest.requireMock('jssip') as {
  UA: { instances: FakeUa[] };
  RTCSession: new () => FakeSession;
};

import { SipClient } from '../src/sip/SipClient';
import type { Call } from '../src/types';

const account: SipAccount = {
  id: 'fixture',
  name: 'Fixture',
  username: '1001',
  domain: 'example.com',
  transport: 'tcp',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [],
  dtmfMode: 'auto',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

interface FakeTrack {
  kind: string;
  enabled: boolean;
  stop: jest.Mock;
  _switchCamera: jest.Mock;
}

function fakeStream(kinds: string[]) {
  const tracks: FakeTrack[] = kinds.map(kind => ({
    kind,
    enabled: true,
    stop: jest.fn(),
    _switchCamera: jest.fn(),
  }));
  return {
    id: `stream-${kinds.join('-')}`,
    tracks,
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter(track => track.kind === 'video'),
    addTrack: jest.fn((track: FakeTrack) => tracks.push(track)),
    removeTrack: jest.fn((track: FakeTrack) => {
      const index = tracks.indexOf(track);
      if (index >= 0) {
        tracks.splice(index, 1);
      }
    }),
    release: jest.fn(),
  };
}

type FakeStream = ReturnType<typeof fakeStream>;

const getUserMedia = mediaDevices.getUserMedia as unknown as jest.Mock;

interface Harness {
  client: SipClient;
  ua: FakeUa;
  updates: Call[];
  ended: Call[];
}

async function started(): Promise<Harness> {
  const client = new SipClient();
  await client.start(account, 'secret');
  const harness: Harness = {
    client,
    ua: jssip.UA.instances[jssip.UA.instances.length - 1],
    updates: [],
    ended: [],
  };
  client.on('call:update', call => harness.updates.push(call));
  client.on('call:ended', call => harness.ended.push(call));
  return harness;
}

async function dial(
  harness: Harness,
  target = '2002',
  video = false,
): Promise<{ session: FakeSession; call: Call }> {
  const call = await harness.client.placeCall(target, { video });
  const session = harness.ua.sessions[harness.ua.sessions.length - 1];
  return { session, call };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  jssip.UA.instances.length = 0;
  getUserMedia.mockImplementation(async (constraints: { video: unknown }) =>
    fakeStream(constraints.video ? ['audio', 'video'] : ['audio']),
  );
});

afterEach(() => {
  jest.useRealTimers();
});

describe('SipClient hold as each side sees it', () => {
  it('is held when we hold, remote-held when they do, and active again on resume', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);

    session.emit('hold', { originator: 'local' });
    expect(harness.client.getCall(call.id)?.state).toBe('held');
    session.emit('unhold', { originator: 'local' });
    expect(harness.client.getCall(call.id)?.state).toBe('active');

    session.emit('hold', { originator: 'remote' });
    expect(harness.client.getCall(call.id)?.state).toBe('remote-held');
    session.emit('unhold', { originator: 'remote' });
    expect(harness.client.getCall(call.id)?.state).toBe('active');
  });

  it("stays 'held' when the far end holds and resumes while we still hold it", async () => {
    const harness = await started();
    const { session, call } = await dial(harness);

    session.localHold = true;
    session.emit('hold', { originator: 'local' });
    session.emit('hold', { originator: 'remote' });
    expect(harness.client.getCall(call.id)?.state).toBe('held');
    session.emit('unhold', { originator: 'remote' });
    expect(harness.client.getCall(call.id)?.state).toBe('held');

    session.localHold = false;
    session.emit('unhold', { originator: 'local' });
    expect(harness.client.getCall(call.id)?.state).toBe('active');
  });

  it("is 'remote-held' when we resume while the far end still holds us", async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    const onHold = session as unknown as {
      isOnHold: () => { local: boolean; remote: boolean };
    };
    onHold.isOnHold = () => ({ local: false, remote: true });

    session.emit('hold', { originator: 'remote' });
    session.emit('hold', { originator: 'local' });
    expect(harness.client.getCall(call.id)?.state).toBe('held');
    session.emit('unhold', { originator: 'local' });
    expect(harness.client.getCall(call.id)?.state).toBe('remote-held');
  });

  it('sends no re-INVITE when the call is already in the state asked for', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    session.localHold = true;
    harness.client.setHold(call.id, true);
    expect(session.hold).not.toHaveBeenCalled();
  });

  it('sends a hold re-INVITE and a resume re-INVITE', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.setHold(call.id, true);
    expect(session.hold).toHaveBeenCalledTimes(1);
    session.localHold = true;
    harness.client.setHold(call.id, false);
    expect(session.unhold).toHaveBeenCalledTimes(1);
  });

  it('stops retrying a refused hold after 100 attempts', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    session.hold.mockReturnValue(false);

    harness.client.setHold(call.id, true);
    jest.advanceTimersByTime(100 * 100);
    expect(session.hold).toHaveBeenCalledTimes(101);
    jest.advanceTimersByTime(60_000);
    expect(session.hold).toHaveBeenCalledTimes(101);
  });

  it('drops a pending hold retry when the call ends', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    session.hold.mockReturnValue(false);

    harness.client.setHold(call.id, true);
    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    jest.advanceTimersByTime(10_000);
    expect(session.hold).toHaveBeenCalledTimes(1);
  });

  it('cannot hold a call it does not know', async () => {
    const harness = await started();
    expect(() => harness.client.setHold('missing', true)).toThrow(
      'No such call: missing',
    );
  });
});

describe('SipClient mute', () => {
  it('mutes and unmutes the microphone and reports it', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);

    harness.client.setMuted(call.id, true);
    expect(session.mute).toHaveBeenCalledWith({ audio: true });
    expect(harness.client.getCall(call.id)?.muted).toBe(true);

    harness.client.setMuted(call.id, false);
    expect(session.unmute).toHaveBeenCalledWith({ audio: true });
    expect(harness.client.getCall(call.id)?.muted).toBe(false);
    expect(harness.updates.map(update => update.muted)).toEqual([true, false]);
  });
});

describe('SipClient camera', () => {
  it('stops and restarts sending video without renegotiating', async () => {
    const harness = await started();
    const { session, call } = await dial(harness, '2002', true);
    const local = harness.client.getLocalStream(
      call.id,
    ) as unknown as FakeStream;
    const [camera] = local.getVideoTracks();

    harness.client.setVideoEnabled(call.id, false);
    expect(camera.enabled).toBe(false);
    expect(harness.client.getCall(call.id)?.videoEnabled).toBe(false);

    harness.client.setVideoEnabled(call.id, true);
    expect(camera.enabled).toBe(true);
    expect(harness.client.getCall(call.id)?.videoEnabled).toBe(true);
    expect(session.renegotiate).not.toHaveBeenCalled();
  });

  it('records the camera choice on a call with no capture yet', async () => {
    const harness = await started();
    const session = new jssip.RTCSession();
    const news: Call[] = [];
    harness.client.on('call:new', call => news.push(call));
    harness.ua.emit('newRTCSession', {
      originator: 'remote',
      session,
      request: { body: '' },
    });

    harness.client.setVideoEnabled(news[0].id, true);
    expect(harness.client.getCall(news[0].id)?.videoEnabled).toBe(true);
  });

  it('flips every camera track and ignores an unknown call', async () => {
    const harness = await started();
    const { call } = await dial(harness, '2002', true);
    const local = harness.client.getLocalStream(
      call.id,
    ) as unknown as FakeStream;

    harness.client.switchCamera(call.id);
    expect(local.getVideoTracks()[0]._switchCamera).toHaveBeenCalledTimes(1);
    expect(local.tracks[0]._switchCamera).not.toHaveBeenCalled();
    expect(() => harness.client.switchCamera('missing')).not.toThrow();
  });
});

describe('SipClient.upgradeToVideo', () => {
  const AUDIO_ANSWER = 'v=0\r\nm=audio 49170 UDP/TLS/RTP/SAVPF 111\r\n';

  /** An audio call with a peer connection, ready to have video added. */
  async function audioCall() {
    const harness = await started();
    const { session, call } = await dial(harness);
    const pc = {
      addTrack: jest.fn(() => 'video-sender'),
      removeTrack: jest.fn(),
      remoteDescription: { sdp: AUDIO_ANSWER },
    };
    session.connection = pc;
    const local = harness.client.getLocalStream(
      call.id,
    ) as unknown as FakeStream;
    getUserMedia.mockImplementationOnce(async () => fakeStream(['video']));
    return { harness, session, call, pc, local };
  }

  it('adds a camera track and re-INVITEs offering video', async () => {
    const { harness, session, call, pc, local } = await audioCall();

    await harness.client.upgradeToVideo(call.id);

    expect(getUserMedia).toHaveBeenLastCalledWith({
      audio: false,
      video: { facingMode: 'user' },
    });
    const [camera] = pc.addTrack.mock.calls[0] as unknown as [FakeTrack];
    expect(camera.kind).toBe('video');
    expect(pc.addTrack).toHaveBeenCalledWith(camera, local);
    expect(local.addTrack).toHaveBeenCalledWith(camera);
    expect(session.renegotiate).toHaveBeenCalledWith(
      { rtcOfferConstraints: { offerToReceiveVideo: true } },
      expect.any(Function),
    );
  });

  it('marks the call as video only once the answer accepts the video stream', async () => {
    const { harness, session, call, pc } = await audioCall();

    await harness.client.upgradeToVideo(call.id);
    expect(harness.client.getCall(call.id)).toMatchObject({
      hasVideo: false,
      videoEnabled: false,
    });

    pc.remoteDescription = {
      sdp: `${AUDIO_ANSWER}m=video 49172 UDP/TLS/RTP/SAVPF 96\r\n`,
    };
    const [, done] = session.renegotiate.mock.calls[0] as unknown as [
      unknown,
      () => void,
    ];
    done();
    expect(harness.client.getCall(call.id)).toMatchObject({
      hasVideo: true,
      videoEnabled: true,
    });
  });

  it('stops the camera and reports it when the answer declines video', async () => {
    const { harness, session, call, pc, local } = await audioCall();
    const errors: unknown[] = [];
    harness.client.on('error', error => errors.push(error));

    await harness.client.upgradeToVideo(call.id);
    const camera = local.getVideoTracks()[0];
    pc.remoteDescription = {
      sdp: `${AUDIO_ANSWER}m=video 0 UDP/TLS/RTP/SAVPF 96\r\n`,
    };
    const [, done] = session.renegotiate.mock.calls[0] as unknown as [
      unknown,
      () => void,
    ];
    done();

    expect(harness.client.getCall(call.id)?.hasVideo).toBe(false);
    expect(camera.stop).toHaveBeenCalled();
    expect(local.getVideoTracks()).toEqual([]);
    expect(errors).toEqual([{ message: 'The other party declined video' }]);
  });

  it('undoes the camera and fails when JsSIP refuses to send the re-INVITE', async () => {
    const { harness, session, call, pc, local } = await audioCall();
    session.renegotiate.mockReturnValueOnce(false);

    await expect(harness.client.upgradeToVideo(call.id)).rejects.toThrow(
      'Video cannot be added right now',
    );
    const [camera] = pc.addTrack.mock.calls[0] as unknown as [FakeTrack];
    expect(pc.removeTrack).toHaveBeenCalledWith('video-sender');
    expect(camera.stop).toHaveBeenCalled();
    expect(local.getVideoTracks()).toEqual([]);
    expect(harness.client.getCall(call.id)?.hasVideo).toBe(false);
  });

  it('does nothing for a call that already has video', async () => {
    const harness = await started();
    const { session, call } = await dial(harness, '2002', true);
    getUserMedia.mockClear();
    await harness.client.upgradeToVideo(call.id);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(session.renegotiate).not.toHaveBeenCalled();
  });

  it('fails without a re-INVITE when there is no camera', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    getUserMedia.mockImplementationOnce(async () => fakeStream([]));
    await expect(harness.client.upgradeToVideo(call.id)).rejects.toThrow(
      'No camera available',
    );
    expect(session.renegotiate).not.toHaveBeenCalled();
  });
});

describe('SipClient transfer', () => {
  type ReferHandlers = Record<string, (event?: unknown) => void>;

  /** The handlers SipClient gave the REFER, to play its outcome back. */
  function referHandlers(session: FakeSession): ReferHandlers {
    const [, options] = session.refer.mock.calls[0] as [
      unknown,
      { eventHandlers: ReferHandlers },
    ];
    return options.eventHandlers;
  }

  /** A NOTIFY carrying a sipfrag status line (RFC 3515 2.4.5). */
  function notify(code: number, phrase: string) {
    return { status_line: { status_code: code, reason_phrase: phrase } };
  }

  it('blind transfer sends REFER with the target at the account domain', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.blindTransfer(call.id, '4004');
    expect(session.refer).toHaveBeenCalledWith(
      'sip:4004@example.com',
      expect.objectContaining({ eventHandlers: expect.any(Object) }),
    );
  });

  it('blind transfer keeps a full target URI as given', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.blindTransfer(call.id, 'sip:4004@example.org');
    expect(session.refer.mock.calls[0][0]).toBe('sip:4004@example.org');
  });

  it('records a call as transferred once the NOTIFY reports success and its BYE arrives', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.blindTransfer(call.id, '4004');
    expect(harness.client.getCall(call.id)?.endReason).toBeUndefined();

    referHandlers(session).accepted(notify(200, 'OK'));
    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    expect(harness.ended[0]).toMatchObject({
      id: call.id,
      endReason: 'transferred',
    });
  });

  it('attended transfer REFERs the first party to the second, replacing its dialog', async () => {
    const harness = await started();
    const first = await dial(harness, '2002');
    const consult = await dial(harness, '4004');
    harness.client.attendedTransfer(first.call.id, consult.call.id);
    expect(first.session.refer).toHaveBeenCalledWith(
      consult.session.remote_identity.uri,
      expect.objectContaining({ replaces: consult.session }),
    );
    referHandlers(first.session).accepted(notify(200, 'OK'));
    first.session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    expect(harness.ended[0].endReason).toBe('transferred');
  });

  it('sends no REFER when either call is unknown', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    expect(() => harness.client.attendedTransfer(call.id, 'missing')).toThrow(
      'No such call: missing',
    );
    expect(() => harness.client.blindTransfer('missing', '4004')).toThrow(
      'No such call: missing',
    );
    expect(session.refer).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the REFER is refused',
      'requestFailed',
      { response: { status_code: 403 }, cause: 'Rejected' },
    ],
    [
      'the NOTIFY reports the transfer failed',
      'failed',
      notify(486, 'Busy Here'),
    ],
  ])(
    'keeps the call, and its ordinary end reason, when %s (RFC 3515 2.4.4, 2.4.5)',
    async (_label, handler, event) => {
      const harness = await started();
      const { session, call } = await dial(harness);
      const errors: unknown[] = [];
      harness.client.on('error', error => errors.push(error));

      harness.client.blindTransfer(call.id, '4004');
      referHandlers(session)[handler](event);

      expect(harness.client.getCall(call.id)?.endReason).toBeUndefined();
      expect(errors).toEqual([{ message: 'The transfer failed' }]);
      session.emit('ended', { originator: 'remote', cause: 'Terminated' });
      expect(harness.ended[0].endReason).toBe('remote-hangup');
    },
  );

  it('does not count the 202 to the REFER as a transfer (RFC 3515 2.4.4)', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.blindTransfer(call.id, '4004');
    referHandlers(session).requestSucceeded?.({
      response: { status_code: 202 },
    });
    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    expect(harness.ended[0].endReason).toBe('remote-hangup');
  });

  it('ignores a transfer outcome that arrives after the call has ended', async () => {
    const harness = await started();
    const { session, call } = await dial(harness);
    harness.client.blindTransfer(call.id, '4004');
    session.emit('ended', { originator: 'remote', cause: 'Terminated' });
    const updates = harness.updates.length;

    referHandlers(session).accepted(notify(200, 'OK'));
    expect(harness.updates).toHaveLength(updates);
    expect(harness.ended[0].endReason).toBe('remote-hangup');
  });

  it.todo(
    'ends the original call once the NOTIFY reports the transfer succeeded, as the design says it drops out (RFC 5589 section 6) - currently it never sends BYE and waits for the far end to hang up',
  );
});
