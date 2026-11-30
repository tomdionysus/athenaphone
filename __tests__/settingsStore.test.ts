//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The settings store: a blob written by an older build never leaves a new
 * setting undefined, only the settings themselves reach storage (not
 * `hydrated` or the actions), and a reset restores and persists the
 * defaults.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { Storage, StorageKeys } from '../src/services/Storage';
import {
  defaultSettings,
  useSettingsStore,
  type AppSettings,
} from '../src/store/settingsStore';

const state = () => useSettingsStore.getState();
const persisted = () =>
  Storage.read<Record<string, unknown>>(StorageKeys.settings, {});

beforeEach(async () => {
  await AsyncStorage.clear();
  useSettingsStore.setState(useSettingsStore.getInitialState(), true);
});

describe('settings', () => {
  it('starts from the defaults, with verbose SIP logging off', () => {
    expect(state()).toMatchObject(defaultSettings);
    expect(state().verboseSipLogging).toBe(false);
    expect(state().hydrated).toBe(false);
  });

  it('fills settings an older build never stored from the defaults', async () => {
    await Storage.write(StorageKeys.settings, {
      ringtoneEnabled: false,
      autoAnswer: true,
    });

    await state().hydrate();

    expect(state()).toMatchObject({
      ...defaultSettings,
      ringtoneEnabled: false,
      autoAnswer: true,
      hydrated: true,
    });
  });

  it('hydrates to the defaults when nothing is stored', async () => {
    await state().hydrate();

    expect(state()).toMatchObject({ ...defaultSettings, hydrated: true });
  });

  it('applies a change and persists exactly the settings', async () => {
    await state().hydrate();

    await state().set('preferVideo', true);

    expect(state().preferVideo).toBe(true);
    const stored = await persisted();
    expect(stored).toEqual({ ...defaultSettings, preferVideo: true });
    expect(Object.keys(stored).sort()).toEqual(
      (Object.keys(defaultSettings) as (keyof AppSettings)[]).sort(),
    );
  });

  it('keeps earlier changes when a later one is persisted', async () => {
    await state().set('dialpadTones', false);
    await state().set('autoAnswer', true);

    await expect(persisted()).resolves.toMatchObject({
      dialpadTones: false,
      autoAnswer: true,
    });
  });

  it('resets to the defaults and persists them', async () => {
    await state().set('verboseSipLogging', true);
    await state().set('useSystemCallUi', false);

    await state().resetToDefaults();

    expect(state()).toMatchObject(defaultSettings);
    await expect(persisted()).resolves.toEqual(defaultSettings);
  });
});
