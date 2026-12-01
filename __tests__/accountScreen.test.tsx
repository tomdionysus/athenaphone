//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The account form, filled in as a person would: the transport is chosen
 * first and sets the default port, a missing or malformed value is explained
 * in the app's own dialog and nothing is saved, the password goes to the
 * keychain and never into app storage, and editing leaves a stored password
 * alone unless a new one is typed.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import React from 'react';
import { Alert, Switch, Text, TextInput, View } from 'react-native';
import * as Keychain from 'react-native-keychain';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { DialogHost } from '../src/components/DialogHost';
import { Toggle } from '../src/components/Toggle';
import { AccountScreen } from '../src/screens/AccountScreen';
import { CallController } from '../src/services/CallController';
import { useAccountStore } from '../src/store/accountStore';
import { useDialogStore } from '../src/store/dialogStore';
import type { SipAccount } from '../src/types';

jest.mock('../src/services/CallController', () => ({
  CallController: {
    connectActiveAccount: jest.fn(() => Promise.resolve()),
  },
}));

const controller = jest.mocked(CallController);
const keychain = jest.mocked(Keychain);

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
function byText(root: ReactTestInstance, text: string) {
  for (const node of root.findAllByType(Text)) {
    const found = textOf(node) === text ? control(node, 'onPress') : null;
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

/** The text box under the visible label `label`. */
function field(root: ReactTestInstance, label: string) {
  const heading = root.findAllByType(Text).find(node => textOf(node) === label);
  if (!heading?.parent) {
    throw new Error(`no field "${label}"`);
  }
  return heading.parent.findByType(TextInput);
}

const hasField = (root: ReactTestInstance, label: string) =>
  hasText(root, label) &&
  root.findAllByType(TextInput).some(input => {
    try {
      return field(root, label) === input;
    } catch {
      return false;
    }
  });

function type(root: ReactTestInstance, label: string, value: string) {
  act(() => field(root, label).props.onChangeText(value));
}

function toggle(root: ReactTestInstance, label: string) {
  return root
    .findAllByType(Toggle)
    .find(node => node.props.label === label)!
    .findByType(Switch);
}

async function tap(node: ReactTestInstance) {
  await act(async () => {
    node.props.onPress();
  });
}

const mounted: Renderer[] = [];

function render(accountId?: string) {
  const onDone = jest.fn();
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(
      <View>
        <AccountScreen accountId={accountId} onDone={onDone} />
        <DialogHost />
      </View>,
    );
  });
  mounted.push(renderer!);
  return { root: renderer!.root, onDone };
}

const saved = () => useAccountStore.getState().accounts;

/** Everything the app has written to its own storage. */
const appStorage = () =>
  jest
    .mocked(AsyncStorage.setItem)
    .mock.calls.map(([, value]) => value)
    .join('\n');

