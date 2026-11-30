//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// DTMF through SipClient. A digit goes as an RFC 4733 telephone-event only
// when the account allows it, the answer negotiated telephone-event and the
// audio sender can insert events; otherwise it goes as SIP INFO so it is
// never silently dropped. Digits from the far end arrive as RFC 4733 events
// or as INFO; only events 0-9, *, #, A-D are passed on.

import type { DtmfMode, SipAccount } from '../src/types';

jest.mock('jssip', () => {
  const { EventEmitter: Emitter } = require('node:events');

  class RTCSession extends Emitter {
    ended = false;
    connection: unknown = undefined;
    remote_identity = {
      uri: { toString: () => 'sip:2002@example.com' },
      display_name: '',
    };
    sendDTMF = jest.fn();
    terminate = jest.fn();
    isEnded(): boolean {
      return this.ended;
    }
  }

  class UA extends Emitter {
    static instances: UA[] = [];
    sessions: RTCSession[] = [];
    call = jest.fn(() => {
      const session = new RTCSession();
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
  connection: unknown;
  sendDTMF: jest.Mock;
  emit(event: string, data?: unknown): boolean;
}

const jssip = jest.requireMock('jssip') as {
  UA: { instances: { sessions: FakeSession[] }[] };
};

import { mediaDevices } from 'react-native-webrtc';

import { SipClient } from '../src/sip/SipClient';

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

const ANSWER_WITH_EVENTS = [
  'v=0',
  'm=audio 49170 UDP/TLS/RTP/SAVPF 111 101',
  'a=rtpmap:111 opus/48000/2',
  'a=rtpmap:101 telephone-event/8000',
  '',
].join('\r\n');

const ANSWER_WITHOUT_EVENTS = [
  'v=0',
  'm=audio 49170 UDP/TLS/RTP/SAVPF 111',
  'a=rtpmap:111 opus/48000/2',
  '',
].join('\r\n');

function peerConnection(sdp: string, canInsertDTMF = true) {
  return {
    remoteDescription: { sdp },
    getSenders: () => [
      { track: { kind: 'video' }, dtmf: null },
      { track: { kind: 'audio' }, dtmf: { canInsertDTMF } },
    ],
  };
}

async function callWith(
  dtmfMode: DtmfMode,
  connection?: unknown,
): Promise<{ client: SipClient; session: FakeSession; callId: string }> {
  const client = new SipClient();
  await client.start({ ...account, dtmfMode }, 'secret');
  const call = await client.placeCall('2002');
  const ua = jssip.UA.instances[jssip.UA.instances.length - 1];
  const session = ua.sessions[ua.sessions.length - 1];
  session.connection = connection;
  return { client, session, callId: call.id };
}

function sentAs(session: FakeSession): string {
  return session.sendDTMF.mock.calls[0][1].transportType;
}

beforeEach(() => {
  jest.clearAllMocks();
  jssip.UA.instances.length = 0;
  (mediaDevices.getUserMedia as unknown as jest.Mock).mockResolvedValue({
    id: 'local-1',
    getTracks: () => [],
    getVideoTracks: () => [],
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('SipClient.sendDtmf', () => {
  it('sends RFC 4733 events when telephone-event was negotiated and the sender can insert them', async () => {
    const { client, session, callId } = await callWith(
      'auto',
      peerConnection(ANSWER_WITH_EVENTS),
    );
    client.sendDtmf(callId, '1#');
    expect(session.sendDTMF).toHaveBeenCalledWith('1#', {
      transportType: 'RFC2833',
      duration: 160,
      interToneGap: 80,
    });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('via RFC 4733'),
    );
  });

  it.each<DtmfMode>(['rfc4733', 'rfc2833', 'inband'])(
    'treats %s like auto when the answer allows events',
    async mode => {
      const { client, session, callId } = await callWith(
        mode,
        peerConnection(ANSWER_WITH_EVENTS),
      );
      client.sendDtmf(callId, '5');
      expect(sentAs(session)).toBe('RFC2833');
    },
  );

  it('falls back to SIP INFO when the answer did not negotiate telephone-event', async () => {
    const { client, session, callId } = await callWith(
      'rfc4733',
      peerConnection(ANSWER_WITHOUT_EVENTS),
    );
    client.sendDtmf(callId, '5');
    expect(sentAs(session)).toBe('INFO');
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('via SIP INFO'),
    );
  });

  it('falls back to SIP INFO when the audio sender cannot insert events', async () => {
    const { client, session, callId } = await callWith(
      'auto',
      peerConnection(ANSWER_WITH_EVENTS, false),
    );
    client.sendDtmf(callId, '5');
    expect(sentAs(session)).toBe('INFO');
  });

  it('falls back to SIP INFO before any answer has arrived', async () => {
    const { client, session, callId } = await callWith('auto', undefined);
    client.sendDtmf(callId, '5');
    expect(sentAs(session)).toBe('INFO');
  });

  it('falls back to SIP INFO when the connection has no remote description or senders', async () => {
    const { client, session, callId } = await callWith('auto', {
      remoteDescription: null,
    });
    client.sendDtmf(callId, '5');
    expect(sentAs(session)).toBe('INFO');
  });

  it('always uses SIP INFO when the account says so', async () => {
    const { client, session, callId } = await callWith(
      'info',
      peerConnection(ANSWER_WITH_EVENTS),
    );
    client.sendDtmf(callId, '5');
    expect(sentAs(session)).toBe('INFO');
  });

  it('cannot send to a call it does not know', async () => {
    const { client } = await callWith('auto');
    expect(() => client.sendDtmf('missing', '5')).toThrow(
      'No such call: missing',
    );
  });
});

describe('SipClient received DTMF', () => {
  async function listening() {
    const harness = await callWith('auto');
    const tones: { callId: string; tone: string }[] = [];
    harness.client.on('dtmf:received', event => tones.push(event));
    return { ...harness, tones };
  }

  function info(session: FakeSession, contentType: string, body?: string) {
    session.emit('newInfo', {
      originator: 'remote',
      info: { contentType, body },
    });
  }

  it('passes on an RFC 4733 event or dtmf-relay digit from the far end', async () => {
    const { session, callId, tones } = await listening();
    session.emit('newDTMF', { originator: 'remote', dtmf: { tone: '7' } });
    expect(tones).toEqual([{ callId, tone: '7' }]);
  });

  it('ignores the digits it sends itself', async () => {
    const { session, tones } = await listening();
    session.emit('newDTMF', { originator: 'local', dtmf: { tone: '7' } });
    session.emit('newInfo', {
      originator: 'local',
      info: { contentType: 'application/dtmf', body: '7' },
    });
    expect(tones).toEqual([]);
  });

  it.each(['0', '9', '*', '#', 'A', 'D'])(
    'passes on the application/dtmf digit %s',
    async digit => {
      const { session, callId, tones } = await listening();
      info(session, 'application/dtmf', `${digit}\r\n`);
      expect(tones).toEqual([{ callId, tone: digit }]);
    },
  );

  it('matches the content type without regard to case or parameters', async () => {
    const { session, tones } = await listening();
    info(session, 'Application/DTMF; charset=utf-8', '3');
    expect(tones.map(tone => tone.tone)).toEqual(['3']);
  });

  it('leaves application/dtmf-relay to JsSIP, which reports it as newDTMF', async () => {
    const { session, tones } = await listening();
    info(session, 'application/dtmf-relay', 'Signal=5\r\nDuration=160\r\n');
    expect(tones).toEqual([]);
  });

  it.each([
    ['another content type', 'text/plain', '5'],
    ['no content type', '', '5'],
    ['an empty body', 'application/dtmf', '  '],
    ['no body', 'application/dtmf', undefined],
    ['more than one digit', 'application/dtmf', '12'],
    ['a character that is no DTMF event', 'application/dtmf', 'E'],
  ])('ignores an INFO with %s', async (_label, contentType, body) => {
    const { session, tones } = await listening();
    session.emit('newInfo', {
      originator: 'remote',
      info: { contentType: contentType || undefined, body },
    });
    expect(tones).toEqual([]);
  });
});
