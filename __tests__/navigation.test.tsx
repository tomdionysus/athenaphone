//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * Getting around the app: four tabs at the bottom with the current one
 * marked, a missed-call badge on Recents, the account form opened from
 * Settings and closed back to it, and the call screen laid over whatever is
 * showing while a call is up or its outcome awaits - with the app's own
 * dialogs above even that.
 */

import React from 'react';
import { Text } from 'react-native';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { RootNavigator } from '../src/navigation/RootNavigator';
import { CallScreen } from '../src/screens/CallScreen';
import { useAccountStore } from '../src/store/accountStore';
import { useCallStore } from '../src/store/callStore';
import { useContactsStore } from '../src/store/contactsStore';
import { Dialog, useDialogStore } from '../src/store/dialogStore';
import { useHistoryStore } from '../src/store/historyStore';
import type { Call, CallHistoryEntry, SipAccount } from '../src/types';

jest.mock('../src/services/CallController', () => ({
  CallController: {
    placeCall: jest.fn(() => Promise.resolve()),
    hangup: jest.fn(),
    connectActiveAccount: jest.fn(() => Promise.resolve()),
    drawsVideo: jest.fn(() => false),
  },
}));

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

const byLabel = (root: ReactTestInstance, label: string) =>
  root.findAll(
    node =>
      node.props.accessibilityLabel === label &&
      typeof node.props.onPress === 'function',
  )[0];

/** The bottom tabs, as a screen reader announces them. */
const tabs = (root: ReactTestInstance) =>
  root.findAll(
    node =>
      node.props.accessibilityRole === 'tab' &&
      typeof node.props.onPress === 'function',
  );

const tab = (root: ReactTestInstance, label: string) =>
  tabs(root).find(node => node.props.accessibilityLabel.startsWith(label))!;

const selectedTab = (root: ReactTestInstance) =>
  tabs(root).find(node => node.props.accessibilityState.selected)!.props
    .accessibilityLabel;

async function tap(node: ReactTestInstance) {
  await act(async () => {
    node.props.onPress();
  });
  await settle();
}

/** Let navigation finish its transitions. */
async function settle() {
  await act(async () => {
    jest.advanceTimersByTime(1000);
  });
}

const mounted: Renderer[] = [];

async function render() {
  let renderer: Renderer | undefined;
  await act(async () => {
    renderer = ReactTestRenderer.create(<RootNavigator />);
  });
  mounted.push(renderer!);
  await settle();
  return renderer!.root;
}