const existing: SipAccount = {
  id: 'acct-1',
  name: 'Office',
  username: '1001',
  domain: 'pbx.example.com',
  transport: 'tls',
  server: '192.0.2.10',
  port: 5061,
  tlsCaPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----',
  displayName: 'Desk',
  registerExpires: 300,
  autoRegister: true,
  enabled: true,
  iceServers: [],
  dtmfMode: 'rfc2833',
  videoEnabled: false,
  keepAliveInterval: 30,
  voicemailNumber: '*97',
  createdAt: 0,
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
  useAccountStore.setState({ accounts: [], activeAccountId: undefined });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('a new account', () => {
  it('starts blank, on UDP with its default port', () => {
    const { root } = render();
    expect(hasText(root, 'New account')).toBe(true);
    expect(field(root, 'Password').props.placeholder).toBe('SIP password');
    expect(field(root, 'Password').props.secureTextEntry).toBe(true);
    expect(byLabel(root, 'UDP').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(field(root, 'Port').props.placeholder).toBe('5060');
    expect(hasText(root, 'Defaults to 5060 for UDP.')).toBe(true);
    expect(hasText(root, 'Clear saved password')).toBe(false);
  });

  it('keeps the password in the keychain and nowhere in app storage', async () => {
    const { root, onDone } = render();
    type(root, 'Account name', ' Office ');
    type(root, 'Username', ' 1001 ');
    type(root, 'Password', 'correct horse');
    type(root, 'Domain', ' pbx.example.com ');
    await tap(byText(root, 'Save'));

    const [account] = saved();
    expect(account).toEqual(
      expect.objectContaining({
        name: 'Office',
        username: '1001',
        domain: 'pbx.example.com',
        transport: 'udp',
        dtmfMode: 'auto',
        registerExpires: 600,
      }),
    );
    expect(account).not.toHaveProperty('password');
    expect(keychain.setGenericPassword).toHaveBeenCalledWith(
      '1001',
      'correct horse',
      expect.objectContaining({ service: expect.stringContaining(account.id) }),
    );
    expect(appStorage()).toContain('pbx.example.com');
    expect(appStorage()).not.toContain('correct horse');

    expect(useAccountStore.getState().activeAccountId).toBe(account.id);
    expect(controller.connectActiveAccount).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
  });

  it('names the account after its domain when no name is given', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    await tap(byText(root, 'Save'));
    expect(saved()[0].name).toBe('pbx.example.com');
  });

  it.each([
    [
      'username and domain',
      {},
      'Missing details',
      'Username and domain are required.',
    ],
    [
      'domain',
      { Username: '1001', Password: 'secret' },
      'Missing details',
      'Username and domain are required.',
    ],
    [
      'password',
      { Username: '1001', Domain: 'pbx.example.com' },
      'Missing password',
      'A password is required for a new account.',
    ],
  ])(
    'explains a missing %s in its own dialog and saves nothing',
    async (_what, values, title, message) => {
      const platformAlert = jest.spyOn(Alert, 'alert');
      const { root, onDone } = render();
      for (const [label, value] of Object.entries(values)) {
        type(root, label, value);
      }
      await tap(byText(root, 'Save'));

      expect(hasText(root, title)).toBe(true);
      expect(hasText(root, message)).toBe(true);
      expect(saved()).toEqual([]);
      expect(keychain.setGenericPassword).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
      expect(platformAlert).not.toHaveBeenCalled();
    },
  );

  it('leaves without saving on Cancel', async () => {
    const { root, onDone } = render();
    type(root, 'Username', '1001');
    await tap(byText(root, 'Cancel'));
    expect(onDone).toHaveBeenCalled();
    expect(saved()).toEqual([]);
  });

  it('saves every optional detail that was filled in', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    type(root, 'Server', ' 192.0.2.10 ');
    type(root, 'Port', '5070');
    type(root, 'Outbound proxy', 'sip:192.0.2.11');
    type(root, 'Server configuration URL', 'https://192.0.2.12:8443');
    type(root, 'Register expiry', '120');
    type(root, 'Display name', 'Desk');
    type(root, 'Authorization user', 'auth1001');
    type(root, 'Voicemail number', '*97');
    act(() =>
      toggle(root, 'Register automatically').props.onValueChange(false),
    );
    act(() => toggle(root, 'Video calling').props.onValueChange(false));
    await tap(byText(root, 'Save'));

    expect(saved()[0]).toEqual(
      expect.objectContaining({
        server: '192.0.2.10',
        port: 5070,
        outboundProxy: 'sip:192.0.2.11',
        configUrl: 'https://192.0.2.12:8443',
        registerExpires: 120,
        displayName: 'Desk',
        authorizationUser: 'auth1001',
        voicemailNumber: '*97',
        autoRegister: false,
        videoEnabled: false,
        wsUri: undefined,
        tlsCaPem: undefined,
      }),
    );
  });

  it('falls back to the standard refresh when the expiry is not a number', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    type(root, 'Register expiry', 'soon');
    await tap(byText(root, 'Save'));
    expect(saved()[0].registerExpires).toBe(600);
  });

  it('refuses a configuration URL that is not a web address', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    type(root, 'Server configuration URL', 'ftp://192.0.2.12');
    await tap(byText(root, 'Save'));
    expect(hasText(root, 'Invalid configuration URL')).toBe(true);
    expect(saved()).toEqual([]);
  });

  it('refuses an http:// configuration URL, which must be HTTPS', async () => {
    const platformAlert = jest.spyOn(Alert, 'alert');
    const { root, onDone } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    type(root, 'Server configuration URL', 'http://192.0.2.12:8443');
    await tap(byText(root, 'Save'));

    expect(hasText(root, 'Invalid configuration URL')).toBe(true);
    expect(
      hasText(root, 'The server configuration URL must start with https://.'),
    ).toBe(true);
    expect(saved()).toEqual([]);
    expect(onDone).not.toHaveBeenCalled();
    expect(platformAlert).not.toHaveBeenCalled();
  });
});

