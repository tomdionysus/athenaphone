//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * Settings, used as a person would: accounts listed with their state in
 * words, a tap makes one active and connects it, a long press edits or
 * deletes it through the app's own menu, and every switch changes the
 * setting it names, with Remain in background on by default.
 */

import React from 'react';
import { Switch, Text, View } from 'react-native';
import * as Keychain from 'react-native-keychain';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { DialogHost } from '../src/components/DialogHost';
import { Row } from '../src/components/Row';
import { Toggle } from '../src/components/Toggle';
import { SettingsScreen } from '../src/screens/SettingsScreen';
import { CallController } from '../src/services/CallController';
import { useAccountStore } from '../src/store/accountStore';
import { useDialogStore } from '../src/store/dialogStore';
import {
  defaultSettings,
  useSettingsStore,
  type AppSettings,
} from '../src/store/settingsStore';
import type { RegistrationStatus, SipAccount } from '../src/types';

jest.mock('../src/services/CallController', () => ({
  CallController: {
    connectActiveAccount: jest.fn(() => Promise.resolve()),
  },
}));

const controller = jest.mocked(CallController);

// helpers: find things the way a person sees them

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

const texts = (root: ReactTestInstance) =>
  root.findAllByType(Text).map(node => textOf(node));

const hasText = (root: ReactTestInstance, text: string) =>
  texts(root).includes(text);

/** The control at or above `node` that handles `handler`. */
function control(node: ReactTestInstance, handler: string) {
  // First the touchable surface itself - not a component that merely takes
  // an onPress and draws its label outside that surface - then its owner.
  let current: ReactTestInstance | null = node;
  while (
    current &&
    !(
      typeof current.type === 'string' &&
      typeof current.props.onResponderRelease === 'function'
    )
  ) {
    current = current.parent;
  }
  while (current && typeof current.props[handler] !== 'function') {
    current = current.parent;
  }
  return current;
}

/** The control a person would press to act on the words `text`. */
function byText(root: ReactTestInstance, text: string, handler = 'onPress') {
  for (const node of root.findAllByType(Text)) {
    const found = textOf(node) === text ? control(node, handler) : null;
    if (found) {
      return found;
    }
  }
  throw new Error(`no control "${text}" in: ${texts(root).join(' | ')}`);
}

async function tap(node: ReactTestInstance) {
  await act(async () => {
    node.props.onPress();
  });
}

async function hold(node: ReactTestInstance) {
  await act(async () => {
    node.props.onLongPress();
  });
}

/** The switch on the settings row labelled `label`. */
const toggle = (root: ReactTestInstance, label: string) =>
  root
    .findAllByType(Toggle)
    .find(node => node.props.label === label)!
    .findByType(Switch);

const mounted: Renderer[] = [];

function render() {
  const onEditAccount = jest.fn();
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(
      <View>
        <SettingsScreen onEditAccount={onEditAccount} />
        <DialogHost />
      </View>,
    );
  });
  mounted.push(renderer!);
  return { root: renderer!.root, onEditAccount };
}

/** Each account row as a person reads it. */
const accountRows = (root: ReactTestInstance) =>
  root
    .findAllByType(Row)
    .map(row => `${row.props.title} | ${row.props.detail} | ${row.props.meta}`);

function account(id: string, name: string, username: string): SipAccount {
  return {
    id,
    name,
    username,
    domain: 'pbx.example.com',
    transport: 'tls',
    registerExpires: 600,
    autoRegister: true,
    enabled: true,
    iceServers: [],
    dtmfMode: 'auto',
    videoEnabled: true,
    keepAliveInterval: 30,
    createdAt: 0,
  };
}

const office = account('acct-1', 'Office', '1001');
const home = account('acct-2', 'Home', '2001');

