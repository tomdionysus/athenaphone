//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the seam between the SIP client and the platform keeps the laws in
// docs/principles-and-laws.md: an incoming call rings at once, a hang-up from
// the app or the system UI always reaches SIP whatever state the call is in,
// every ended call is recorded (an unanswered inbound one as missed) without
// the history write holding up the system UI or the audio, one tap places one
// call, a call the microphone cannot serve is never started, and the audio
// session lasts exactly as long as the last call leg.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

import { AudioService } from '../src/services/AudioService';
import { CallController } from '../src/services/CallController';
import { CallKeepService } from '../src/services/CallKeepService';
import { CredentialStore } from '../src/services/CredentialStore';
import { DtmfTone } from '../src/services/DtmfTone';
import { PermissionsService } from '../src/services/PermissionsService';
import { PjsipEngine } from '../src/services/PjsipEngine';
import { RegistrationNotice } from '../src/services/RegistrationNotice';
import { sipClient } from '../src/sip/SipClient';
import { useAccountStore } from '../src/store/accountStore';
import { useCallStore } from '../src/store/callStore';
import { useHistoryStore } from '../src/store/historyStore';
import { defaultSettings, useSettingsStore } from '../src/store/settingsStore';
import type { Call, SipAccount } from '../src/types';

jest.mock('../src/sip/SipClient', () => {
  const { TypedEmitter } = jest.requireActual('../src/utils/emitter');
  const client = new TypedEmitter();
  Object.assign(client, {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    placeCall: jest.fn(),
    getCall: jest.fn(),
    answerCall: jest.fn().mockResolvedValue(undefined),
    rejectCall: jest.fn(),
    hangup: jest.fn(),
    setMuted: jest.fn(),
    setHold: jest.fn(),
    setVideoEnabled: jest.fn(),
    switchCamera: jest.fn(),
    upgradeToVideo: jest.fn().mockResolvedValue(undefined),
    sendDtmf: jest.fn(),
    blindTransfer: jest.fn(),
    attendedTransfer: jest.fn(),
  });
  return { sipClient: client };
});

jest.mock('../src/services/CallKeepService', () => {
  const { TypedEmitter } = jest.requireActual('../src/utils/emitter');
  const service = new TypedEmitter();
  Object.assign(service, {
    isReady: false,
    setup: jest.fn(),
    teardown: jest.fn(),
    reportIncoming: jest.fn(),
    reportOutgoing: jest.fn(),
    reportRinging: jest.fn(),
    reportConnected: jest.fn(),
    reportEnded: jest.fn(),
    syncMuted: jest.fn(),
    syncHold: jest.fn(),
  });
  return { CallKeepService: service };
});

jest.mock('../src/services/AudioService', () => ({
  AudioService: {
    start: jest.fn(),
    stop: jest.fn(),
    startRingtone: jest.fn(),
    stopRingtone: jest.fn(),
    startRingback: jest.fn(),
    stopRingback: jest.fn(),
    setSpeaker: jest.fn(),
    setMicrophoneMuted: jest.fn(),
  },
}));

jest.mock('../src/services/PermissionsService', () => ({
  PermissionsService: {
    requestForCall: jest.fn(),
    requestForTelecom: jest.fn(),
  },
}));

jest.mock('../src/services/CredentialStore', () => ({
  CredentialStore: { load: jest.fn(), save: jest.fn(), remove: jest.fn() },
}));

jest.mock('../src/services/DtmfTone', () => ({
  DtmfTone: { play: jest.fn() },
}));

jest.mock('../src/services/RegistrationNotice', () => ({
  RegistrationNotice: { sync: jest.fn() },
}));

jest.mock('../src/services/PjsipEngine', () => ({
  PjsipEngine: {
    available: jest.fn(() => false),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    setLogLevel: jest.fn().mockResolvedValue(undefined),
    setMessageTrace: jest.fn().mockResolvedValue(undefined),
    on: jest.fn(() => () => {}),
  },
}));

