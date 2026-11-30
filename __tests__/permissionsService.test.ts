//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the permission rules a call depends on: the microphone alone decides
// whether a call may go ahead, camera and Bluetooth degrade gracefully, a
// blocked permission is not asked for again, and the telecom permission asked
// for on Android is the one that exists on that API level.

import { Platform } from 'react-native';
import {
  PERMISSIONS,
  RESULTS,
  check,
  request,
  requestNotifications,
} from 'react-native-permissions';

import { PermissionsService } from '../src/services/PermissionsService';

jest.mock('react-native-permissions', () => ({
  PERMISSIONS: {
    IOS: {
      MICROPHONE: 'ios.mic',
      CAMERA: 'ios.camera',
      CONTACTS: 'ios.contacts',
    },
    ANDROID: {
      RECORD_AUDIO: 'android.mic',
      CAMERA: 'android.camera',
      BLUETOOTH_CONNECT: 'android.bt',
      READ_PHONE_NUMBERS: 'android.phone_numbers',
      READ_PHONE_STATE: 'android.phone_state',
      READ_CONTACTS: 'android.contacts',
    },
  },
  RESULTS: {
    UNAVAILABLE: 'unavailable',
    BLOCKED: 'blocked',
    DENIED: 'denied',
    GRANTED: 'granted',
    LIMITED: 'limited',
  },
  check: jest.fn(),
  request: jest.fn(),
  requestNotifications: jest.fn(),
}));

const mockCheck = check as jest.Mock;
const mockRequest = request as jest.Mock;
const mockRequestNotifications = requestNotifications as jest.Mock;

type Status = (typeof RESULTS)[keyof typeof RESULTS];

/** Each permission's current status, and what asking for it would yield. */
function grantTable(
  current: Record<string, Status>,
  onRequest: Record<string, Status> = {},
): void {
  mockCheck.mockImplementation(async (permission: string) =>
    permission in current ? current[permission] : RESULTS.DENIED,
  );
  mockRequest.mockImplementation(async (permission: string) =>
    permission in onRequest ? onRequest[permission] : RESULTS.DENIED,
  );
}

function onPlatform(os: 'ios' | 'android', version: number = 34): void {
  jest.replaceProperty(Platform, 'OS', os);
  jest.spyOn(Platform, 'Version', 'get').mockReturnValue(version);
}

const asked = (): string[] => mockRequest.mock.calls.map(call => call[0]);
const checked = (): string[] => mockCheck.mock.calls.map(call => call[0]);