function seed(registration: RegistrationStatus = { state: 'registered' }) {
  act(() => {
    useAccountStore.setState({
      accounts: [office, home],
      activeAccountId: office.id,
      registration,
    });
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
  useAccountStore.setState({
    accounts: [],
    activeAccountId: undefined,
    registration: { state: 'unregistered' },
  });
  useSettingsStore.setState({ ...defaultSettings });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('accounts', () => {
  it('lists none, and offers to add one', async () => {
    const { root, onEditAccount } = render();
    expect(hasText(root, 'SIP accounts')).toBe(true);
    expect(hasText(root, '0')).toBe(true);
    expect(root.findAllByType(Row)).toHaveLength(0);

    await tap(byText(root, 'Add account'));
    expect(onEditAccount).toHaveBeenCalledWith(undefined);
  });

  it('lists each account with its address, and only the active one registers', () => {
    seed();
    const { root } = render();
    expect(hasText(root, '2')).toBe(true);
    expect(accountRows(root)).toEqual([
      'Office | 1001@pbx.example.com | Registered',
      'Home | 2001@pbx.example.com | Inactive',
    ]);
    expect(root.findAllByType(Row).map(row => row.props.tone)).toEqual([
      'ok',
      'unknown',
    ]);
  });

  it.each([
    [{ state: 'registering' }, 'Connecting', 'warn'],
    [{ state: 'unregistered' }, 'Offline', 'unknown'],
    [
      { state: 'failed', reason: '401 Unauthorized' },
      '401 Unauthorized',
      'fault',
    ],
    [{ state: 'failed' }, 'Registration failed', 'fault'],
  ] as [RegistrationStatus, string, string][])(
    'says in words how the active account stands (%j)',
    (registration, words, tone) => {
      seed(registration);
      const { root } = render();
      const active = root.findAllByType(Row)[0];
      expect(active.props.meta).toBe(words);
      expect(active.props.tone).toBe(tone);
    },
  );

  it('makes a tapped account the active one and connects it', async () => {
    seed();
    const { root } = render();
    await tap(byText(root, 'Home'));
    expect(useAccountStore.getState().activeAccountId).toBe('acct-2');
    expect(controller.connectActiveAccount).toHaveBeenCalledTimes(1);
    expect(accountRows(root)[0]).toBe(
      'Office | 1001@pbx.example.com | Inactive',
    );
  });

  it('offers edit and delete on a long press', async () => {
    seed();
    const { root, onEditAccount } = render();
    await hold(byText(root, 'Home', 'onLongPress'));
    expect(texts(root)).toEqual(
      expect.arrayContaining(['pbx.example.com', 'Edit', 'Delete', 'Cancel']),
    );

    await tap(byText(root, 'Edit'));
    expect(onEditAccount).toHaveBeenCalledWith('acct-2');
    expect(hasText(root, 'Delete')).toBe(false);
  });

  it('asks before deleting an account, and says the password goes too', async () => {
    seed();
    const { root } = render();
    await hold(byText(root, 'Office', 'onLongPress'));
    await tap(byText(root, 'Delete'));

    expect(hasText(root, 'Delete Office?')).toBe(true);
    expect(
      hasText(
        root,
        'The account and its password in the device keychain are removed. This cannot be undone.',
      ),
    ).toBe(true);
    expect(useAccountStore.getState().accounts).toEqual([office, home]);
    expect(jest.mocked(Keychain).resetGenericPassword).not.toHaveBeenCalled();
    expect(controller.connectActiveAccount).not.toHaveBeenCalled();
  });

  it('keeps the account when deleting is cancelled', async () => {
    seed();
    const { root } = render();
    await hold(byText(root, 'Office', 'onLongPress'));
    await tap(byText(root, 'Delete'));
    await tap(byText(root, 'Cancel'));

    expect(hasText(root, 'Delete Office?')).toBe(false);
    expect(useAccountStore.getState().accounts).toEqual([office, home]);
    expect(jest.mocked(Keychain).resetGenericPassword).not.toHaveBeenCalled();
    expect(controller.connectActiveAccount).not.toHaveBeenCalled();
  });

  it('deletes an account, its password, and reconnects what is left', async () => {
    seed();
    const { root } = render();
    await hold(byText(root, 'Office', 'onLongPress'));
    await tap(byText(root, 'Delete'));
    await tap(byText(root, 'Delete'));

    expect(useAccountStore.getState().accounts).toEqual([home]);
    expect(useAccountStore.getState().activeAccountId).toBe('acct-2');
    expect(jest.mocked(Keychain).resetGenericPassword).toHaveBeenCalledWith(
      expect.objectContaining({ service: expect.stringContaining('acct-1') }),
    );
    expect(controller.connectActiveAccount).toHaveBeenCalled();
    expect(accountRows(root)).toEqual([
      'Home | 2001@pbx.example.com | Registered',
    ]);
  });

  it('reconnects on request', async () => {
    const { root } = render();
    await tap(byText(root, 'Reconnect'));
    expect(controller.connectActiveAccount).toHaveBeenCalledTimes(1);
  });
});

describe('switches', () => {
  it('start from the defaults, with Remain in background on', () => {
    const { root } = render();
    expect(toggle(root, 'Remain in background').props.value).toBe(true);
    expect(toggle(root, 'System call screen').props.value).toBe(true);
    expect(toggle(root, 'Auto answer').props.value).toBe(false);
    expect(toggle(root, 'Verbose SIP logging').props.value).toBe(false);
    expect(toggle(root, 'PJSIP engine').props.value).toBe(false);
    expect(hasText(root, 'AthenaPhone - open source SIP client')).toBe(true);
  });

  it.each([
    ['System call screen', 'useSystemCallUi'],
    ['Remain in background', 'remainInBackground'],
    ['Auto answer', 'autoAnswer'],
    ['Prefer video', 'preferVideo'],
    ['Speaker for video calls', 'autoSpeakerOnVideo'],
    ['Start video muted', 'startVideoMuted'],
    ['Vibrate', 'vibrateOnRing'],
    ['Dialpad feedback', 'dialpadTones'],
    ['Verbose SIP logging', 'verboseSipLogging'],
    ['PJSIP engine', 'pjsipEngine'],
  ] as [string, keyof AppSettings][])('%s changes %s', (label, key) => {
    const { root } = render();
    const before = useSettingsStore.getState()[key];
    act(() => toggle(root, label).props.onValueChange(!before));
    expect(useSettingsStore.getState()[key]).toBe(!before);
    expect(toggle(root, label).props.value).toBe(!before);
  });

  it('changes the ringtone when the app rings for itself', () => {
    useSettingsStore.setState({ useSystemCallUi: false });
    const { root } = render();
    expect(toggle(root, 'Ringtone').props.disabled).toBeFalsy();
    act(() => toggle(root, 'Ringtone').props.onValueChange(false));
    expect(useSettingsStore.getState().ringtoneEnabled).toBe(false);
  });

  it('changes the ringtone with the system call screen on, as Android rings in the app then', () => {
    useSettingsStore.setState({ useSystemCallUi: true });
    const { root } = render();
    expect(toggle(root, 'Ringtone').props.disabled).toBeFalsy();
    act(() => toggle(root, 'Ringtone').props.onValueChange(false));
    expect(useSettingsStore.getState().ringtoneEnabled).toBe(false);
    expect(toggle(root, 'Ringtone').props.value).toBe(false);
  });
});