// The mocks, typed for the assertions below.
const sip = sipClient as unknown as Record<string, jest.Mock> & {
  emit: (event: string, payload: unknown) => void;
};
const callKeep = CallKeepService as unknown as Record<string, jest.Mock> & {
  isReady: boolean;
  emit: (event: string, payload?: unknown) => void;
};
const audio = AudioService as unknown as Record<string, jest.Mock>;
const permissions = PermissionsService as unknown as Record<string, jest.Mock>;
const credentials = CredentialStore as unknown as Record<string, jest.Mock>;
const dtmfTone = DtmfTone as unknown as Record<string, jest.Mock>;
const notice = RegistrationNotice as unknown as Record<string, jest.Mock>;
const pjsip = PjsipEngine as unknown as Record<string, jest.Mock>;

/** Calls the fake SIP client knows about, by id. */
const live = new Map<string, Call>();

const account: SipAccount = {
  id: 'acct-1',
  name: 'Work',
  username: '1003',
  domain: 'sip.example.com',
  transport: 'udp',
  server: '192.0.2.10',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [],
  dtmfMode: 'auto',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

function makeCall(overrides: Partial<Call> = {}): Call {
  return {
    id: 'call-1',
    accountId: account.id,
    direction: 'inbound',
    state: 'ringing',
    remoteUri: '1001',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: 1_000,
    ...overrides,
  };
}

/** The SIP client reports a new leg. */
function arrive(call: Call): void {
  live.set(call.id, call);
  sip.emit('call:new', call);
}

/** The SIP client reports a change to a leg. */
function update(call: Call): void {
  live.set(call.id, call);
  sip.emit('call:update', call);
}

/** The SIP client reports that a leg has ended. */
function end(call: Call): void {
  live.delete(call.id);
  sip.emit('call:ended', call);
}

/** Let promise chains the controller started without awaiting run out. */
const flush = () => new Promise<void>(resolve => setImmediate(() => resolve()));

function onPlatform(os: 'ios' | 'android'): void {
  jest.replaceProperty(Platform, 'OS', os);
}

async function start(
  settings: Partial<typeof defaultSettings> = {},
): Promise<void> {
  CallController.dispose();
  useSettingsStore.setState({ ...defaultSettings, ...settings });
  await CallController.init();
}

beforeEach(async () => {
  jest.clearAllMocks();
  live.clear();
  callKeep.isReady = false;
  sip.getCall.mockImplementation((id: string) => live.get(id));
  permissions.requestForCall.mockResolvedValue(true);
  permissions.requestForTelecom.mockResolvedValue(true);
  callKeep.setup.mockImplementation(async () => {
    callKeep.isReady = true;
    return true;
  });

  useCallStore.getState().reset();
  useHistoryStore.setState({ entries: [] });
  useAccountStore.setState({
    accounts: [account],
    activeAccountId: account.id,
    registration: { state: 'unregistered' },
  });
  await AsyncStorage.clear();
  onPlatform('android');
  await start();
});

afterEach(() => {
  CallController.dispose();
  jest.restoreAllMocks();
});

describe('starting up', () => {
  it('sets up the system call UI once the telecom permission is granted', () => {
    expect(permissions.requestForTelecom).toHaveBeenCalledTimes(1);
    expect(callKeep.setup).toHaveBeenCalledTimes(1);
  });

  it('runs on the in-app call UI alone when the telecom permission is denied', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    permissions.requestForTelecom.mockResolvedValueOnce(false);
    callKeep.isReady = false;
    callKeep.setup.mockClear();

    await start();

    expect(callKeep.setup).not.toHaveBeenCalled();
    // Calls still arrive and ring.
    arrive(makeCall());
    expect(audio.startRingtone).toHaveBeenCalledTimes(1);
    expect(callKeep.reportIncoming).not.toHaveBeenCalled();
  });

  it('asks for nothing telecom-related when the system call UI is off', async () => {
    permissions.requestForTelecom.mockClear();
    callKeep.setup.mockClear();

    await start({ useSystemCallUi: false });

    expect(permissions.requestForTelecom).not.toHaveBeenCalled();
    expect(callKeep.setup).not.toHaveBeenCalled();
  });

  it('runs on JsSIP unless the PJSIP engine is asked for', async () => {
    credentials.load.mockResolvedValue('secret');
    await CallController.connectActiveAccount();
    expect(sip.start).toHaveBeenCalledWith(account, 'secret');
    expect(pjsip.start).not.toHaveBeenCalled();
  });

  it('runs on the PJSIP engine when asked for and the platform has it', async () => {
    credentials.load.mockResolvedValue('secret');
    pjsip.available.mockReturnValue(true);

    await start({ pjsipEngine: true });
    await CallController.connectActiveAccount();

    expect(pjsip.start).toHaveBeenCalledWith(
      expect.objectContaining({ username: '1003', domain: 'sip.example.com' }),
      'secret',
      null,
    );
    expect(sip.start).not.toHaveBeenCalled();
  });

  it("keeps the PJSIP engine's trace with the SIP logging setting", async () => {
    pjsip.available.mockReturnValue(true);

    await start({ pjsipEngine: true, verboseSipLogging: true });
    expect(pjsip.setMessageTrace).toHaveBeenLastCalledWith(true);

    await useSettingsStore.getState().set('verboseSipLogging', false);
    expect(pjsip.setMessageTrace).toHaveBeenLastCalledWith(false);
    // Another setting changing leaves the trace alone.
    await useSettingsStore.getState().set('autoAnswer', true);
    expect(pjsip.setMessageTrace).toHaveBeenCalledTimes(2);

    CallController.dispose();
    await useSettingsStore.getState().set('verboseSipLogging', true);
    expect(pjsip.setMessageTrace).toHaveBeenCalledTimes(2);
  });

  it('stays on JsSIP when the PJSIP engine is asked for but missing', async () => {
    credentials.load.mockResolvedValue('secret');
    pjsip.available.mockReturnValue(false);

    await start({ pjsipEngine: true });
    await CallController.connectActiveAccount();

    expect(sip.start).toHaveBeenCalledWith(account, 'secret');
    expect(pjsip.start).not.toHaveBeenCalled();
  });

  it('binds once however many times it is started', async () => {
    await CallController.init();
    await CallController.init();

    arrive(makeCall());
    expect(audio.startRingtone).toHaveBeenCalledTimes(1);
    expect(callKeep.setup).toHaveBeenCalledTimes(1);
  });

  it('stops listening and tears the system UI down when disposed', () => {
    CallController.dispose();

    expect(callKeep.teardown).toHaveBeenCalled();
    arrive(makeCall());
    callKeep.emit('end', { callId: 'call-1' });
    expect(useCallStore.getState().calls).toHaveLength(0);
    expect(audio.startRingtone).not.toHaveBeenCalled();
    expect(sip.hangup).not.toHaveBeenCalled();
  });
});