describe('choosing the transport', () => {
  it('describes each one and moves the default port with it', () => {
    const { root } = render();
    expect(
      hasText(
        root,
        'Works with almost every SIP server. Credentials are sent in the clear.',
      ),
    ).toBe(true);

    act(() => byLabel(root, 'TCP').props.onPress());
    expect(hasText(root, 'Defaults to 5060 for TCP.')).toBe(true);
    expect(
      hasText(
        root,
        'Avoids the datagram size limit on large INVITEs. Still unencrypted.',
      ),
    ).toBe(true);

    act(() => byLabel(root, 'TLS').props.onPress());
    expect(field(root, 'Port').props.placeholder).toBe('5061');
    expect(hasText(root, 'Defaults to 5061 for TLS.')).toBe(true);
    expect(hasField(root, 'CA certificate')).toBe(true);
    expect(field(root, 'CA certificate').props.multiline).toBe(true);
  });

  it('keeps a private CA for TLS only', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    act(() => byLabel(root, 'TLS').props.onPress());
    type(root, 'CA certificate', '-----BEGIN CERTIFICATE-----\nMIIB\n');
    act(() => byLabel(root, 'UDP').props.onPress());
    expect(hasField(root, 'CA certificate')).toBe(false);
    act(() => byLabel(root, 'TLS').props.onPress());
    await tap(byText(root, 'Save'));

    expect(saved()[0].transport).toBe('tls');
    expect(saved()[0].tlsCaPem).toBe('-----BEGIN CERTIFICATE-----\nMIIB');
  });

  it('asks for the full URI over WebSocket instead of a server and port', () => {
    const { root } = render();
    act(() => byLabel(root, 'WSS').props.onPress());
    expect(hasField(root, 'WebSocket URI')).toBe(true);
    expect(hasField(root, 'Server')).toBe(false);
    expect(hasField(root, 'Port')).toBe(false);
    expect(
      hasText(
        root,
        'SIP over WebSocket, as PBXs expose for WebRTC. Needs the full URI below.',
      ),
    ).toBe(true);
  });

  it('offers a starting URI once the domain is known', () => {
    const { root } = render();
    act(() => byLabel(root, 'WSS').props.onPress());
    expect(hasText(root, 'Try wss://pbx.example.com:8089/ws')).toBe(false);

    type(root, 'Domain', 'pbx.example.com');
    act(() =>
      byText(root, 'Try wss://pbx.example.com:8089/ws').props.onPress(),
    );
    expect(field(root, 'WebSocket URI').props.value).toBe(
      'wss://pbx.example.com:8089/ws',
    );
    expect(hasText(root, 'Try wss://pbx.example.com:8089/ws')).toBe(false);
  });

  it('will not save WebSocket without a URI, or with one that is not ws:// or wss://', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    act(() => byLabel(root, 'WSS').props.onPress());

    await tap(byText(root, 'Save'));
    expect(hasText(root, 'Missing WebSocket URI')).toBe(true);
    await tap(byText(root, 'OK'));

    type(root, 'WebSocket URI', 'https://pbx.example.com/ws');
    await tap(byText(root, 'Save'));
    expect(hasText(root, 'Invalid WebSocket URI')).toBe(true);
    await tap(byText(root, 'OK'));
    expect(saved()).toEqual([]);

    type(root, 'WebSocket URI', ' wss://pbx.example.com:8089/ws ');
    await tap(byText(root, 'Save'));
    expect(saved()[0]).toEqual(
      expect.objectContaining({
        transport: 'wss',
        wsUri: 'wss://pbx.example.com:8089/ws',
        port: undefined,
      }),
    );
  });

  it('offers plain WS as well, says it is unencrypted, and saves it', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    act(() => byLabel(root, 'WS').props.onPress());

    expect(byLabel(root, 'WS').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(hasField(root, 'WebSocket URI')).toBe(true);
    expect(hasField(root, 'Port')).toBe(false);
    expect(
      hasText(
        root,
        'SIP over WebSocket without encryption. Prefer WSS. Needs the full URI below.',
      ),
    ).toBe(true);

    act(() => byText(root, 'Try ws://pbx.example.com:8089/ws').props.onPress());
    expect(field(root, 'WebSocket URI').props.value).toBe(
      'ws://pbx.example.com:8089/ws',
    );

    await tap(byText(root, 'Save'));
    expect(saved()[0]).toEqual(
      expect.objectContaining({
        transport: 'ws',
        wsUri: 'ws://pbx.example.com:8089/ws',
      }),
    );
  });
});