describe('PermissionsService.requestForCall', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('allows a call when the microphone is already granted, without asking', async () => {
    onPlatform('ios');
    grantTable({ [PERMISSIONS.IOS.MICROPHONE]: RESULTS.GRANTED });

    await expect(PermissionsService.requestForCall(false)).resolves.toBe(true);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('asks for the microphone when it has not been decided, and follows the answer', async () => {
    onPlatform('ios');
    grantTable({}, { [PERMISSIONS.IOS.MICROPHONE]: RESULTS.GRANTED });
    await expect(PermissionsService.requestForCall(false)).resolves.toBe(true);
    expect(asked()).toEqual([PERMISSIONS.IOS.MICROPHONE]);

    jest.clearAllMocks();
    grantTable({}, { [PERMISSIONS.IOS.MICROPHONE]: RESULTS.DENIED });
    await expect(PermissionsService.requestForCall(false)).resolves.toBe(false);
  });

  it('treats limited access as granted', async () => {
    onPlatform('ios');
    grantTable({ [PERMISSIONS.IOS.MICROPHONE]: RESULTS.LIMITED });
    await expect(PermissionsService.requestForCall(false)).resolves.toBe(true);

    grantTable({}, { [PERMISSIONS.IOS.MICROPHONE]: RESULTS.LIMITED });
    await expect(PermissionsService.requestForCall(false)).resolves.toBe(true);
  });

  it('refuses the call when the microphone is blocked, and does not ask again', async () => {
    onPlatform('ios');
    grantTable({ [PERMISSIONS.IOS.MICROPHONE]: RESULTS.BLOCKED });

    await expect(PermissionsService.requestForCall(false)).resolves.toBe(false);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('refuses the call when there is no microphone to grant', async () => {
    onPlatform('ios');
    grantTable({ [PERMISSIONS.IOS.MICROPHONE]: RESULTS.UNAVAILABLE });

    await expect(PermissionsService.requestForCall(false)).resolves.toBe(false);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('asks for the camera on a video call but still allows it with the camera denied', async () => {
    onPlatform('ios');
    grantTable(
      {
        [PERMISSIONS.IOS.MICROPHONE]: RESULTS.GRANTED,
        [PERMISSIONS.IOS.CAMERA]: RESULTS.BLOCKED,
      },
      {},
    );

    await expect(PermissionsService.requestForCall(true)).resolves.toBe(true);
    expect(checked()).toEqual(
      expect.arrayContaining([
        PERMISSIONS.IOS.MICROPHONE,
        PERMISSIONS.IOS.CAMERA,
      ]),
    );
  });

  it('refuses a video call without the microphone even with the camera granted', async () => {
    onPlatform('ios');
    grantTable({
      [PERMISSIONS.IOS.MICROPHONE]: RESULTS.BLOCKED,
      [PERMISSIONS.IOS.CAMERA]: RESULTS.GRANTED,
    });

    await expect(PermissionsService.requestForCall(true)).resolves.toBe(false);
  });

  it('does not touch the camera for an audio call', async () => {
    onPlatform('android', 34);
    grantTable({ [PERMISSIONS.ANDROID.RECORD_AUDIO]: RESULTS.GRANTED });

    await PermissionsService.requestForCall(false);
    expect(checked()).not.toContain(PERMISSIONS.ANDROID.CAMERA);
    expect(checked()).not.toContain(PERMISSIONS.IOS.CAMERA);
  });

  it('asks for the microphone, camera and Bluetooth on Android 12 and later', async () => {
    onPlatform('android', 31);
    grantTable({}, { [PERMISSIONS.ANDROID.RECORD_AUDIO]: RESULTS.GRANTED });

    await expect(PermissionsService.requestForCall(true)).resolves.toBe(true);
    expect(asked()).toEqual(
      expect.arrayContaining([
        PERMISSIONS.ANDROID.RECORD_AUDIO,
        PERMISSIONS.ANDROID.CAMERA,
        PERMISSIONS.ANDROID.BLUETOOTH_CONNECT,
      ]),
    );
  });

  it('does not ask for the Bluetooth runtime permission before Android 12', async () => {
    onPlatform('android', 30);
    grantTable({ [PERMISSIONS.ANDROID.RECORD_AUDIO]: RESULTS.GRANTED });

    await expect(PermissionsService.requestForCall(false)).resolves.toBe(true);
    expect(checked()).not.toContain(PERMISSIONS.ANDROID.BLUETOOTH_CONNECT);
  });

  it('allows a call with Bluetooth denied, which only costs the headset route', async () => {
    onPlatform('android', 34);
    grantTable({
      [PERMISSIONS.ANDROID.RECORD_AUDIO]: RESULTS.GRANTED,
      [PERMISSIONS.ANDROID.BLUETOOTH_CONNECT]: RESULTS.BLOCKED,
    });

    await expect(PermissionsService.requestForCall(false)).resolves.toBe(true);
  });
});

describe('PermissionsService.requestForTelecom', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('needs nothing on iOS', async () => {
    onPlatform('ios');
    await expect(PermissionsService.requestForTelecom()).resolves.toBe(true);
    expect(mockCheck).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('asks for READ_PHONE_NUMBERS on API 30 and later, never READ_PHONE_STATE', async () => {
    onPlatform('android', 30);
    grantTable(
      {},
      { [PERMISSIONS.ANDROID.READ_PHONE_NUMBERS]: RESULTS.GRANTED },
    );

    await expect(PermissionsService.requestForTelecom()).resolves.toBe(true);
    expect(asked()).toEqual([PERMISSIONS.ANDROID.READ_PHONE_NUMBERS]);
    expect(checked()).not.toContain(PERMISSIONS.ANDROID.READ_PHONE_STATE);
  });

  it('asks for READ_PHONE_STATE before API 30', async () => {
    onPlatform('android', 29);
    grantTable({}, { [PERMISSIONS.ANDROID.READ_PHONE_STATE]: RESULTS.GRANTED });

    await expect(PermissionsService.requestForTelecom()).resolves.toBe(true);
    expect(asked()).toEqual([PERMISSIONS.ANDROID.READ_PHONE_STATE]);
  });

  it('resolves false when the user declines, so the caller can run without the system UI', async () => {
    onPlatform('android', 34);
    grantTable(
      {},
      { [PERMISSIONS.ANDROID.READ_PHONE_NUMBERS]: RESULTS.DENIED },
    );

    await expect(PermissionsService.requestForTelecom()).resolves.toBe(false);
  });
});

describe('PermissionsService.requestNotifications', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('asks for alerts and sound', async () => {
    mockRequestNotifications.mockResolvedValueOnce({
      status: RESULTS.GRANTED,
      settings: {},
    });
    await expect(PermissionsService.requestNotifications()).resolves.toBe(true);
    expect(mockRequestNotifications).toHaveBeenCalledWith(
      expect.arrayContaining(['alert', 'sound']),
    );
  });

  it('counts limited notifications as granted and anything else as not', async () => {
    mockRequestNotifications.mockResolvedValueOnce({
      status: RESULTS.LIMITED,
      settings: {},
    });
    await expect(PermissionsService.requestNotifications()).resolves.toBe(true);

    mockRequestNotifications.mockResolvedValueOnce({
      status: RESULTS.BLOCKED,
      settings: {},
    });
    await expect(PermissionsService.requestNotifications()).resolves.toBe(
      false,
    );
  });
});

describe('PermissionsService.requestContacts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('asks for the platform contacts permission', async () => {
    onPlatform('ios');
    grantTable({}, { [PERMISSIONS.IOS.CONTACTS]: RESULTS.GRANTED });
    await expect(PermissionsService.requestContacts()).resolves.toBe(true);
    expect(asked()).toEqual([PERMISSIONS.IOS.CONTACTS]);

    jest.clearAllMocks();
    onPlatform('android', 34);
    grantTable({}, { [PERMISSIONS.ANDROID.READ_CONTACTS]: RESULTS.DENIED });
    await expect(PermissionsService.requestContacts()).resolves.toBe(false);
    expect(asked()).toEqual([PERMISSIONS.ANDROID.READ_CONTACTS]);
  });
});