describe('the account', () => {
  it('registers the active account with its saved password', async () => {
    credentials.load.mockResolvedValueOnce('s3cret');

    await CallController.connectActiveAccount();

    expect(credentials.load).toHaveBeenCalledWith(account.id);
    expect(sip.start).toHaveBeenCalledWith(account, 's3cret');
  });

  it('shows why it cannot register an account with no saved password', async () => {
    credentials.load.mockResolvedValueOnce(undefined);

    await CallController.connectActiveAccount();

    expect(sip.start).not.toHaveBeenCalled();
    expect(useAccountStore.getState().registration).toEqual(
      expect.objectContaining({ state: 'failed', reason: expect.any(String) }),
    );
  });

  it('goes offline when the active account is disabled', async () => {
    useAccountStore.setState({ accounts: [{ ...account, enabled: false }] });

    await CallController.connectActiveAccount();

    expect(sip.stop).toHaveBeenCalled();
    expect(sip.start).not.toHaveBeenCalled();
  });

  it('goes offline when there is no account', async () => {
    useAccountStore.setState({ accounts: [], activeAccountId: undefined });

    await CallController.connectActiveAccount();

    expect(sip.stop).toHaveBeenCalled();
    expect(sip.start).not.toHaveBeenCalled();
  });

  it('clears every call when it disconnects', async () => {
    arrive(makeCall());

    await CallController.disconnect();

    expect(sip.stop).toHaveBeenCalled();
    expect(useCallStore.getState().calls).toHaveLength(0);
  });

  it('shows the registration the server reported and brings the notice into line', () => {
    sip.emit('registration', { state: 'registered', statusCode: 200 });

    expect(useAccountStore.getState().registration).toEqual({
      state: 'registered',
      statusCode: 200,
    });
    expect(notice.sync).toHaveBeenCalledTimes(1);
  });
});