describe('keypad tones', () => {
  it('starts on Auto and explains each method', () => {
    const { root } = render();
    expect(byLabel(root, 'Auto').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(
      hasText(
        root,
        'Telephone-events in the audio stream when the call negotiated them, otherwise SIP INFO.',
      ),
    ).toBe(true);

    act(() => byLabel(root, 'INFO').props.onPress());
    expect(hasText(root, 'Sends each digit as a SIP INFO message.')).toBe(true);
    act(() => byLabel(root, 'In-band').props.onPress());
    expect(
      hasText(
        root,
        'Audio tones in the call. Not supported yet; sent as Auto.',
      ),
    ).toBe(true);
    act(() => byLabel(root, 'RFC 4733').props.onPress());
    expect(
      hasText(
        root,
        'Telephone-events in the audio stream. Falls back to SIP INFO if the call did not negotiate them.',
      ),
    ).toBe(true);
  });

  it('saves the method chosen', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    act(() => byLabel(root, 'INFO').props.onPress());
    await tap(byText(root, 'Save'));
    expect(saved()[0].dtmfMode).toBe('info');
  });
});

describe('the media encryption choice', () => {
  const PREFERRED =
    'Encrypted audio (DTLS-SRTP), and plain RTP when the far end cannot encrypt. For the PJSIP engine; JsSIP always encrypts.';

  it('starts at Preferred, and explains each choice', () => {
    const { root } = render();
    expect(hasText(root, PREFERRED)).toBe(true);

    act(() => byLabel(root, 'Required').props.onPress());
    expect(
      hasText(
        root,
        'Encrypted audio (DTLS-SRTP or SDES-SRTP) or no call. For the PJSIP engine; JsSIP always encrypts.',
      ),
    ).toBe(true);
    act(() => byLabel(root, 'Off').props.onPress());
    expect(
      hasText(
        root,
        'Plain RTP: the audio is not encrypted. For the PJSIP engine; JsSIP always encrypts.',
      ),
    ).toBe(true);
  });

  it('saves the choice', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    act(() => byLabel(root, 'Required').props.onPress());
    await tap(byText(root, 'Save'));
    expect(saved()[0].mediaEncryption).toBe('required');
  });

  it('saves Preferred for a new account left alone', async () => {
    const { root } = render();
    type(root, 'Username', '1001');
    type(root, 'Password', 'secret');
    type(root, 'Domain', 'pbx.example.com');
    await tap(byText(root, 'Save'));
    expect(saved()[0].mediaEncryption).toBe('preferred');
  });
});

