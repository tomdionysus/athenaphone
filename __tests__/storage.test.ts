//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the JSON layer over AsyncStorage keeps its promise that a read never
// throws: an absent, corrupt or unreadable value yields the fallback, so a
// bad settings blob cannot stop the phone from starting, and a failed write
// is reported rather than thrown into the caller.

import AsyncStorage from '@react-native-async-storage/async-storage';

import { Storage, StorageKeys } from '../src/services/Storage';

const getItem = AsyncStorage.getItem as jest.Mock;
const setItem = AsyncStorage.setItem as jest.Mock;

describe('Storage', () => {
  let warn: jest.SpyInstance;

  beforeEach(async () => {
    await AsyncStorage.clear();
    jest.clearAllMocks();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  it('returns the fallback for a key that was never written', async () => {
    await expect(Storage.read('absent', { ok: true })).resolves.toEqual({
      ok: true,
    });
  });

  it('reads back what it wrote, as the same structure', async () => {
    const value = { name: 'Work', ports: [5060, 5061], nested: { on: true } };
    await Storage.write('round-trip', value);
    await expect(Storage.read('round-trip', null)).resolves.toEqual(value);
  });

  it('stores values as JSON', async () => {
    await Storage.write('json', [1, 'two']);
    expect(setItem).toHaveBeenCalledWith('json', '[1,"two"]');
  });

  it('keeps a stored falsy value rather than replacing it with the fallback', async () => {
    await Storage.write('flag', false);
    await expect(Storage.read('flag', true)).resolves.toBe(false);
  });

  it('returns the fallback for a corrupt value and does not throw', async () => {
    await AsyncStorage.setItem('corrupt', '{not json');
    await expect(Storage.read('corrupt', 'fallback')).resolves.toBe('fallback');
    expect(warn).toHaveBeenCalled();
  });

  it('returns the fallback when storage itself fails to read', async () => {
    getItem.mockRejectedValueOnce(new Error('disk gone'));
    await expect(Storage.read('any', 42)).resolves.toBe(42);
    expect(warn).toHaveBeenCalled();
  });

  it('does not throw when a write fails', async () => {
    setItem.mockRejectedValueOnce(new Error('disk full'));
    await expect(Storage.write('any', 1)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('removes a key so a later read sees the fallback', async () => {
    await Storage.write('gone', 'value');
    await Storage.remove('gone');
    await expect(Storage.read('gone', 'fallback')).resolves.toBe('fallback');
  });

  it('keeps every key distinct and namespaced to the app', () => {
    const keys = Object.values(StorageKeys);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) {
      expect(key.startsWith('@athenaphone/')).toBe(true);
    }
  });
});