describe('placing a call', () => {
  const outbound = makeCall({ direction: 'outbound', state: 'connecting' });

  beforeEach(() => {
    sip.placeCall.mockResolvedValue(outbound);
  });

  it('never starts a call the microphone cannot serve', async () => {
    permissions.requestForCall.mockResolvedValueOnce(false);

    await expect(CallController.placeCall('1001')).rejects.toThrow(
      /microphone/i,
    );
    expect(sip.placeCall).not.toHaveBeenCalled();
    expect(callKeep.reportOutgoing).not.toHaveBeenCalled();
    expect(audio.start).not.toHaveBeenCalled();
  });

  it('places it, tells the system and enters in-call audio on Android', async () => {
    await expect(CallController.placeCall('1001')).resolves.toBe(outbound);

    expect(permissions.requestForCall).toHaveBeenCalledWith(false);
    expect(sip.placeCall).toHaveBeenCalledWith('1001', { video: false });
    expect(callKeep.reportOutgoing).toHaveBeenCalledWith(outbound);
    expect(audio.start).toHaveBeenCalledWith(false);
  });

  it('offers video by default when the user prefers it, unless told otherwise', async () => {
    useSettingsStore.setState({ preferVideo: true });

    await CallController.placeCall('1001');
    expect(sip.placeCall).toHaveBeenLastCalledWith('1001', { video: true });
    expect(permissions.requestForCall).toHaveBeenLastCalledWith(true);

    await CallController.placeCall('1001', false);
    expect(sip.placeCall).toHaveBeenLastCalledWith('1001', { video: false });
  });

  it('places one call for a double tap', async () => {
    let grant!: (granted: boolean) => void;
    permissions.requestForCall.mockReturnValueOnce(
      new Promise<boolean>(resolve => {
        grant = resolve;
      }),
    );

    const first = CallController.placeCall('1001');
    await expect(CallController.placeCall('1001')).rejects.toThrow(
      /already being placed/,
    );
    grant(true);
    await first;

    expect(sip.placeCall).toHaveBeenCalledTimes(1);
  });

  it('lets the next call through once a placement has failed', async () => {
    sip.placeCall.mockRejectedValueOnce(new Error('transport down'));
    await expect(CallController.placeCall('1001')).rejects.toThrow(
      'transport down',
    );

    await expect(CallController.placeCall('1001')).resolves.toBe(outbound);
  });

  it('waits for CallKit to hand over the audio session on iOS', async () => {
    onPlatform('ios');
    const video = { ...outbound, hasVideo: true };
    sip.placeCall.mockResolvedValueOnce(video);
    live.set(video.id, video);

    await CallController.placeCall('1001', true);
    expect(audio.start).not.toHaveBeenCalled();

    callKeep.emit('audioSessionActivated');
    expect(audio.start).toHaveBeenCalledWith(true);
  });

  it('starts audio straight away on iOS when CallKit is not in use', async () => {
    onPlatform('ios');
    callKeep.isReady = false;

    await CallController.placeCall('1001');
    expect(audio.start).toHaveBeenCalledWith(false);
  });

  it('places a call the system dialler handed over', async () => {
    callKeep.emit('startCall', { handle: '1002', video: false });
    await flush();

    expect(sip.placeCall).toHaveBeenCalledWith('1002', { video: false });
  });

  it('plays ringback once the far end rings, and stops it when they answer', () => {
    arrive(outbound);
    update({ ...outbound, state: 'ringing' });

    expect(callKeep.reportRinging).toHaveBeenCalledWith(outbound.id);
    expect(audio.startRingback).toHaveBeenCalledTimes(1);

    const active = { ...outbound, state: 'active' as const, answeredAt: 2_000 };
    update(active);

    expect(audio.stopRingback).toHaveBeenCalled();
    expect(callKeep.reportConnected).toHaveBeenCalledWith(
      outbound.id,
      'outbound',
    );
    expect(useCallStore.getState().calls).toEqual([active]);
  });

  it('starts a consultation call with the current call on hold', async () => {
    const held = makeCall({ id: 'call-0', state: 'active', answeredAt: 1 });
    arrive(held);

    await CallController.startConsultationCall(held.id, '1002');

    expect(sip.setHold).toHaveBeenCalledWith(held.id, true);
    expect(callKeep.syncHold).toHaveBeenCalledWith(held.id, true);
    expect(sip.placeCall).toHaveBeenCalledWith('1002', { video: false });
    expect(sip.setHold.mock.invocationCallOrder[0]).toBeLessThan(
      sip.placeCall.mock.invocationCallOrder[0],
    );
  });
});