describe('editing an account', () => {
  beforeEach(() => {
    useAccountStore.setState({
      accounts: [existing],
      activeAccountId: existing.id,
    });
  });

  it('shows what is stored, but never the password', () => {
    const { root } = render(existing.id);
    expect(hasText(root, 'Edit account')).toBe(true);
    expect(field(root, 'Account name').props.value).toBe('Office');
    expect(field(root, 'Username').props.value).toBe('1001');
    expect(field(root, 'Domain').props.value).toBe('pbx.example.com');
    expect(field(root, 'Server').props.value).toBe('192.0.2.10');
    expect(field(root, 'Port').props.value).toBe('5061');
    expect(field(root, 'CA certificate').props.value).toContain('MIIB');
    expect(field(root, 'Display name').props.value).toBe('Desk');
    expect(field(root, 'Voicemail number').props.value).toBe('*97');
    expect(field(root, 'Register expiry').props.value).toBe('300');
    expect(field(root, 'Password').props.value).toBe('');
    expect(field(root, 'Password').props.placeholder).toBe('Unchanged');
    expect(byLabel(root, 'TLS').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(toggle(root, 'Video calling').props.value).toBe(false);
    expect(keychain.getGenericPassword).not.toHaveBeenCalled();
  });

  it('shows an old RFC 2833 setting as RFC 4733', () => {
    const { root } = render(existing.id);
    expect(byLabel(root, 'RFC 4733').props.accessibilityState).toEqual({
      selected: true,
    });
  });

  it('keeps the stored password when the box is left blank', async () => {
    const { root, onDone } = render(existing.id);
    type(root, 'Display name', 'Front desk');
    await tap(byText(root, 'Save'));

    expect(saved()).toHaveLength(1);
    expect(saved()[0].displayName).toBe('Front desk');
    expect(saved()[0].id).toBe(existing.id);
    expect(keychain.setGenericPassword).not.toHaveBeenCalled();
    expect(keychain.resetGenericPassword).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
  });

  it('stores a new password in the keychain only', async () => {
    const { root } = render(existing.id);
    type(root, 'Password', 'new secret');
    await tap(byText(root, 'Save'));

    expect(keychain.setGenericPassword).toHaveBeenCalledWith(
      '1001',
      'new secret',
      expect.objectContaining({ service: expect.stringContaining('acct-1') }),
    );
    expect(saved()[0]).not.toHaveProperty('password');
    expect(appStorage()).not.toContain('new secret');
  });

  it('clears the saved password from the keychain, and says so', async () => {
    const { root } = render(existing.id);
    await tap(byText(root, 'Clear saved password'));

    expect(keychain.resetGenericPassword).toHaveBeenCalledWith(
      expect.objectContaining({ service: expect.stringContaining('acct-1') }),
    );
    expect(hasText(root, 'Password cleared')).toBe(true);
    expect(hasText(root, 'Enter a new password to register again.')).toBe(true);
  });

  it('shows a WebSocket account with its URI', () => {
    useAccountStore.setState({
      accounts: [
        {
          ...existing,
          transport: 'wss',
          wsUri: 'wss://pbx.example.com:8089/ws',
          port: undefined,
          dtmfMode: 'info',
        },
      ],
    });
    const { root } = render(existing.id);
    expect(field(root, 'WebSocket URI').props.value).toBe(
      'wss://pbx.example.com:8089/ws',
    );
    expect(hasText(root, 'Try wss://pbx.example.com:8089/ws')).toBe(false);
    expect(byLabel(root, 'INFO').props.accessibilityState).toEqual({
      selected: true,
    });
  });
});
