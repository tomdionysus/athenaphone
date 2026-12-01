//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the audio session follows the call: an audio call goes to the
// earpiece with the proximity sensor on, a video call to the loudspeaker with
// the screen kept on, the session is entered once and left once, leaving it
// restores the earpiece, and the route picker offers what the platform can
// actually route to.

import { Platform } from 'react-native';
import InCallManager from 'react-native-incall-manager';

import { AudioService } from '../src/services/AudioService';
import { defaultSettings, useSettingsStore } from '../src/store/settingsStore';

const icm = InCallManager as unknown as Record<string, jest.Mock>;

describe('AudioService', () => {
  beforeEach(() => {
    // Leave whatever session the previous test entered, then forget the calls.
    AudioService.stop();
    jest.clearAllMocks();
    useSettingsStore.setState({ ...defaultSettings });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('entering a call', () => {
    it('puts an audio call on the earpiece with the proximity sensor on', () => {
      AudioService.start(false);

      expect(icm.start).toHaveBeenCalledWith(
        expect.objectContaining({ media: 'audio' }),
      );
      expect(icm.startProximitySensor).toHaveBeenCalled();
      expect(icm.stopProximitySensor).not.toHaveBeenCalled();
      expect(icm.setKeepScreenOn).toHaveBeenLastCalledWith(false);
      expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(false);
      expect(AudioService.currentRoute).toBe('earpiece');
    });

    it('puts a video call on the loudspeaker, keeps the screen on and never blanks it', () => {
      AudioService.start(true);

      expect(icm.start).toHaveBeenCalledWith(
        expect.objectContaining({ media: 'video' }),
      );
      expect(icm.setKeepScreenOn).toHaveBeenLastCalledWith(true);
      expect(icm.startProximitySensor).not.toHaveBeenCalled();
      expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(true);
      expect(AudioService.currentRoute).toBe('speaker');
    });

    it('enters the in-call session only once for a second leg', () => {
      AudioService.start(false);
      AudioService.start(false);

      expect(icm.start).toHaveBeenCalledTimes(1);
      expect(AudioService.currentRoute).toBe('earpiece');
    });

    it('moves a call upgraded to video from the earpiece to the loudspeaker', () => {
      AudioService.start(false);
      AudioService.start(true);

      expect(icm.start).toHaveBeenCalledTimes(1);
      expect(icm.setKeepScreenOn).toHaveBeenLastCalledWith(true);
      expect(AudioService.currentRoute).toBe('speaker');
    });

    it('leaves a route the user chose alone when the call is upgraded to video', () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      AudioService.start(false);
      AudioService.selectRoute('bluetooth');
      icm.setForceSpeakerphoneOn.mockClear();

      AudioService.start(true);

      expect(icm.setForceSpeakerphoneOn).not.toHaveBeenCalled();
      expect(AudioService.currentRoute).toBe('bluetooth');
    });

    it('stops the proximity sensor when a running audio call is upgraded to video', () => {
      AudioService.start(false);
      expect(icm.startProximitySensor).toHaveBeenCalledTimes(1);

      AudioService.start(true);

      expect(icm.stopProximitySensor).toHaveBeenCalledTimes(1);
      expect(
        icm.stopProximitySensor.mock.invocationCallOrder[0],
      ).toBeGreaterThan(icm.startProximitySensor.mock.invocationCallOrder[0]);
    });

    it('starts a video call on the earpiece when the "loudspeaker on video" setting is off', () => {
      useSettingsStore.setState({ autoSpeakerOnVideo: false });

      AudioService.start(true);

      expect(icm.setKeepScreenOn).toHaveBeenLastCalledWith(true);
      expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(false);
      expect(AudioService.currentRoute).toBe('earpiece');
    });

    it('keeps the earpiece for an upgrade to video when the setting is off', () => {
      useSettingsStore.setState({ autoSpeakerOnVideo: false });
      AudioService.start(false);
      icm.setForceSpeakerphoneOn.mockClear();

      AudioService.start(true);

      expect(icm.setForceSpeakerphoneOn).not.toHaveBeenCalled();
      expect(AudioService.currentRoute).toBe('earpiece');
    });
  });

  describe('leaving a call', () => {
    it('restores normal routing and releases the screen and the sensor', () => {
      AudioService.start(true);
      jest.clearAllMocks();

      AudioService.stop();

      expect(icm.stop).toHaveBeenCalledTimes(1);
      expect(icm.stop).toHaveBeenCalledWith(undefined);
      expect(icm.stopRingtone).toHaveBeenCalled();
      expect(icm.stopRingback).toHaveBeenCalled();
      expect(icm.stopProximitySensor).toHaveBeenCalled();
      expect(icm.setKeepScreenOn).toHaveBeenLastCalledWith(false);
      expect(AudioService.currentRoute).toBe('earpiece');
    });

    it('plays the busy tone on the way out when asked', () => {
      AudioService.start(false);
      AudioService.stop(true);

      expect(icm.stop).toHaveBeenCalledWith(
        expect.objectContaining({ busytone: expect.any(String) }),
      );
    });

    it('leaves the session only once', () => {
      AudioService.start(false);
      AudioService.stop();
      AudioService.stop();

      expect(icm.stop).toHaveBeenCalledTimes(1);
    });

    it('does not stop an in-call session that was never started', () => {
      AudioService.stop();
      expect(icm.stop).not.toHaveBeenCalled();
    });

    it('enters a fresh session for the next call', () => {
      AudioService.start(true);
      AudioService.stop();
      AudioService.start(false);

      expect(icm.start).toHaveBeenCalledTimes(2);
      expect(AudioService.currentRoute).toBe('earpiece');
    });

    it('silences a ringback or ringtone still playing when it is stopped before the in-call session started', () => {
      // iOS, before CallKit has activated the audio session.
      AudioService.startRingback();
      AudioService.startRingtone();

      AudioService.stop();

      expect(icm.stopRingback).toHaveBeenCalledTimes(1);
      expect(icm.stopRingtone).toHaveBeenCalledTimes(1);
      expect(icm.stop).not.toHaveBeenCalled();
    });
  });

  describe('tones', () => {
    it('plays and stops the ringtone', () => {
      AudioService.startRingtone();
      expect(icm.startRingtone).toHaveBeenCalledTimes(1);

      AudioService.stopRingtone();
      expect(icm.stopRingtone).toHaveBeenCalledTimes(1);
    });

    it('plays and stops the ringback', () => {
      AudioService.startRingback();
      expect(icm.startRingback).toHaveBeenCalledTimes(1);

      AudioService.stopRingback();
      expect(icm.stopRingback).toHaveBeenCalledTimes(1);
    });

    it('vibrates with the ringtone by default', () => {
      AudioService.startRingtone();
      expect(Array.isArray(icm.startRingtone.mock.calls[0][1])).toBe(true);
    });

    it('rings without vibrating when the "vibrate on ring" setting is off', () => {
      useSettingsStore.setState({ vibrateOnRing: false });

      AudioService.startRingtone();

      expect(icm.startRingtone).toHaveBeenCalledTimes(1);
      // InCallManager vibrates only when it is given a pattern array.
      expect(Array.isArray(icm.startRingtone.mock.calls[0][1])).toBe(false);
    });
  });

  describe('speaker and microphone', () => {
    it('forces the loudspeaker on and off and reports the route', () => {
      AudioService.setSpeaker(true);
      expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(true);
      expect(AudioService.currentRoute).toBe('speaker');

      AudioService.setSpeaker(false);
      expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(false);
      expect(AudioService.currentRoute).toBe('earpiece');
    });

    it('mutes and unmutes the microphone', () => {
      AudioService.setMicrophoneMuted(true);
      expect(icm.setMicrophoneMute).toHaveBeenLastCalledWith(true);

      AudioService.setMicrophoneMuted(false);
      expect(icm.setMicrophoneMute).toHaveBeenLastCalledWith(false);
    });
  });

  describe('route picker', () => {
    it('always offers the earpiece and the loudspeaker', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      await expect(AudioService.listRoutes()).resolves.toEqual([
        'earpiece',
        'speaker',
      ]);
    });

    it('offers the wired headset when one is plugged in', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      icm.getIsWiredHeadsetPluggedIn.mockResolvedValueOnce({
        isWiredHeadsetPluggedIn: true,
      });
      await expect(AudioService.listRoutes()).resolves.toContain('headset');
    });

    it('still lists routes when the headset query fails', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      icm.getIsWiredHeadsetPluggedIn.mockRejectedValueOnce(new Error('no'));
      await expect(AudioService.listRoutes()).resolves.toEqual([
        'earpiece',
        'speaker',
      ]);
    });

    it('offers Bluetooth on Android, where it cannot be enumerated', async () => {
      jest.replaceProperty(Platform, 'OS', 'android');
      await expect(AudioService.listRoutes()).resolves.toContain('bluetooth');
    });

    it('leaves Bluetooth to the CallKit picker on iOS', async () => {
      jest.replaceProperty(Platform, 'OS', 'ios');
      await expect(AudioService.listRoutes()).resolves.not.toContain(
        'bluetooth',
      );
    });

    it('routes to the loudspeaker by forcing it on', () => {
      AudioService.selectRoute('speaker');
      expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(true);
      expect(icm.chooseAudioRoute).not.toHaveBeenCalled();
      expect(AudioService.currentRoute).toBe('speaker');
    });

    it.each([
      ['bluetooth', 'BLUETOOTH'],
      ['headset', 'WIRED_HEADSET'],
      ['earpiece', 'EARPIECE'],
    ] as const)(
      'routes to %s with the loudspeaker released',
      (route, native) => {
        AudioService.selectRoute('speaker');
        AudioService.selectRoute(route);

        expect(icm.setForceSpeakerphoneOn).toHaveBeenLastCalledWith(false);
        expect(icm.chooseAudioRoute).toHaveBeenLastCalledWith(native);
        expect(AudioService.currentRoute).toBe(route);
      },
    );
  });
});