describe('an incoming call', () => {
  it('rings at once, before anything is awaited', () => {
    arrive(makeCall());

    expect(audio.startRingtone).toHaveBeenCalledTimes(1);
    expect(useCallStore.getState().calls).toHaveLength(1);
  });

  it('rings in the app and shows the system call screen on Android, which does not ring itself', () => {
    arrive(makeCall());

    expect(callKeep.reportIncoming).toHaveBeenCalledWith(makeCall());
    expect(audio.startRingtone).toHaveBeenCalledTimes(1);
  });

  it('leaves the ringing to CallKit on iOS', () => {
    onPlatform('ios');
    arrive(makeCall());

    expect(callKeep.reportIncoming).toHaveBeenCalled();
    expect(audio.startRingtone).not.toHaveBeenCalled();
  });

  it('rings in the app when the system call UI is off', async () => {
    await start({ useSystemCallUi: false });
    callKeep.isReady = false;
    arrive(makeCall());

    expect(callKeep.reportIncoming).not.toHaveBeenCalled();
    expect(audio.startRingtone).toHaveBeenCalledTimes(1);
  });

  it('stays silent when the ringtone is turned off', async () => {
    await start({ ringtoneEnabled: false });
    arrive(makeCall());
    expect(audio.startRingtone).not.toHaveBeenCalled();

    await start({ ringtoneEnabled: false, useSystemCallUi: false });
    callKeep.isReady = false;
    arrive(makeCall({ id: 'call-2' }));
    expect(audio.startRingtone).not.toHaveBeenCalled();
  });

  it('does not ring for our own outbound call', () => {
    arrive(makeCall({ direction: 'outbound', state: 'connecting' }));
    expect(audio.startRingtone).not.toHaveBeenCalled();
    expect(callKeep.reportIncoming).not.toHaveBeenCalled();
  });

  it('answers by itself in auto-answer mode', async () => {
    await start({ autoAnswer: true });
    arrive(makeCall());
    await flush();

    expect(sip.answerCall).toHaveBeenCalledWith('call-1', false);
  });

  it('answers with the media the call offered, stopping the ring first', async () => {
    const video = makeCall({ hasVideo: true });
    arrive(video);

    await CallController.answerCall(video.id);

    expect(permissions.requestForCall).toHaveBeenCalledWith(true);
    expect(audio.stopRingtone).toHaveBeenCalled();
    expect(sip.answerCall).toHaveBeenCalledWith(video.id, true);
    expect(audio.stopRingtone.mock.invocationCallOrder[0]).toBeLessThan(
      sip.answerCall.mock.invocationCallOrder[0],
    );
    expect(audio.start).toHaveBeenCalledWith(true);
  });

  it('answers a video call with audio only when asked', async () => {
    arrive(makeCall({ hasVideo: true }));

    await CallController.answerCall('call-1', false);

    expect(sip.answerCall).toHaveBeenCalledWith('call-1', false);
    expect(audio.start).toHaveBeenCalledWith(false);
  });

  it('declines rather than answering into a dead microphone', async () => {
    permissions.requestForCall.mockResolvedValueOnce(false);
    arrive(makeCall());

    await CallController.answerCall('call-1');

    expect(sip.answerCall).not.toHaveBeenCalled();
    expect(sip.rejectCall).toHaveBeenCalledWith('call-1');
  });

  it('ignores an answer for a call that has already gone', async () => {
    await CallController.answerCall('gone');

    expect(sip.answerCall).not.toHaveBeenCalled();
    expect(permissions.requestForCall).not.toHaveBeenCalled();
  });

  it('answers when the user answers on the system call screen', async () => {
    arrive(makeCall());
    callKeep.emit('answer', { callId: 'call-1' });
    await flush();

    expect(sip.answerCall).toHaveBeenCalledWith('call-1', false);
  });

  it('stops ringing and declines when the user declines', () => {
    arrive(makeCall());
    CallController.rejectCall('call-1');

    expect(audio.stopRingtone).toHaveBeenCalled();
    expect(sip.rejectCall).toHaveBeenCalledWith('call-1');
  });

  it('declines a ringing call ended from the system call screen', () => {
    arrive(makeCall());
    callKeep.emit('end', { callId: 'call-1' });

    expect(sip.rejectCall).toHaveBeenCalledWith('call-1');
    expect(audio.stopRingtone).toHaveBeenCalled();
  });
});

