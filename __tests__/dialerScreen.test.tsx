//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The dialer, used as a person would: digits build up a number that can be
 * corrected, long presses give "+" and voicemail, the call buttons only work
 * once registered with something to dial, one press places one call, and a
 * failure is explained in the app's own dialog with the number kept.
 */

import React from 'react';
import { Text, View } from 'react-native';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { DialogHost } from '../src/components/DialogHost';
import { DialerScreen } from '../src/screens/DialerScreen';
import { CallController } from '../src/services/CallController';
import { useAccountStore } from '../src/store/accountStore';
import { useDialogStore } from '../src/store/dialogStore';
import type { RegistrationStatus, SipAccount } from '../src/types';

jest.mock('../src/services/CallController', () => ({
  CallController: {
    placeCall: jest.fn(() => Promise.resolve()),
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

const byLabel = (root: ReactTestInstance, label: string) =>
  root.findAll(
    node =>
      node.props.accessibilityLabel === label &&
      typeof node.props.onPress === 'function',
  )[0];

/** A finger on the control: a disabled one does nothing. */
async function tap(node: ReactTestInstance) {
  if (node.props.disabled) {
    return;
  }
  await act(async () => {
    node.props.onPress();
  });
}

async function hold(node: ReactTestInstance) {
  await act(async () => {
    node.props.onLongPress();
  });
}

async function dial(root: ReactTestInstance, digits: string) {
  for (const digit of digits) {
    await tap(byLabel(root, `Dial ${digit}`));
  }
}

/** What the number display says to a screen reader. */
const display = (root: ReactTestInstance) =>
  root
    .findAllByType(Text)
    .find(node =>
      /^(Dialling |Enter a number)/.test(node.props.accessibilityLabel ?? ''),
    )!.props.accessibilityLabel;

const mounted: Renderer[] = [];

function render() {
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(
      <View>
        <DialerScreen />
        <DialogHost />
      </View>,
    );
  });
  mounted.push(renderer!);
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
  voicemailNumber: '*97',
  createdAt: 0,
};

function seed(
  registration: RegistrationStatus = { state: 'registered' },
  account: SipAccount | null = office,
) {
  act(() => {
    useAccountStore.setState({
      accounts: account ? [account] : [],
      activeAccountId: account?.id ?? undefined,
      registration,
    });
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('entering a number', () => {
  it('starts empty, saying what can be typed, with the account state shown', () => {
    seed();
    const root = render();
    expect(display(root)).toBe('Enter a number');
    expect(hasText(root, 'Number or SIP address')).toBe(true);
    expect(hasText(root, 'Office')).toBe(true);
    expect(hasText(root, 'Registered')).toBe(true);
    expect(byLabel(root, 'Delete last digit')).toBeUndefined();
  });

  it('builds the number from the keys and corrects it', async () => {
    seed();
    const root = render();
    await dial(root, '1002');
    expect(display(root)).toBe('Dialling 1002');
    expect(hasText(root, '1002')).toBe(true);

    await tap(byLabel(root, 'Delete last digit'));
    expect(display(root)).toBe('Dialling 100');

    await hold(byLabel(root, 'Delete last digit'));
    expect(display(root)).toBe('Enter a number');
  });

  it('types "+" on a long press of 0', async () => {
    seed();
    const root = render();
    await hold(byLabel(root, 'Dial 0'));
    await dial(root, '44');
    expect(display(root)).toBe('Dialling +44');
  });

  it('reaches voicemail on a long press of 1', async () => {
    seed();
    const root = render();
    await dial(root, '55');
    await hold(byLabel(root, 'Dial 1'));
    expect(display(root)).toBe('Dialling *97');
  });

  it('leaves the number alone on a long press of 1 with no voicemail set', async () => {
    seed({ state: 'registered' }, { ...office, voicemailNumber: undefined });
    const root = render();
    await dial(root, '55');
    await hold(byLabel(root, 'Dial 1'));
    await hold(byLabel(root, 'Dial 5'));
    expect(display(root)).toBe('Dialling 55');
  });
});

describe('placing a call', () => {
  it('cannot call with nothing to dial', async () => {
    seed();
    const root = render();
    expect(byLabel(root, 'Start audio call').props.disabled).toBe(true);
    await tap(byLabel(root, 'Start audio call'));
    expect(controller.placeCall).not.toHaveBeenCalled();
  });

  it.each([
    ['registering', { state: 'registering' }],
    ['offline', { state: 'unregistered' }],
    ['failed', { state: 'failed', reason: '403 Forbidden' }],
  ] as [string, RegistrationStatus][])(
    'cannot call while %s',
    async (_name, registration) => {
      seed(registration);
      const root = render();
      await dial(root, '1002');
      expect(byLabel(root, 'Start audio call').props.disabled).toBe(true);
      expect(byLabel(root, 'Start video call').props.disabled).toBe(true);
      await tap(byLabel(root, 'Start audio call'));
      expect(controller.placeCall).not.toHaveBeenCalled();
    },
  );

  it('cannot call without an account, and says to add one', async () => {
    seed({ state: 'unregistered' }, null);
    const root = render();
    expect(
      hasText(root, 'No account. Add one in Settings to start calling.'),
    ).toBe(true);
    await dial(root, '1002');
    expect(byLabel(root, 'Start audio call').props.disabled).toBe(true);
  });

  it('places one audio call, however often the button is pressed, and clears the number', async () => {
    seed();
    const root = render();
    await dial(root, '1002');
    await tap(byLabel(root, 'Start audio call'));
    await tap(byLabel(root, 'Start audio call'));

    expect(controller.placeCall).toHaveBeenCalledTimes(1);
    expect(controller.placeCall).toHaveBeenCalledWith('1002', false);
    expect(display(root)).toBe('Enter a number');
  });

  it('places a video call', async () => {
    seed();
    const root = render();
    await dial(root, '1002');
    await tap(byLabel(root, 'Start video call'));
    expect(controller.placeCall).toHaveBeenCalledWith('1002', true);
  });

  it('offers no video call on an account with video turned off', async () => {
    seed({ state: 'registered' }, { ...office, videoEnabled: false });
    const root = render();
    await dial(root, '1002');
    expect(byLabel(root, 'Start audio call').props.disabled).toBe(false);
    expect(byLabel(root, 'Start video call').props.disabled).toBe(true);
  });

  it('explains a failure in its own dialog and keeps the number', async () => {
    controller.placeCall.mockRejectedValueOnce(
      new Error('Microphone permission denied'),
    );
    seed();
    const root = render();
    await dial(root, '1002');
    await tap(byLabel(root, 'Start audio call'));

    expect(hasText(root, 'Could not place call')).toBe(true);
    expect(hasText(root, 'Microphone permission denied')).toBe(true);
    expect(display(root)).toBe('Dialling 1002');
  });

  it('still explains a failure with no message', async () => {
    controller.placeCall.mockRejectedValueOnce(null);
    seed();
    const root = render();
    await dial(root, '1002');
    await tap(byLabel(root, 'Start audio call'));
    expect(hasText(root, 'Unknown error')).toBe(true);
  });
});
