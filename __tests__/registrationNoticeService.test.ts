//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the Android foreground service that keeps an online account
// reachable follows the account, its registration state and the "Remain in
// background" setting: shown with the state while it should keep the process
// alive, hidden otherwise, and never touched on iOS, which has no equivalent.

import type { RegistrationStatus, SipAccount } from '../src/types';

interface Loaded {
  RegistrationNotice: typeof import('../src/services/RegistrationNotice').RegistrationNotice;
  useAccountStore: typeof import('../src/store/accountStore').useAccountStore;
  useSettingsStore: typeof import('../src/store/settingsStore').useSettingsStore;
  native: { show: jest.Mock; hide: jest.Mock };
}

/** Load the module fresh, as the app would start on `os`. */
function load(os: 'android' | 'ios'): Loaded {
  let loaded: Loaded | undefined;
  jest.isolateModules(() => {
    const ReactNative = require('react-native');
    jest.replaceProperty(ReactNative.Platform, 'OS', os);
    const native = { show: jest.fn(), hide: jest.fn() };
    ReactNative.NativeModules.RegistrationService = native;

    loaded = {
      RegistrationNotice: require('../src/services/RegistrationNotice')
        .RegistrationNotice,
      useAccountStore: require('../src/store/accountStore').useAccountStore,
      useSettingsStore: require('../src/store/settingsStore').useSettingsStore,
      native,
    };
  });
  return loaded!;
}

const account: SipAccount = {
  id: 'acct-1',
  name: 'Work',
  username: '1003',
  domain: 'sip.example.com',
  transport: 'udp',
  registerExpires: 600,
  autoRegister: true,
  enabled: true,
  iceServers: [],
  dtmfMode: 'auto',
  videoEnabled: false,
  keepAliveInterval: 30,
  createdAt: 0,
};

function online(
  loaded: Loaded,
  registration: RegistrationStatus,
  options: { account?: SipAccount; remainInBackground?: boolean } = {},
): void {
  const active = 'account' in options ? options.account : account;
  loaded.useAccountStore.setState({
    accounts: active ? [active] : [],
    activeAccountId: active?.id,
    registration,
  });
  loaded.useSettingsStore.setState({
    remainInBackground: options.remainInBackground ?? true,
  });
}

describe('RegistrationNotice.sync', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows the account and its address once registered', () => {
    const loaded = load('android');
    online(loaded, { state: 'registered' });

    loaded.RegistrationNotice.sync();

    expect(loaded.native.show).toHaveBeenCalledWith(
      'Work',
      'Online as 1003@sip.example.com',
    );
    expect(loaded.native.hide).not.toHaveBeenCalled();
  });

  it('stays up while registering and after a failure, with the reason', () => {
    const loaded = load('android');

    online(loaded, { state: 'registering' });
    loaded.RegistrationNotice.sync();
    expect(loaded.native.show).toHaveBeenLastCalledWith(
      'Work',
      'Connecting as 1003@sip.example.com',
    );

    online(loaded, { state: 'failed', reason: 'Forbidden' });
    loaded.RegistrationNotice.sync();
    expect(loaded.native.show).toHaveBeenLastCalledWith(
      'Work',
      'Not registered: Forbidden',
    );

    online(loaded, { state: 'failed' });
    loaded.RegistrationNotice.sync();
    expect(loaded.native.show).toHaveBeenLastCalledWith(
      'Work',
      'Not registered: registration failed',
    );
    expect(loaded.native.hide).not.toHaveBeenCalled();
  });

  it('falls back to the app name for an account with no label', () => {
    const loaded = load('android');
    online(
      loaded,
      { state: 'registered' },
      { account: { ...account, name: '' } },
    );

    loaded.RegistrationNotice.sync();

    expect(loaded.native.show).toHaveBeenCalledWith(
      'AthenaPhone',
      expect.any(String),
    );
  });

  it('hides the service once the account is offline on purpose', () => {
    const loaded = load('android');
    online(loaded, { state: 'unregistered' });

    loaded.RegistrationNotice.sync();

    expect(loaded.native.hide).toHaveBeenCalledTimes(1);
    expect(loaded.native.show).not.toHaveBeenCalled();
  });

  it('hides the service when "Remain in background" is off', () => {
    const loaded = load('android');
    online(loaded, { state: 'registered' }, { remainInBackground: false });

    loaded.RegistrationNotice.sync();

    expect(loaded.native.hide).toHaveBeenCalledTimes(1);
    expect(loaded.native.show).not.toHaveBeenCalled();
  });

  it('hides the service when there is no active account', () => {
    const loaded = load('android');
    online(loaded, { state: 'registered' }, { account: undefined });

    loaded.RegistrationNotice.sync();

    expect(loaded.native.hide).toHaveBeenCalledTimes(1);
    expect(loaded.native.show).not.toHaveBeenCalled();
  });

  it('does nothing on iOS, which has no foreground service', () => {
    const loaded = load('ios');
    online(loaded, { state: 'registered' });

    expect(() => loaded.RegistrationNotice.sync()).not.toThrow();
    expect(loaded.native.show).not.toHaveBeenCalled();
    expect(loaded.native.hide).not.toHaveBeenCalled();
  });
});