describe('hanging up', () => {
  it('hangs up from the app', () => {
    CallController.hangup('call-1');
    expect(sip.hangup).toHaveBeenCalledWith('call-1');
  });

  it.each([
    [
      'an outbound call still connecting',
      { direction: 'outbound', state: 'connecting' },
    ],
    ['an outbound call ringing', { direction: 'outbound', state: 'ringing' }],
    [
      'an inbound call being answered',
      { direction: 'inbound', state: 'answering' },
    ],
    ['an active call', { state: 'active' }],
    ['a call on hold', { state: 'held' }],
    ['a call the far end holds', { state: 'remote-held' }],
  ] as const)(
    'hangs up %s from the system call screen',
    (_label, overrides) => {
      arrive(makeCall(overrides as Partial<Call>));
      callKeep.emit('end', { callId: 'call-1' });

      expect(sip.hangup).toHaveBeenCalledWith('call-1');
    },
  );

  it('still sends the hang-up when the app has lost track of the call', () => {
    callKeep.emit('end', { callId: 'unknown' });
    expect(sip.hangup).toHaveBeenCalledWith('unknown');
  });

  it('hangs up without the system call UI ever having been set up', async () => {
    await start({ useSystemCallUi: false });
    callKeep.isReady = false;

    CallController.hangup('call-1');
    expect(sip.hangup).toHaveBeenCalledWith('call-1');
  });
});

