//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The parts of the SIP trace that sipTrace.test.ts does not reach: the
 * buffer stays bounded at its newest 500 messages, redaction can be turned
 * off for digest debugging, offsets are measured from the first message,
 * long messages are logged in numbered pieces small enough for logcat, the
 * proxy passes other assignments through untouched, and the media watch
 * reports ICE, DTLS and RTP state and stops when told to or when the call
 * closes.
 */

import { sipTrace } from '../src/sip/SipTrace';

const CRLF = '\r\n';

function message(lines: string[], body = ''): string {
  return lines.join(CRLF) + CRLF + CRLF + body;
}

const REGISTER = (cseq: number) =>
  message([
    'REGISTER sip:pbx.example.com SIP/2.0',
    `Call-ID: reg-1@192.0.2.50`,
    `CSeq: ${cseq} REGISTER`,
    'Content-Length: 0',
  ]);

function fakeSocket() {
  return {
    sent: [] as string[],
    ondata: (_data: string) => {},
    onconnect: () => {},
    send(payload: unknown) {
      this.sent.push(String(payload));
      return true;
    },
  };
}

let log: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(1_700_000_000_000);
  sipTrace.clear();
  sipTrace.setRedactCredentials(true);
  log = jest.spyOn(console, 'log').mockImplementation(() => {});
  sipTrace.setEnabled(true);
});