const office: SipAccount = {
  id: 'acct-1',
  name: 'Office',
  username: '1001',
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

const missedCall = (id: string): CallHistoryEntry => ({
  id,
  accountId: 'acct-1',
  direction: 'inbound',
  remoteUri: 'sip:2000@pbx.example.com',
  hasVideo: false,
  startedAt: Date.now(),
  durationSec: 0,
  missed: true,
});

const liveCall: Call = {
  id: 'call-1',
  accountId: 'acct-1',
  direction: 'outbound',
  state: 'connecting',
  remoteUri: 'sip:1002@pbx.example.com',
  hasVideo: false,
  muted: false,
  videoEnabled: false,
  speakerOn: false,
  createdAt: Date.now(),
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
  useCallStore.getState().reset();
  useHistoryStore.setState({ entries: [] });
  useContactsStore.setState({ contacts: [] });
  useAccountStore.setState({
    accounts: [office],
    activeAccountId: office.id,
    registration: { state: 'registered' },
  });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('the bottom tabs', () => {
  it('offers the four places, starting on the keypad', async () => {
    const root = await render();
    expect(tabs(root).map(node => node.props.accessibilityLabel)).toEqual([
      'Keypad',
      'Recents',
      'Contacts',
      'Settings',
    ]);
    expect(selectedTab(root)).toBe('Keypad');
    expect(hasText(root, 'AthenaPhone')).toBe(true);
  });

  it('moves between places, marking where you are', async () => {
    const root = await render();

    await tap(tab(root, 'Contacts'));
    expect(selectedTab(root)).toBe('Contacts');
    expect(hasText(root, 'No contacts yet')).toBe(true);

    await tap(tab(root, 'Settings'));
    expect(selectedTab(root)).toBe('Settings');
    expect(hasText(root, 'SIP accounts')).toBe(true);

    // Pressing the tab you are on keeps you there.
    await tap(tab(root, 'Settings'));
    expect(selectedTab(root)).toBe('Settings');

    await tap(tab(root, 'Keypad'));
    expect(selectedTab(root)).toBe('Keypad');
  });

  it('counts missed calls on Recents until Recents is opened', async () => {
    act(() => {
      useHistoryStore.setState({
        entries: [missedCall('h-1'), missedCall('h-2')],
      });
    });
    const root = await render();
    expect(tab(root, 'Recents').props.accessibilityLabel).toBe(
      'Recents, 2 missed',
    );
    expect(hasText(root, '2')).toBe(true);

    await tap(tab(root, 'Recents'));
    expect(tab(root, 'Recents').props.accessibilityLabel).toBe('Recents');
    expect(useHistoryStore.getState().missedCount()).toBe(0);
    // The calls themselves stay missed.
    expect(useHistoryStore.getState().entries.every(e => e.missed)).toBe(true);
  });

  it('caps the badge at 9+', async () => {
    act(() => {
      useHistoryStore.setState({
        entries: Array.from({ length: 12 }, (_, i) => missedCall(`h-${i}`)),
      });
    });
    const root = await render();
    expect(tab(root, 'Recents').props.accessibilityLabel).toBe(
      'Recents, 12 missed',
    );
    expect(hasText(root, '9+')).toBe(true);
  });
});

describe('the account form', () => {
  it('opens from Settings to add an account, and closes back to it', async () => {
    const root = await render();
    await tap(tab(root, 'Settings'));
    await tap(byText(root, 'Add account'));
    expect(hasText(root, 'New account')).toBe(true);

    await tap(byText(root, 'Cancel'));
    expect(hasText(root, 'New account')).toBe(false);
    expect(hasText(root, 'SIP accounts')).toBe(true);
  });

  it('opens an existing account for editing from its long-press menu', async () => {
    const root = await render();
    await tap(tab(root, 'Settings'));
    await act(async () => {
      byText(root, 'Office', 'onLongPress').props.onLongPress();
    });
    await tap(byText(root, 'Edit'));

    expect(hasText(root, 'Edit account')).toBe(true);
    expect(hasText(root, 'Clear saved password')).toBe(true);
  });
});

describe('the call screen', () => {
  it('covers whatever is showing while a call is up, and leaves it as it was', async () => {
    const root = await render();
    await tap(tab(root, 'Contacts'));
    expect(root.findAllByType(CallScreen)).toHaveLength(0);

    act(() => useCallStore.getState().upsertCall(liveCall));
    expect(root.findAllByType(CallScreen)).toHaveLength(1);
    expect(hasText(root, 'Calling')).toBe(true);

    act(() => useCallStore.getState().removeCall(liveCall.id));
    expect(root.findAllByType(CallScreen)).toHaveLength(0);
    expect(selectedTab(root)).toBe('Contacts');
  });

  it('stays while an ended call waits to be dismissed', async () => {
    const root = await render();
    act(() => {
      useCallStore.getState().conclude({
        ...liveCall,
        state: 'failed',
        endReason: 'busy',
      });
    });
    expect(hasText(root, 'Busy')).toBe(true);

    await tap(byLabel(root, 'Close'));
    expect(root.findAllByType(CallScreen)).toHaveLength(0);
  });

  it("shows the app's dialogs above a call", async () => {
    const root = await render();
    act(() => useCallStore.getState().upsertCall(liveCall));
    act(() => {
      void Dialog.alert('Transfer failed', '403 Forbidden');
    });

    const shown = texts(root);
    expect(shown).toContain('Transfer failed');
    expect(shown.indexOf('Transfer failed')).toBeGreaterThan(
      shown.indexOf('Calling'),
    );
  });
});