describe('a call that ends', () => {
  it('records an unanswered inbound call as missed and tells the system so', () => {
    const call = makeCall();
    arrive(call);
    const ended = {
      ...call,
      state: 'ended' as const,
      endedAt: 5_000,
      endReason: 'cancelled' as const,
    };

    end(ended);

    expect(audio.stopRingtone).toHaveBeenCalled();
    expect(useHistoryStore.getState().entries).toEqual([
      expect.objectContaining({ id: call.id, missed: true }),
    ]);
    expect(callKeep.reportEnded).toHaveBeenCalledWith(call.id, 'missed');
    expect(useCallStore.getState().calls).toHaveLength(0);
    // Recents reports it; it does not stay on the call screen.
    expect(useCallStore.getState().concluded).toBeUndefined();
  });

  it('records an inbound call the user declined as declined, not missed, and reports a local end', () => {
    const call = makeCall();
    arrive(call);
    callKeep.emit('end', { callId: call.id });
    expect(sip.rejectCall).toHaveBeenCalledWith(call.id);

    // JsSIP ends a rejected INVITE as 'Rejected', originated locally.
    end({
      ...call,
      state: 'failed',
      endedAt: 5_000,
      endReason: 'rejected',
      endedLocally: true,
      endStatus: { code: 486, phrase: 'Busy Here' },
    });

    expect(callKeep.reportEnded).toHaveBeenCalledWith(call.id, 'local');
    expect(useHistoryStore.getState().entries).toEqual([
      expect.objectContaining({
        id: call.id,
        missed: false,
        endReason: 'rejected',
      }),
    ]);
    expect(useHistoryStore.getState().missedCount()).toBe(0);
    expect(useCallStore.getState().concluded).toBeUndefined();
  });

  it('keeps a call the far end hung up on screen, and reports a remote end', () => {
    const call = makeCall({ state: 'active', answeredAt: 2_000 });
    arrive(call);
    const ended = {
      ...call,
      state: 'ended' as const,
      endedAt: 9_000,
      endReason: 'remote-hangup' as const,
    };

    end(ended);

    expect(callKeep.reportEnded).toHaveBeenCalledWith(call.id, 'remote');
    expect(useCallStore.getState().concluded).toEqual(ended);
    expect(useHistoryStore.getState().entries).toEqual([
      expect.objectContaining({ id: call.id, missed: false, durationSec: 7 }),
    ]);
    expect(audio.stop).toHaveBeenCalledWith(false);
  });

  it('reports our own hang-up as a local end and does not hold the screen', () => {
    const call = makeCall({ state: 'active', answeredAt: 2_000 });
    arrive(call);

    end({
      ...call,
      state: 'ended',
      endedAt: 3_000,
      endReason: 'local-hangup',
      endedLocally: true,
    });

    expect(callKeep.reportEnded).toHaveBeenCalledWith(call.id, 'local');
    expect(useCallStore.getState().concluded).toBeUndefined();
  });

  it('reports a failed call as failed, plays the busy tone and keeps the outcome up', () => {
    const call = makeCall({ direction: 'outbound', state: 'ringing' });
    arrive(call);
    const failed = {
      ...call,
      state: 'failed' as const,
      endedAt: 3_000,
      endReason: 'busy' as const,
      endStatus: { code: 486, phrase: 'Busy Here' },
    };

    end(failed);

    expect(callKeep.reportEnded).toHaveBeenCalledWith(call.id, 'failed');
    expect(audio.stop).toHaveBeenCalledWith(true);
    expect(useCallStore.getState().concluded).toEqual(failed);
    expect(useHistoryStore.getState().entries).toHaveLength(1);
  });

  it('keeps the audio session for the call still up when a consultation leg ends', () => {
    const first = makeCall({ id: 'call-0', state: 'held', answeredAt: 1 });
    const second = makeCall({
      id: 'call-2',
      direction: 'outbound',
      state: 'active',
      answeredAt: 2,
    });
    arrive(first);
    arrive(second);

    end({
      ...second,
      state: 'ended',
      endedAt: 3,
      endReason: 'remote-hangup',
    });

    expect(audio.stop).not.toHaveBeenCalled();
    // The call still up takes precedence over the outcome.
    expect(useCallStore.getState().concluded).toBeUndefined();
    expect(useCallStore.getState().calls).toEqual([first]);
  });

  it('does not let the history write hold up the system UI or the audio', () => {
    (AsyncStorage.setItem as jest.Mock).mockReturnValueOnce(
      new Promise(() => {}),
    );
    const call = makeCall({ state: 'active', answeredAt: 1 });
    arrive(call);

    end({ ...call, state: 'ended', endedAt: 2, endReason: 'remote-hangup' });

    expect(callKeep.reportEnded).toHaveBeenCalled();
    expect(audio.stop).toHaveBeenCalled();
  });

  it('drops a pending iOS audio hand-over once the last call has gone', async () => {
    onPlatform('ios');
    const outbound = makeCall({
      direction: 'outbound',
      state: 'connecting',
      hasVideo: true,
    });
    sip.placeCall.mockResolvedValueOnce(outbound);
    await CallController.placeCall('1001', true);
    arrive(outbound);

    end({ ...outbound, state: 'failed', endedAt: 2, endReason: 'error' });
    callKeep.emit('audioSessionActivated');

    // No video call is waiting any more, so this is not a video session.
    expect(audio.start).toHaveBeenCalledWith(false);
  });

  it('reports an outbound call the user cancelled to the system as ended locally', () => {
    const call = makeCall({ direction: 'outbound', state: 'ringing' });
    arrive(call);

    // JsSIP ends a cancelled INVITE through its 'failed' event.
    end({
      ...call,
      state: 'failed',
      endedAt: 3_000,
      endReason: 'cancelled',
      endedLocally: true,
    });

    expect(callKeep.reportEnded).toHaveBeenCalledWith(call.id, 'local');
    expect(useCallStore.getState().concluded).toBeUndefined();
  });

  it('keeps ringing for a second inbound call when another call ends', () => {
    const first = makeCall({ id: 'call-0', state: 'active', answeredAt: 1 });
    const waiting = makeCall({ id: 'call-2' });
    arrive(first);
    arrive(waiting);

    end({ ...first, state: 'ended', endedAt: 2, endReason: 'remote-hangup' });

    expect(audio.stopRingtone).not.toHaveBeenCalled();
    expect(audio.stop).not.toHaveBeenCalled();
  });

  it('stops the ringtone once the last ringing call ends, even with another call up', () => {
    const first = makeCall({ id: 'call-0', state: 'active', answeredAt: 1 });
    const waiting = makeCall({ id: 'call-2' });
    arrive(first);
    arrive(waiting);

    end({ ...waiting, state: 'failed', endedAt: 2, endReason: 'cancelled' });

    expect(audio.stopRingtone).toHaveBeenCalled();
  });
});