afterEach(() => {
  sipTrace.setEnabled(false);
  sipTrace.setRedactCredentials(true);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('capture control', () => {
  it('announces a change of state once and reports it', () => {
    log.mockClear();

    sipTrace.setEnabled(true);
    expect(log).not.toHaveBeenCalled();
    expect(sipTrace.isEnabled()).toBe(true);

    sipTrace.setEnabled(false);
    expect(log).toHaveBeenCalledWith('[sip] trace off');
    expect(sipTrace.isEnabled()).toBe(false);

    sipTrace.setEnabled(true);
    expect(log).toHaveBeenCalledWith('[sip] trace ON');
  });

  it('keeps the newest 500 messages and drops the oldest', () => {
    const traced = sipTrace.traceSocket(fakeSocket(), 'UDP');

    for (let cseq = 1; cseq <= 501; cseq++) {
      traced.send(REGISTER(cseq));
    }

    const entries = sipTrace.all();
    expect(entries).toHaveLength(500);
    expect(entries[0].raw).toContain('CSeq: 2 REGISTER');
    expect(entries[499].raw).toContain('CSeq: 501 REGISTER');
  });

  it('returns a copy, so a reader cannot alter the record', () => {
    sipTrace.traceSocket(fakeSocket(), 'UDP').send(REGISTER(1));

    sipTrace.all().pop();

    expect(sipTrace.all()).toHaveLength(1);
  });

  it('clears the record and restarts the offsets', () => {
    const traced = sipTrace.traceSocket(fakeSocket(), 'UDP');
    traced.send(REGISTER(1));
    jest.advanceTimersByTime(250);
    traced.send(REGISTER(2));

    expect(sipTrace.all().map(entry => entry.offsetMs)).toEqual([0, 250]);
    expect(sipTrace.all()[0].at).toBe(
      new Date(1_700_000_000_000).toISOString(),
    );

    sipTrace.clear();
    jest.advanceTimersByTime(1000);
    traced.send(REGISTER(3));

    expect(sipTrace.all()).toHaveLength(1);
    expect(sipTrace.all()[0].offsetMs).toBe(0);
  });
});

describe('redaction', () => {
  const AUTHORIZED = message([
    'REGISTER sip:pbx.example.com SIP/2.0',
    'CSeq: 2 REGISTER',
    'Authorization: Digest username="1001", realm="pbx.example.com", ' +
      'nonce="abc", response="6629fae49393a05397450978507c4ef1"',
    'Proxy-Authorization: Digest username="1001", RESPONSE="0011"',
    'Content-Length: 0',
  ]);

  it('redacts every digest response, in any case', () => {
    sipTrace.traceSocket(fakeSocket(), 'UDP').send(AUTHORIZED);

    const raw = sipTrace.all()[0].raw;
    expect(raw).not.toContain('6629fae49393a05397450978507c4ef1');
    expect(raw).not.toContain('"0011"');
    expect(raw).toContain('RESPONSE="<redacted>"');
  });

  it('keeps the digest response when redaction is turned off', () => {
    sipTrace.setRedactCredentials(false);
    sipTrace.traceSocket(fakeSocket(), 'UDP').send(AUTHORIZED);

    expect(sipTrace.all()[0].raw).toBe(AUTHORIZED);
  });
});

describe('the socket proxy', () => {
  it('passes other assignments through to the transport', () => {
    const socket = fakeSocket();
    const traced = sipTrace.traceSocket(socket, 'TCP');
    const onconnect = jest.fn();

    traced.onconnect = onconnect;
    socket.onconnect();

    expect(onconnect).toHaveBeenCalled();
    expect(sipTrace.all()).toHaveLength(0);
  });

  it('stores a non-function ondata as given', () => {
    const socket = fakeSocket();
    const traced = sipTrace.traceSocket(socket, 'TCP');

    (traced as { ondata: unknown }).ondata = null;

    expect(socket.ondata).toBeNull();
  });

  it('records a non-string payload by its string form', () => {
    const socket = fakeSocket();
    const traced = sipTrace.traceSocket(socket, 'UDP');

    traced.send({ toString: () => REGISTER(1) });

    expect(sipTrace.all()[0].raw).toBe(REGISTER(1));
    expect(socket.sent).toEqual([REGISTER(1)]);
  });
});

describe('header and body reading', () => {
  it('skips a header line with no colon and finds the next', () => {
    sipTrace
      .traceSocket(fakeSocket(), 'UDP')
      .send(
        message([
          'OPTIONS sip:pbx.example.com SIP/2.0',
          'malformed line',
          'call-id:  spaced@192.0.2.50  ',
          'CSeq: 7 OPTIONS',
        ]),
      );

    const entry = sipTrace.all()[0];
    expect(entry.callId).toBe('spaced@192.0.2.50');
    expect(entry.method).toBe('OPTIONS');
  });

  it('leaves method and call id unset when the message has none', () => {
    sipTrace.traceSocket(fakeSocket(), 'UDP').send('garbage with no headers');

    const entry = sipTrace.all()[0];
    expect(entry.summary).toBe('garbage with no headers');
    expect(entry.method).toBeUndefined();
    expect(entry.callId).toBeUndefined();
    expect(sipTrace.sdpExchanges()).toEqual([]);
  });

  it('ignores an SDP content type with an empty body', () => {
    sipTrace
      .traceSocket(fakeSocket(), 'UDP')
      .send(
        message([
          'INVITE sip:1002@pbx.example.com SIP/2.0',
          'CSeq: 1 INVITE',
          'Content-Type: application/sdp',
          'Content-Length: 0',
        ]),
      );

    expect(sipTrace.sdpExchanges()).toEqual([]);
    expect(sipTrace.dumpSdp()).toBe('No SDP captured.');
  });

  it('labels an SDP exchange with no Call-ID as unknown in the dump', () => {
    sipTrace
      .traceSocket(fakeSocket(), 'UDP')
      .send(
        message(
          [
            'INVITE sip:1002@pbx.example.com SIP/2.0',
            'CSeq: 1 INVITE',
            'Content-Type: Application/SDP',
          ],
          'v=0\r\n',
        ),
      );

    expect(sipTrace.dumpSdp()).toContain('call-id ? ===');
    expect(sipTrace.sdpExchanges()[0]).toMatchObject({
      role: 'offer',
      method: 'INVITE',
      carriedBy: 'INVITE sip:1002@pbx.example.com SIP/2.0',
    });
  });

  it('counts three- and four-byte characters as such', () => {
    const traced = sipTrace.traceSocket(fakeSocket(), 'UDP');
    // U+20AC is three bytes in UTF-8, U+10348 (outside the BMP) is four.
    traced.send('X: €');
    traced.send('X: \u{10348}');

    const [three, four] = sipTrace.all();
    expect(three.bytes).toBe(3 + 3);
    expect(four.bytes).toBe(3 + 4);
  });
});

describe('console output', () => {
  it('logs a message with its direction, transport, size and first line', () => {
    const socket = fakeSocket();
    const traced = sipTrace.traceSocket(socket, 'TLS');
    traced.ondata = () => {};
    log.mockClear();

    socket.ondata(REGISTER(1));

    const bytes = REGISTER(1).length;
    expect(log).toHaveBeenCalledWith(
      `[sip] <-- TLS ${bytes}B  REGISTER sip:pbx.example.com SIP/2.0`,
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('    CSeq: 1 REGISTER'),
    );
  });

  it('logs a keep-alive as one short line', () => {
    log.mockClear();

    sipTrace.traceSocket(fakeSocket(), 'UDP').send('\r\n\r\n');

    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('[sip] --> UDP keep-alive');
  });

  it('splits a long message into numbered pieces under the logcat limit', () => {
    const body = 'a=candidate:' + 'x'.repeat(5200);
    log.mockClear();

    sipTrace
      .traceSocket(fakeSocket(), 'UDP')
      .send(
        message(
          [
            'INVITE sip:1002@pbx.example.com SIP/2.0',
            'CSeq: 1 INVITE',
            'Content-Type: application/sdp',
          ],
          body,
        ),
      );

    const pieces = log.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.startsWith('[sip] (part '));
    expect(pieces).toHaveLength(3);
    expect(pieces[0]).toMatch(/^\[sip\] \(part 1\/3\)\n/);
    expect(pieces[2]).toMatch(/^\[sip\] \(part 3\/3\)\n/);
    for (const piece of pieces) {
      expect(piece.length).toBeLessThan(4000);
    }
    // Reassembled, the pieces are the whole indented message.
    const joined = pieces.map(piece => piece.replace(/^.*\n/, '')).join('');
    expect(joined).toContain('x'.repeat(5200));
  });
});

describe('dump', () => {
  it('writes each message with its offset, time, direction and size', () => {
    const socket = fakeSocket();
    const traced = sipTrace.traceSocket(socket, 'UDP');
    traced.ondata = () => {};

    traced.send(REGISTER(1));
    jest.advanceTimersByTime(40);
    socket.ondata(REGISTER(1).replace(/^REGISTER [^\r]*/, 'SIP/2.0 200 OK'));

    const dump = sipTrace.dump();
    const at = new Date(1_700_000_000_000).toISOString();
    expect(dump).toContain(
      `=== +0ms ${at} --> UDP ${REGISTER(1).length} bytes ===\n${REGISTER(1)}`,
    );
    expect(dump).toContain('=== +40ms ');
    expect(dump).toContain('<-- UDP');
  });
});

describe('watchPeerConnection', () => {
  type Listener = () => void;

  function peer(stats: Record<string, unknown>[] = []) {
    const listeners: Record<string, Listener> = {};
    return {
      iceConnectionState: 'checking',
      connectionState: 'connecting',
      signalingState: 'stable',
      iceGatheringState: 'gathering',
      listeners,
      addEventListener: jest.fn((type: string, listener: Listener) => {
        listeners[type] = listener;
      }),
      getStats: jest.fn(async () => ({
        forEach: (fn: (stat: Record<string, unknown>) => void) =>
          stats.forEach(fn),
      })),
    };
  }

  const lines = () => log.mock.calls.map(([line]) => String(line));
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it('does nothing while capture is off', () => {
    sipTrace.setEnabled(false);
    const pc = peer();

    const stop = sipTrace.watchPeerConnection(pc, 'abcdef0123456789');
    jest.advanceTimersByTime(10_000);

    expect(pc.addEventListener).not.toHaveBeenCalled();
    expect(pc.getStats).not.toHaveBeenCalled();
    expect(() => stop()).not.toThrow();
  });

  it('logs the starting states and every state change, tagged by call', () => {
    const pc = peer();
    log.mockClear();

    sipTrace.watchPeerConnection(pc, 'abcdef0123456789');
    expect(lines()[0]).toBe(
      '[media] abcdef01 watching  ice=checking conn=connecting sig=stable gather=gathering',
    );
    expect(Object.keys(pc.listeners).sort()).toEqual([
      'connectionstatechange',
      'iceconnectionstatechange',
      'icegatheringstatechange',
      'signalingstatechange',
    ]);

    pc.iceConnectionState = 'connected';
    pc.listeners.iceconnectionstatechange();

    expect(lines()).toContain(
      '[media] abcdef01 iceconnectionstatechange  ice=connected conn=connecting sig=stable gather=gathering',
    );
  });

  it('reports DTLS, the selected pair and RTP both ways every two seconds', async () => {
    const pc = peer([
      {
        id: 'T1',
        type: 'transport',
        dtlsState: 'connected',
        selectedCandidatePairId: 'P1',
      },
      {
        id: 'P1',
        type: 'candidate-pair',
        localCandidateId: 'L1',
        remoteCandidateId: 'R1',
        state: 'succeeded',
      },
      {
        id: 'L1',
        type: 'local-candidate',
        address: '192.0.2.50',
        port: 40000,
        candidateType: 'host',
      },
      {
        id: 'R1',
        type: 'remote-candidate',
        ip: '192.0.2.10',
        port: 20000,
        candidateType: 'relay',
      },
      { id: 'O1', type: 'outbound-rtp', packetsSent: 120 },
      { id: 'O2', type: 'outbound-rtp', packetsSent: 30 },
      {
        id: 'I1',
        type: 'inbound-rtp',
        kind: 'audio',
        packetsReceived: 100,
        audioLevel: 0.25,
        totalAudioEnergy: 1.5,
      },
      // A video stream read last must not report the call as silent.
      { id: 'I2', type: 'inbound-rtp', mediaType: 'video', packetsReceived: 7 },
      {
        id: 'M1',
        type: 'media-source',
        kind: 'audio',
        totalAudioEnergy: 0.75,
      },
      { id: 'M2', type: 'media-source', kind: 'video' },
    ]);
    sipTrace.watchPeerConnection(pc, 'abcdef0123456789');
    log.mockClear();

    jest.advanceTimersByTime(1999);
    expect(pc.getStats).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    await flush();

    expect(lines()).toEqual([
      '[media] abcdef01 dtls=connected ' +
        'pair=192.0.2.50:40000/host <> 192.0.2.10:20000/relay (succeeded) ' +
        'rtp sent=150 recv=107 recvLevel=0.250 recvEnergy=1.500 micEnergy=0.750',
    ]);
  });

  it('reports what it can when stats are missing', async () => {
    const pc = peer([
      { id: 'T1', type: 'transport', selectedCandidatePairId: 'P1' },
      { id: 'P1', type: 'candidate-pair', state: 'in-progress' },
      { id: 'I1', type: 'inbound-rtp' },
      { id: 'O1', type: 'outbound-rtp' },
      { id: 'M1', type: 'media-source', kind: 'audio' },
    ]);
    sipTrace.watchPeerConnection(pc, 'abcdef0123456789');
    log.mockClear();

    jest.advanceTimersByTime(2000);
    await flush();

    expect(lines()).toEqual([
      '[media] abcdef01 dtls=? pair=? <> ? (in-progress) rtp sent=0 recv=0 ' +
        'recvLevel=0.000 recvEnergy=0.000 micEnergy=0.000',
    ]);
  });

  it('reports no pair before one is selected', async () => {
    const pc = peer([{ id: 'T1', type: 'transport', dtlsState: 'new' }]);
    sipTrace.watchPeerConnection(pc, 'abcdef0123456789');
    log.mockClear();

    jest.advanceTimersByTime(2000);
    await flush();

    expect(lines()[0]).toContain('dtls=new pair=none ');
  });

  it('stops polling when the caller stops it', () => {
    const pc = peer();
    const stop = sipTrace.watchPeerConnection(pc, 'abcdef0123456789');

    stop();
    jest.advanceTimersByTime(10_000);

    expect(pc.getStats).not.toHaveBeenCalled();
  });

  it('stops polling once the connection or signalling closes', () => {
    for (const close of [
      (pc: ReturnType<typeof peer>) => (pc.signalingState = 'closed'),
      (pc: ReturnType<typeof peer>) => (pc.connectionState = 'closed'),
    ]) {
      const pc = peer();
      sipTrace.watchPeerConnection(pc, 'abcdef0123456789');

      jest.advanceTimersByTime(2000);
      expect(pc.getStats).toHaveBeenCalledTimes(1);

      close(pc);
      jest.advanceTimersByTime(10_000);
      expect(pc.getStats).toHaveBeenCalledTimes(1);
    }
  });

  it('stops polling when capture is turned off', () => {
    const pc = peer();
    sipTrace.watchPeerConnection(pc, 'abcdef0123456789');

    sipTrace.setEnabled(false);
    jest.advanceTimersByTime(10_000);
    sipTrace.setEnabled(true);
    jest.advanceTimersByTime(10_000);

    expect(pc.getStats).not.toHaveBeenCalled();
  });

  it('stops polling when stats cannot be read', async () => {
    const pc = peer();
    pc.getStats.mockRejectedValue(new Error('closed'));
    sipTrace.watchPeerConnection(pc, 'abcdef0123456789');

    jest.advanceTimersByTime(2000);
    await flush();
    jest.advanceTimersByTime(10_000);

    expect(pc.getStats).toHaveBeenCalledTimes(1);
  });
});
