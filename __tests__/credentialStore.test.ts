//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves SIP passwords go to the keychain and only there: one entry per
// account, readable only while the device is unlocked and never migrated to
// another device, never written to AsyncStorage, and a missing entry reads
// as "no password" rather than an empty string.

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Keychain from 'react-native-keychain';

import { CredentialStore } from '../src/services/CredentialStore';

const setGenericPassword = Keychain.setGenericPassword as jest.Mock;
const getGenericPassword = Keychain.getGenericPassword as jest.Mock;
const resetGenericPassword = Keychain.resetGenericPassword as jest.Mock;

describe('CredentialStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('saves the password in the keychain under a service for that account', async () => {
    await CredentialStore.save('acct-1', '1001', 's3cret');

    expect(setGenericPassword).toHaveBeenCalledTimes(1);
    const [username, password, options] = setGenericPassword.mock.calls[0];
    expect(username).toBe('1001');
    expect(password).toBe('s3cret');
    expect(options.service).toContain('acct-1');
    expect(options.accessible).toBe(
      Keychain.ACCESSIBLE.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    );
  });

  it('never writes the password to AsyncStorage', async () => {
    await CredentialStore.save('acct-1', '1001', 's3cret');
    expect(AsyncStorage.setItem).not.toHaveBeenCalled();
  });

  it('keeps one entry per account', async () => {
    await CredentialStore.save('acct-1', '1001', 'one');
    await CredentialStore.save('acct-2', '1002', 'two');

    const services = setGenericPassword.mock.calls.map(call => call[2].service);
    expect(services[0]).not.toBe(services[1]);
  });

  it('loads the password from the same service it was saved under', async () => {
    await CredentialStore.save('acct-1', '1001', 's3cret');
    const savedService = setGenericPassword.mock.calls[0][2].service;
    getGenericPassword.mockResolvedValueOnce({
      username: '1001',
      password: 's3cret',
      service: savedService,
    });

    await expect(CredentialStore.load('acct-1')).resolves.toBe('s3cret');
    expect(getGenericPassword).toHaveBeenCalledWith({ service: savedService });
  });

  it('reads a missing entry as no password', async () => {
    getGenericPassword.mockResolvedValueOnce(false);
    await expect(CredentialStore.load('acct-9')).resolves.toBeUndefined();
  });

  it('removes the entry for that account only', async () => {
    await CredentialStore.save('acct-1', '1001', 's3cret');
    const savedService = setGenericPassword.mock.calls[0][2].service;

    await CredentialStore.remove('acct-1');
    expect(resetGenericPassword).toHaveBeenCalledWith({
      service: savedService,
    });
  });
});
