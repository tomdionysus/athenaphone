//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the bridge to CallKit and Android telecom: what the app reports
// reaches the system only once CallKeep is set up (so no call is reported
// whose end cannot also be reported), each end is reported with the reason
// the OS should log, the system's own actions come back as typed events, and
// telecom's echo of our own outbound call is dropped while a call dialled
// from outside the app is placed.

import { Platform } from 'react-native';
import RNCallKeep, { CONSTANTS } from 'react-native-callkeep';

import { CallKeepService } from '../src/services/CallKeepService';
import type { Call } from '../src/types';

const ck = RNCallKeep as unknown as Record<string, jest.Mock>;

/** The handler the service registered for a native CallKeep event. */
function nativeHandler(event: string): (payload?: object) => void {
  const calls = ck.addEventListener.mock.calls.filter(
    ([name]) => name === event,
  );
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][1];
}

function makeCall(overrides: Partial<Call> = {}): Call {
  return {
    id: 'call-1',
    accountId: 'acct-1',
    direction: 'inbound',
    state: 'ringing',
    remoteUri: 'sip:1001@sip.example.com',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: 0,
    ...overrides,
  };
}

function onPlatform(os: 'ios' | 'android'): void {
  jest.replaceProperty(Platform, 'OS', os);
}

async function ready(os: 'ios' | 'android' = 'android'): Promise<void> {
  onPlatform(os);
  await expect(CallKeepService.setup()).resolves.toBe(true);
  // Only what the test itself causes from here on.
  for (const mock of Object.values(ck)) {
    if (mock !== ck.addEventListener) {
      mock.mockClear();
    }
  }
}