describe('in-call controls', () => {
  beforeEach(() => {
    arrive(makeCall({ state: 'active', answeredAt: 1 }));
  });

  it('mutes in SIP, at the microphone and in the system UI', () => {
    CallController.setMuted('call-1', true);

    expect(sip.setMuted).toHaveBeenCalledWith('call-1', true);
    expect(audio.setMicrophoneMuted).toHaveBeenCalledWith(true);
    expect(callKeep.syncMuted).toHaveBeenCalledWith('call-1', true);
  });

  it('holds in SIP and in the system UI', () => {
    CallController.setHold('call-1', true);

    expect(sip.setHold).toHaveBeenCalledWith('call-1', true);
    expect(callKeep.syncHold).toHaveBeenCalledWith('call-1', true);
  });

  it('follows mute, hold and keypad actions from the system call screen', () => {
    callKeep.emit('mute', { callId: 'call-1', muted: true });
    callKeep.emit('hold', { callId: 'call-1', held: true });
    callKeep.emit('dtmf', { callId: 'call-1', digits: '9' });

    expect(sip.setMuted).toHaveBeenCalledWith('call-1', true);
    expect(audio.setMicrophoneMuted).toHaveBeenCalledWith(true);
    expect(sip.setHold).toHaveBeenCalledWith('call-1', true);
    expect(sip.sendDtmf).toHaveBeenCalledWith('call-1', '9');
  });

  it('routes to the loudspeaker and shows it on the call', () => {
    CallController.setSpeaker('call-1', true);

    expect(audio.setSpeaker).toHaveBeenCalledWith(true);
    expect(useCallStore.getState().calls[0].speakerOn).toBe(true);
  });

  it('still routes the audio for a call the client no longer knows', () => {
    CallController.setSpeaker('gone', true);
    expect(audio.setSpeaker).toHaveBeenCalledWith(true);
  });

  it('passes camera controls to the SIP client', () => {
    CallController.setVideoEnabled('call-1', false);
    CallController.switchCamera('call-1');

    expect(sip.setVideoEnabled).toHaveBeenCalledWith('call-1', false);
    expect(sip.switchCamera).toHaveBeenCalledWith('call-1');
  });

  it('upgrades to video only with the camera granted', async () => {
    permissions.requestForCall.mockResolvedValueOnce(false);
    await expect(CallController.upgradeToVideo('call-1')).rejects.toThrow(
      /camera/i,
    );
    expect(sip.upgradeToVideo).not.toHaveBeenCalled();

    await CallController.upgradeToVideo('call-1');
    expect(permissions.requestForCall).toHaveBeenLastCalledWith(true);
    expect(sip.upgradeToVideo).toHaveBeenCalledWith('call-1');
    expect(audio.start).toHaveBeenCalledWith(true);
  });

  it('sends keypad digits, shows them, and plays the key tone when enabled', () => {
    CallController.sendDtmf('call-1', '5');

    expect(dtmfTone.play).toHaveBeenCalledWith('5', true);
    expect(sip.sendDtmf).toHaveBeenCalledWith('call-1', '5');
    expect(useCallStore.getState().dtmfBuffer).toBe('5');
  });

  it('sends keypad digits silently with key tones off', () => {
    useSettingsStore.setState({ dialpadTones: false });

    CallController.sendDtmf('call-1', '#');

    expect(dtmfTone.play).not.toHaveBeenCalled();
    expect(sip.sendDtmf).toHaveBeenCalledWith('call-1', '#');
  });

  it('passes blind and attended transfers to the SIP client', () => {
    CallController.blindTransfer('call-1', '1002');
    CallController.attendedTransfer('call-1', 'call-2');

    expect(sip.blindTransfer).toHaveBeenCalledWith('call-1', '1002');
    expect(sip.attendedTransfer).toHaveBeenCalledWith('call-1', 'call-2');
  });

  it('keeps remote media streams with the call they belong to', () => {
    const remote = { id: 'stream-1' };
    sip.emit('call:streams', { callId: 'call-1', remote });

    expect(useCallStore.getState().remoteStreams['call-1']).toBe(remote);
  });

  it('logs a digit the far end sent', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    sip.emit('dtmf:received', { callId: 'call-1', tone: '7' });
    expect(log).toHaveBeenCalled();
  });

  it('leaves in-call audio when the system takes the audio session back', () => {
    callKeep.emit('audioSessionDeactivated');
    expect(audio.stop).toHaveBeenCalled();
  });
});