describe('CallKeepService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    CallKeepService.teardown();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  describe('setup', () => {
    it('registers a self-managed phone account on Android and makes it available', async () => {
      onPlatform('android');
      await expect(CallKeepService.setup()).resolves.toBe(true);

      expect(ck.setup).toHaveBeenCalledWith(
        expect.objectContaining({
          android: expect.objectContaining({ selfManaged: true }),
        }),
      );
      expect(ck.setAvailable).toHaveBeenCalledWith(true);
      expect(ck.registerAndroidEvents).toHaveBeenCalled();
      expect(CallKeepService.isReady).toBe(true);
    });

    it('does not register Android events on iOS', async () => {
      onPlatform('ios');
      await expect(CallKeepService.setup()).resolves.toBe(true);

      expect(ck.setAvailable).not.toHaveBeenCalled();
      expect(ck.registerAndroidEvents).not.toHaveBeenCalled();
      expect(CallKeepService.isReady).toBe(true);
    });

    it('clears any call CallKeep still holds from before', async () => {
      onPlatform('android');
      await CallKeepService.setup();
      expect(ck.endAllCalls).toHaveBeenCalled();
    });

    it('sets up only once', async () => {
      onPlatform('android');
      await CallKeepService.setup();
      await expect(CallKeepService.setup()).resolves.toBe(true);
      expect(ck.setup).toHaveBeenCalledTimes(1);
    });

    it('falls back to the in-app UI when the system refuses', async () => {
      onPlatform('android');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      ck.setup.mockRejectedValueOnce(new Error('no telecom'));

      await expect(CallKeepService.setup()).resolves.toBe(false);
      expect(CallKeepService.isReady).toBe(false);
      expect(warn).toHaveBeenCalled();
    });

    it('withdraws the phone account and drops listeners on teardown', async () => {
      await ready('android');
      const answer = jest.fn();
      CallKeepService.on('answer', answer);

      CallKeepService.teardown();

      expect(ck.setAvailable).toHaveBeenCalledWith(false);
      expect(ck.unregisterAndroidEvents).toHaveBeenCalled();
      expect(CallKeepService.isReady).toBe(false);
      nativeHandler('answerCall')({ callUUID: 'call-1' });
      expect(answer).not.toHaveBeenCalled();
    });

    it('has no Android events to withdraw on iOS', () => {
      onPlatform('ios');
      CallKeepService.teardown();
      expect(ck.unregisterAndroidEvents).not.toHaveBeenCalled();
    });
  });

  describe('before setup', () => {
    it('reports nothing to the system, so no call can be left there unended', () => {
      onPlatform('ios');
      const call = makeCall();

      CallKeepService.reportIncoming(call);
      CallKeepService.reportOutgoing({ ...call, direction: 'outbound' });
      CallKeepService.reportRinging(call.id);
      CallKeepService.reportConnected(call.id, 'outbound');
      CallKeepService.reportEnded(call.id, 'local');
      CallKeepService.reportEnded(call.id, 'remote');
      CallKeepService.endAll();
      CallKeepService.syncMuted(call.id, true);
      CallKeepService.syncHold(call.id, true);
      CallKeepService.updateDisplay(call);

      for (const mock of Object.values(ck)) {
        expect(mock).not.toHaveBeenCalled();
      }
    });
  });

  describe('reporting', () => {
    it('shows an incoming call with the display name, or the number without one', async () => {
      await ready();

      CallKeepService.reportIncoming(
        makeCall({ remoteDisplayName: 'Reception', hasVideo: true }),
      );
      expect(ck.displayIncomingCall).toHaveBeenLastCalledWith(
        'call-1',
        '1001',
        'Reception',
        'number',
        true,
      );

      CallKeepService.reportIncoming(makeCall({ id: 'call-2' }));
      expect(ck.displayIncomingCall).toHaveBeenLastCalledWith(
        'call-2',
        '1001',
        '1001',
        'number',
        false,
      );
    });

    it('reports an outgoing call under its own id and the dialled number', async () => {
      await ready();
      CallKeepService.reportOutgoing(
        makeCall({ direction: 'outbound', state: 'connecting' }),
      );
      expect(ck.startCall).toHaveBeenCalledWith(
        'call-1',
        '1001',
        '1001',
        'number',
        false,
      );
    });

    it('reports an outgoing call as connecting on 180 Ringing, on iOS only', async () => {
      await ready('ios');
      CallKeepService.reportRinging('call-1');
      expect(ck.reportConnectingOutgoingCallWithUUID).toHaveBeenCalledWith(
        'call-1',
      );

      onPlatform('android');
      ck.reportConnectingOutgoingCallWithUUID.mockClear();
      CallKeepService.reportRinging('call-1');
      expect(ck.reportConnectingOutgoingCallWithUUID).not.toHaveBeenCalled();
    });

    it('starts the system call timer when media flows', async () => {
      await ready('ios');
      CallKeepService.reportConnected('call-1', 'outbound');
      expect(ck.reportConnectedOutgoingCallWithUUID).toHaveBeenCalledWith(
        'call-1',
      );
      expect(ck.setCurrentCallActive).toHaveBeenCalledWith('call-1');
    });

    it('marks an inbound call, or any call on Android, active without the outgoing report', async () => {
      await ready('ios');
      CallKeepService.reportConnected('call-1', 'inbound');
      expect(ck.reportConnectedOutgoingCallWithUUID).not.toHaveBeenCalled();
      expect(ck.setCurrentCallActive).toHaveBeenCalledWith('call-1');

      onPlatform('android');
      CallKeepService.reportConnected('call-2', 'outbound');
      expect(ck.reportConnectedOutgoingCallWithUUID).not.toHaveBeenCalled();
      expect(ck.setCurrentCallActive).toHaveBeenCalledWith('call-2');
    });

    it('ends a call we hung up as a local end', async () => {
      await ready();
      CallKeepService.reportEnded('call-1', 'local');
      expect(ck.endCall).toHaveBeenCalledWith('call-1');
      expect(ck.reportEndCallWithUUID).not.toHaveBeenCalled();
    });

    it.each([
      ['remote', CONSTANTS.END_CALL_REASONS.REMOTE_ENDED],
      ['missed', CONSTANTS.END_CALL_REASONS.MISSED],
      ['failed', CONSTANTS.END_CALL_REASONS.FAILED],
    ] as const)(
      'reports a %s end with the matching reason for the OS log',
      async (reason, code) => {
        await ready();
        CallKeepService.reportEnded('call-1', reason);
        expect(ck.reportEndCallWithUUID).toHaveBeenCalledWith('call-1', code);
        expect(ck.endCall).not.toHaveBeenCalled();
      },
    );

    it('ends every call it holds on request', async () => {
      await ready();
      CallKeepService.endAll();
      expect(ck.endAllCalls).toHaveBeenCalledTimes(1);
    });

    it('mirrors mute into CallKit on iOS, where the system UI shows it', async () => {
      await ready('ios');
      CallKeepService.syncMuted('call-1', true);
      expect(ck.setMutedCall).toHaveBeenCalledWith('call-1', true);

      onPlatform('android');
      ck.setMutedCall.mockClear();
      CallKeepService.syncMuted('call-1', false);
      expect(ck.setMutedCall).not.toHaveBeenCalled();
    });

    it('mirrors hold into the system UI', async () => {
      await ready();
      CallKeepService.syncHold('call-1', true);
      expect(ck.setOnHold).toHaveBeenCalledWith('call-1', true);
    });

    it('replaces the placeholder caller once the real one is known', async () => {
      await ready();
      CallKeepService.updateDisplay(
        makeCall({ remoteDisplayName: 'Front desk' }),
      );
      expect(ck.updateDisplay).toHaveBeenLastCalledWith(
        'call-1',
        'Front desk',
        '1001',
      );

      CallKeepService.updateDisplay(makeCall());
      expect(ck.updateDisplay).toHaveBeenLastCalledWith(
        'call-1',
        '1001',
        '1001',
      );
    });
  });

  describe('system actions', () => {
    it.each([
      ['answerCall', { callUUID: 'call-1' }, 'answer', { callId: 'call-1' }],
      ['endCall', { callUUID: 'call-1' }, 'end', { callId: 'call-1' }],
      [
        'didPerformSetMutedCallAction',
        { callUUID: 'call-1', muted: true },
        'mute',
        { callId: 'call-1', muted: true },
      ],
      [
        'didToggleHoldCallAction',
        { callUUID: 'call-1', hold: true },
        'hold',
        { callId: 'call-1', held: true },
      ],
      [
        'didPerformDTMFAction',
        { callUUID: 'call-1', digits: '5' },
        'dtmf',
        { callId: 'call-1', digits: '5' },
      ],
      ['didActivateAudioSession', {}, 'audioSessionActivated', undefined],
      ['didDeactivateAudioSession', {}, 'audioSessionDeactivated', undefined],
    ] as const)(
      'passes the system %s action on to the app',
      async (nativeEvent, payload, event, expected) => {
        await ready('ios');
        const listener = jest.fn();
        CallKeepService.on(event, listener);

        nativeHandler(nativeEvent)(payload);

        expect(listener).toHaveBeenCalledWith(expected);
      },
    );

    it('places a call dialled from outside the app', async () => {
      await ready();
      const startCall = jest.fn();
      CallKeepService.on('startCall', startCall);

      nativeHandler('didReceiveStartCallAction')({
        handle: '1002',
        callUUID: 'external-1',
      });

      expect(startCall).toHaveBeenCalledWith({
        handle: '1002',
        callId: 'external-1',
        video: false,
      });
    });

    it('ignores a start action with nothing to dial', async () => {
      await ready();
      const startCall = jest.fn();
      CallKeepService.on('startCall', startCall);

      nativeHandler('didReceiveStartCallAction')({ callUUID: 'external-1' });

      expect(startCall).not.toHaveBeenCalled();
    });

    it('drops telecom echoing our own outbound call back, by id or by number', async () => {
      jest.useFakeTimers();
      await ready();
      const startCall = jest.fn();
      CallKeepService.on('startCall', startCall);

      CallKeepService.reportOutgoing(
        makeCall({ direction: 'outbound', state: 'connecting' }),
      );
      const echo = nativeHandler('didReceiveStartCallAction');
      echo({ handle: '1001', callUUID: 'call-1' });
      echo({ handle: '1001', callUUID: 'telecom-own-id' });
      echo({ handle: 'something-else', callUUID: 'call-1' });
      echo({ handle: '1001' });

      expect(startCall).not.toHaveBeenCalled();
    });

    it('places the same number again when it is dialled from outside after the echo window', async () => {
      jest.useFakeTimers();
      await ready();
      const startCall = jest.fn();
      CallKeepService.on('startCall', startCall);

      CallKeepService.reportOutgoing(
        makeCall({ direction: 'outbound', state: 'connecting' }),
      );
      jest.advanceTimersByTime(5001);
      nativeHandler('didReceiveStartCallAction')({
        handle: '1001',
        callUUID: 'external-2',
      });

      expect(startCall).toHaveBeenCalledWith({
        handle: '1001',
        callId: 'external-2',
        video: false,
      });
    });

    it('forgets an old outbound call when the next one is placed', async () => {
      jest.useFakeTimers();
      await ready();
      const startCall = jest.fn();
      CallKeepService.on('startCall', startCall);

      CallKeepService.reportOutgoing(
        makeCall({ direction: 'outbound', remoteUri: '1001' }),
      );
      jest.advanceTimersByTime(6000);
      CallKeepService.reportOutgoing(
        makeCall({ id: 'call-2', direction: 'outbound', remoteUri: '1002' }),
      );
      const echo = nativeHandler('didReceiveStartCallAction');

      echo({ handle: '1002', callUUID: 'call-2' });
      expect(startCall).not.toHaveBeenCalled();

      echo({ handle: '1001', callUUID: 'external-3' });
      expect(startCall).toHaveBeenCalledTimes(1);
    });
  });
});
