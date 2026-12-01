//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The shared UI components do what a person using them expects: buttons say
 * what they do and act once when pressed and not at all when disabled, the
 * app's own dialogs replace Alert and resolve with the choice made, prompts
 * only confirm once filled in, and status is shown in words as well as colour.
 */

import React from 'react';
import {
  Alert,
  Animated,
  Modal,
  PanResponder,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  Vibration,
  type PanResponderCallbacks,
} from 'react-native';
import { Path } from 'react-native-svg';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { ActionButton } from '../src/components/ActionButton';
import { DialogHost } from '../src/components/DialogHost';
import { Dialpad } from '../src/components/Dialpad';
import { MicIcon, PhoneDownIcon, PhoneIcon } from '../src/components/Icons';
import { FormModal, PromptModal } from '../src/components/PromptModal';
import { RegistrationBanner } from '../src/components/RegistrationBanner';
import { Row } from '../src/components/Row';
import { SectionLabel } from '../src/components/SectionLabel';
import { SegmentedControl } from '../src/components/SegmentedControl';
import { StatusDot } from '../src/components/StatusDot';
import { Toggle } from '../src/components/Toggle';
import { VideoCallToolbar } from '../src/components/VideoCallToolbar';
import { useAccountStore } from '../src/store/accountStore';
import { Dialog, useDialogStore } from '../src/store/dialogStore';
import { useSettingsStore } from '../src/store/settingsStore';
import type { SipAccount } from '../src/types';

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

function byLabel(root: ReactTestInstance, label: string) {
  const node = root.findAll(
    candidate =>
      candidate.props.accessibilityLabel === label &&
      typeof candidate.props.onPress === 'function',
  )[0];
  if (!node) {
    throw new Error(`no control labelled "${label}"`);
  }
  return node;
}

/** The dimmed area around a modal sheet, which closes it when tapped. */
const backdrop = (root: ReactTestInstance) =>
  root.findAll(
    node =>
      typeof node.props.onPress === 'function' &&
      node.props.style === StyleSheet.absoluteFill,
  )[0];

/** A finger on the control: a disabled one does nothing. */
function tap(node: ReactTestInstance) {
  if (node.props.disabled) {
    return;
  }
  act(() => {
    node.props.onPress();
  });
}

const mounted: Renderer[] = [];

function render(element: React.ReactElement): Renderer {
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(element);
  });
  mounted.push(renderer!);
  return renderer!;
}

const account: SipAccount = {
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

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// ActionButton

describe('ActionButton', () => {
  it('is a labelled button that acts on a press', () => {
    const onPress = jest.fn();
    const { root } = render(
      <ActionButton label="Mute" Icon={MicIcon} onPress={onPress} />,
    );

    expect(hasText(root, 'Mute')).toBe(true);
    const button = byLabel(root, 'Mute');
    expect(button.props.accessibilityRole).toBe('button');
    tap(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('cannot be pressed while disabled, and says so', () => {
    const onPress = jest.fn();
    const { root } = render(
      <ActionButton label="Hold" Icon={MicIcon} onPress={onPress} disabled />,
    );

    const button = byLabel(root, 'Hold');
    expect(button.props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true }),
    );
    tap(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('reports a toggled-on control as selected', () => {
    const { root } = render(
      <ActionButton
        label="Unmute"
        Icon={MicIcon}
        tone="active"
        onPress={jest.fn()}
      />,
    );
    expect(byLabel(root, 'Unmute').props.accessibilityState).toEqual(
      expect.objectContaining({ selected: true }),
    );
  });
});

// Icons

describe('the call icons', () => {
  const strokes = (root: ReactTestInstance) =>
    root.findAllByType(Path).map(node => node.props);

  it('draws end call as the call handset itself, laid down', () => {
    const call = strokes(render(<PhoneIcon />).root);
    const end = strokes(render(<PhoneDownIcon color="red" />).root);
    expect(end).toHaveLength(1);
    expect(end[0].d).toBe(call[0].d);
    expect(end[0].transform).toBe('rotate(135 12 12)');
    expect(end[0].stroke).toBe('red');
    expect(end[0].strokeWidth).toBe(call[0].strokeWidth);
  });
});

// Dialpad

describe('Dialpad', () => {
  const digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

  it('offers every key of a handset, with its letters', () => {
    const { root } = render(<Dialpad onPress={jest.fn()} />);
    for (const digit of digits) {
      expect(byLabel(root, `Dial ${digit}`)).toBeTruthy();
    }
    expect(hasText(root, 'ABC')).toBe(true);
    expect(hasText(root, 'WXYZ')).toBe(true);
    expect(hasText(root, '+')).toBe(true);
  });

  it('lines every digit up, whether or not letters print under it', () => {
    for (const compact of [false, true]) {
      const { root } = render(
        <Dialpad onPress={jest.fn()} compact={compact} />,
      );
      const layouts = digits.map(digit =>
        byLabel(root, `Dial ${digit}`)
          .findAllByType(Text)
          .map(text => StyleSheet.flatten(text.props.style)),
      );
      for (const layout of layouts) {
        expect(layout).toEqual(layouts[1]);
      }
    }
  });

  it('passes each pressed digit on, with a tap of feedback', () => {
    useSettingsStore.setState({ dialpadTones: true });
    const vibrate = jest.spyOn(Vibration, 'vibrate').mockImplementation();
    const onPress = jest.fn();
    const { root } = render(<Dialpad onPress={onPress} compact />);

    tap(byLabel(root, 'Dial 7'));
    tap(byLabel(root, 'Dial #'));

    expect(onPress.mock.calls).toEqual([['7'], ['#']]);
    expect(vibrate).toHaveBeenCalledTimes(2);
  });

  it('gives no feedback when dialpad feedback is off', () => {
    useSettingsStore.setState({ dialpadTones: false });
    const vibrate = jest.spyOn(Vibration, 'vibrate').mockImplementation();
    const onPress = jest.fn();
    const { root } = render(<Dialpad onPress={onPress} />);

    tap(byLabel(root, 'Dial 3'));

    expect(onPress).toHaveBeenCalledWith('3');
    expect(vibrate).not.toHaveBeenCalled();
  });

  it('reports a long press, and ignores one nobody listens for', () => {
    const onLongPress = jest.fn();
    const withHandler = render(
      <Dialpad onPress={jest.fn()} onLongPress={onLongPress} />,
    );
    act(() => byLabel(withHandler.root, 'Dial 0').props.onLongPress());
    expect(onLongPress).toHaveBeenCalledWith('0');

    const without = render(<Dialpad onPress={jest.fn()} />);
    expect(() =>
      act(() => byLabel(without.root, 'Dial 1').props.onLongPress()),
    ).not.toThrow();
  });
});

// DialogHost

describe('DialogHost', () => {
  it('draws nothing while no dialog is queued', () => {
    const renderer = render(<DialogHost />);
    expect(renderer.toJSON()).toBeNull();
  });

  it('shows an alert in the app, never the platform Alert', async () => {
    const platformAlert = jest.spyOn(Alert, 'alert');
    const { root } = render(<DialogHost />);

    let settled = false;
    act(() => {
      void Dialog.alert('Could not place call', 'No route to 192.0.2.10').then(
        () => {
          settled = true;
        },
      );
    });

    expect(hasText(root, 'Could not place call')).toBe(true);
    expect(hasText(root, 'No route to 192.0.2.10')).toBe(true);
    tap(byText(root, 'OK'));
    await act(async () => {});

    expect(settled).toBe(true);
    expect(useDialogStore.getState().queue).toHaveLength(0);
    expect(root.findAllByType(Modal)).toHaveLength(0);
    expect(platformAlert).not.toHaveBeenCalled();
  });

  it('shows a title alone when there is no message', () => {
    const { root } = render(<DialogHost />);
    act(() => {
      void Dialog.alert('Saved');
    });
    expect(texts(root)).toEqual(['Saved', 'OK']);
  });

  it('resolves a confirmation with the choice made', async () => {
    const { root } = render(<DialogHost />);

    let answer: boolean | undefined;
    act(() => {
      void Dialog.confirm({
        title: 'Clear all history',
        confirmLabel: 'Clear',
        destructive: true,
      }).then(value => {
        answer = value;
      });
    });
    tap(byText(root, 'Clear'));
    await act(async () => {});
    expect(answer).toBe(true);

    act(() => {
      void Dialog.confirm({ title: 'Remove?' }).then(value => {
        answer = value;
      });
    });
    expect(hasText(root, 'Confirm')).toBe(true);
    tap(byText(root, 'Cancel'));
    await act(async () => {});
    expect(answer).toBe(false);
  });

  it('treats a tap outside the dialog, or Back, as cancelling', async () => {
    const { root } = render(<DialogHost />);

    let answer: boolean | undefined;
    act(() => {
      void Dialog.confirm({ title: 'Delete?' }).then(value => {
        answer = value;
      });
    });
    // The backdrop is the first thing drawn, behind the sheet.
    tap(backdrop(root));
    await act(async () => {});
    expect(answer).toBe(false);

    answer = undefined;
    act(() => {
      void Dialog.confirm({ title: 'Delete?' }).then(value => {
        answer = value;
      });
    });
    act(() => root.findByType(Modal).props.onRequestClose());
    await act(async () => {});
    expect(answer).toBe(false);
  });

  it('runs a menu action before the dialog resolves', async () => {
    const { root } = render(<DialogHost />);
    const order: string[] = [];

    act(() => {
      void Dialog.actions({
        title: 'Office',
        message: 'pbx.example.com',
        actions: [
          { label: 'Edit', onPress: () => order.push('edit') },
          { label: 'Delete', tone: 'danger', onPress: () => order.push('x') },
        ],
      }).then(() => order.push('resolved'));
    });

    expect(texts(root)).toEqual([
      'Office',
      'pbx.example.com',
      'Edit',
      'Delete',
      'Cancel',
    ]);
    tap(byText(root, 'Edit'));
    await act(async () => {});
    expect(order).toEqual(['edit', 'resolved']);
  });

  it('shows queued dialogs one after another, none swallowed', () => {
    const { root } = render(<DialogHost />);
    act(() => {
      void Dialog.alert('First');
      void Dialog.alert('Second');
    });

    expect(hasText(root, 'First')).toBe(true);
    expect(hasText(root, 'Second')).toBe(false);
    tap(byText(root, 'OK'));
    expect(hasText(root, 'Second')).toBe(true);
  });
});

// PromptModal and FormModal

describe('PromptModal', () => {
  const prompt = (props: Partial<React.ComponentProps<typeof PromptModal>>) => (
    <PromptModal
      visible
      title="Blind transfer"
      message="The call is handed to this number and you drop out."
      placeholder="Number or SIP address"
      confirmLabel="Transfer"
      keyboardType="phone-pad"
      onConfirm={jest.fn()}
      onCancel={jest.fn()}
      {...props}
    />
  );

  const input = (root: ReactTestInstance) => root.findByType(TextInput);

  it('shows nothing while closed', () => {
    const { root } = render(prompt({ visible: false }));
    expect(texts(root)).toEqual([]);
  });

  it('asks its question with the keyboard that suits it', () => {
    const { root } = render(prompt({}));
    expect(hasText(root, 'Blind transfer')).toBe(true);
    expect(
      hasText(root, 'The call is handed to this number and you drop out.'),
    ).toBe(true);
    expect(input(root).props.placeholder).toBe('Number or SIP address');
    expect(input(root).props.accessibilityLabel).toBe('Number or SIP address');
    expect(input(root).props.keyboardType).toBe('phone-pad');
  });

  it('only confirms once something real is typed, and trims it', () => {
    const onConfirm = jest.fn();
    const { root } = render(prompt({ onConfirm }));

    expect(byText(root, 'Transfer').props.disabled).toBe(true);
    tap(byText(root, 'Transfer'));

    act(() => input(root).props.onChangeText('   '));
    expect(byText(root, 'Transfer').props.disabled).toBe(true);
    act(() => input(root).props.onSubmitEditing());
    expect(onConfirm).not.toHaveBeenCalled();

    act(() => input(root).props.onChangeText('  1002 '));
    expect(byText(root, 'Transfer').props.disabled).toBe(false);
    tap(byText(root, 'Transfer'));
    expect(onConfirm).toHaveBeenCalledWith('1002');
  });

  it('confirms from the keyboard as well', () => {
    const onConfirm = jest.fn();
    const { root } = render(prompt({ onConfirm }));
    act(() => input(root).props.onChangeText('sip:1003@192.0.2.20'));
    act(() => input(root).props.onSubmitEditing());
    expect(onConfirm).toHaveBeenCalledWith('sip:1003@192.0.2.20');
  });

  it('cancels from the button, the backdrop and Back', () => {
    const onCancel = jest.fn();
    const { root } = render(prompt({ onCancel, message: undefined }));

    expect(texts(root)).not.toContain(
      'The call is handed to this number and you drop out.',
    );
    tap(byText(root, 'Cancel'));
    tap(backdrop(root));
    act(() => root.findByType(Modal).props.onRequestClose());
    expect(onCancel).toHaveBeenCalledTimes(3);
  });

  it('starts from its initial value, and forgets an entry between openings', () => {
    const renderer = render(prompt({ initialValue: '1001' }));
    expect(input(renderer.root).props.value).toBe('1001');

    act(() => input(renderer.root).props.onChangeText('1009'));
    expect(input(renderer.root).props.value).toBe('1009');

    act(() =>
      renderer.update(prompt({ initialValue: '1001', visible: false })),
    );
    act(() => renderer.update(prompt({ initialValue: '1001', visible: true })));
    expect(input(renderer.root).props.value).toBe('1001');
  });

  it('defaults its confirm button to Confirm', () => {
    const { root } = render(prompt({ confirmLabel: undefined }));
    expect(hasText(root, 'Confirm')).toBe(true);
  });
});

describe('FormModal', () => {
  it('labels each field, moves to the next on return, and confirms all', () => {
    const onConfirm = jest.fn();
    const { root } = render(
      <FormModal
        visible
        title="New contact"
        fields={[
          { label: 'Name', placeholder: 'Alice', autoCapitalize: 'words' },
          { label: 'Number or SIP address', placeholder: '1001' },
        ]}
        confirmLabel="Add"
        onConfirm={onConfirm}
        onCancel={jest.fn()}
      />,
    );

    expect(hasText(root, 'Name')).toBe(true);
    expect(hasText(root, 'Number or SIP address')).toBe(true);
    const [name, number] = root.findAllByType(TextInput);
    expect(name.props.accessibilityLabel).toBe('Name');
    expect(name.props.autoCapitalize).toBe('words');
    expect(number.props.autoCapitalize).toBe('none');
    expect(name.props.returnKeyType).toBe('next');
    expect(number.props.returnKeyType).toBe('done');

    act(() => name.props.onChangeText('Reception'));
    expect(byText(root, 'Add').props.disabled).toBe(true);
    act(() => name.props.onSubmitEditing());
    expect(number.instance.focus).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();

    act(() => number.props.onChangeText('2000'));
    tap(byText(root, 'Add'));
    expect(onConfirm).toHaveBeenCalledWith(['Reception', '2000']);
  });
});

// Row

describe('Row', () => {
  it('shows its title, detail and status', () => {
    const { root } = render(
      <Row title="Reception" detail="2000" meta="Registered" tone="ok" />,
    );
    expect(texts(root)).toEqual(['Reception', '2000', 'Registered']);
    expect(root.findAllByType(StatusDot)).toHaveLength(0);
    expect(
      root.findAll(node => typeof node.props.onPress === 'function'),
    ).toHaveLength(0);
  });

  it('can carry a status dot and an accessory', () => {
    const { root } = render(
      <Row
        title="Office"
        showDot
        tone="fault"
        accessory={<Text>chevron</Text>}
      />,
    );
    expect(root.findByType(StatusDot).props.tone).toBe('fault');
    expect(texts(root)).toEqual(['Office', 'chevron']);
  });

  it('is a button when it does something on a press or a long press', () => {
    const onPress = jest.fn();
    const onLongPress = jest.fn();
    const { root } = render(
      <Row title="Reception" onPress={onPress} onLongPress={onLongPress} />,
    );

    const row = byText(root, 'Reception');
    expect(row.props.accessibilityRole).toBe('button');
    tap(row);
    act(() => byText(root, 'Reception', 'onLongPress').props.onLongPress());
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it('responds to a long press alone', () => {
    const onLongPress = jest.fn();
    const { root } = render(<Row title="Old call" onLongPress={onLongPress} />);
    act(() => byText(root, 'Old call', 'onLongPress').props.onLongPress());
    expect(onLongPress).toHaveBeenCalled();
  });
});

// SegmentedControl

describe('SegmentedControl', () => {
  it('is a group of radio choices with the current one selected', () => {
    const onChange = jest.fn();
    const { root } = render(
      <SegmentedControl
        accessibilityLabel="SIP transport"
        value="tls"
        onChange={onChange}
        options={[
          { value: 'udp', label: 'UDP' },
          { value: 'tls', label: 'TLS' },
        ]}
      />,
    );

    expect(
      root.findAll(node => node.props.accessibilityLabel === 'SIP transport')
        .length,
    ).toBeGreaterThan(0);
    const udp = byLabel(root, 'UDP');
    const tls = byLabel(root, 'TLS');
    expect(udp.props.accessibilityRole).toBe('radio');
    expect(udp.props.accessibilityState).toEqual({ selected: false });
    expect(tls.props.accessibilityState).toEqual({ selected: true });

    tap(udp);
    expect(onChange).toHaveBeenCalledWith('udp');
  });
});

// RegistrationBanner

describe('RegistrationBanner', () => {
  const show = (registration: object, accounts = [account]) => {
    act(() => {
      useAccountStore.setState({
        accounts,
        activeAccountId: accounts[0]?.id,
        registration: registration as never,
      });
    });
    return render(<RegistrationBanner />).root;
  };

  it('points to Settings when there is no account', () => {
    const root = show({ state: 'unregistered' }, []);
    expect(texts(root)).toEqual([
      'No account. Add one in Settings to start calling.',
    ]);
  });

  it.each([
    ['registered', undefined, 'Registered', 'ok'],
    ['registering', undefined, 'Connecting', 'warn'],
    ['unregistered', undefined, 'Offline', 'unknown'],
    ['failed', '403 Forbidden', '403 Forbidden', 'fault'],
    ['failed', undefined, 'Registration failed', 'fault'],
  ])(
    'shows %s (%s) in words as well as colour',
    (state, reason, words, tone) => {
      const root = show({ state, reason });
      expect(texts(root)).toEqual(['Office', words]);
      expect(root.findByType(StatusDot).props.tone).toBe(tone);
    },
  );
});

// StatusDot

describe('StatusDot', () => {
  it('pulses a fault so it is noticed, and stops when it goes away', () => {
    const loop = jest.spyOn(Animated, 'loop');
    const renderer = render(<StatusDot tone="fault" />);
    expect(loop).toHaveBeenCalledTimes(1);
    const animation = loop.mock.results[0].value as { stop: () => void };
    const stop = jest.spyOn(animation, 'stop');

    act(() => renderer.update(<StatusDot tone="ok" />));
    expect(stop).toHaveBeenCalled();
    expect(loop).toHaveBeenCalledTimes(1);
  });

  it('holds still for other states unless asked to pulse', () => {
    const loop = jest.spyOn(Animated, 'loop');
    render(<StatusDot tone="warn" size={12} />);
    expect(loop).not.toHaveBeenCalled();

    render(<StatusDot tone="ok" pulse />);
    expect(loop).toHaveBeenCalledTimes(1);
  });
});

// Toggle

describe('Toggle', () => {
  it('is a labelled switch that reports the new value', () => {
    const onChange = jest.fn();
    const { root } = render(
      <Toggle
        label="Auto answer"
        detail="Answer incoming calls without touching the phone"
        value={false}
        onChange={onChange}
      />,
    );
    expect(texts(root)).toEqual([
      'Auto answer',
      'Answer incoming calls without touching the phone',
    ]);
    const toggle = root.findByType(Switch);
    expect(toggle.props.value).toBe(false);
    act(() => toggle.props.onValueChange(true));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('can be shown but not changed', () => {
    const { root } = render(
      <Toggle label="Vibrate" value onChange={jest.fn()} disabled />,
    );
    expect(texts(root)).toEqual(['Vibrate']);
    expect(root.findByType(Switch).props.disabled).toBe(true);
    expect(root.findByType(Switch).props.value).toBe(true);
  });
});

// SectionLabel

describe('SectionLabel', () => {
  it('heads a section, with an optional count beside it', () => {
    expect(texts(render(<SectionLabel>Calls</SectionLabel>).root)).toEqual([
      'Calls',
    ]);
    expect(
      texts(
        render(<SectionLabel trailing="2">SIP accounts</SectionLabel>).root,
      ),
    ).toEqual(['SIP accounts', '2']);
  });
});

// VideoCallToolbar

describe('VideoCallToolbar', () => {
  /** Keep the toolbar's own gesture handlers, so a drag can be played. */
  function captureResponder() {
    const real = PanResponder.create;
    const captured: { config?: PanResponderCallbacks } = {};
    jest.spyOn(PanResponder, 'create').mockImplementation(config => {
      captured.config = config;
      return real(config);
    });
    return captured;
  }

  const gesture = (dx: number, dy: number) =>
    ({ dx, dy } as Parameters<
      NonNullable<PanResponderCallbacks['onPanResponderMove']>
    >[1]);
  const event = {} as Parameters<
    NonNullable<PanResponderCallbacks['onPanResponderMove']>
  >[0];

  const translation = (root: ReactTestInstance) => {
    const bar = root.findAll(
      node =>
        node.props.accessibilityLabel === 'Call controls. Drag to move.' &&
        typeof node.type === 'string',
    )[0];
    const style = [bar.props.style].flat(Infinity) as {
      transform?: Record<string, number>[];
    }[];
    const transform = style.flatMap(entry => entry?.transform ?? []);
    return {
      x: transform.find(part => 'translateX' in part)?.translateX,
      y: transform.find(part => 'translateY' in part)?.translateY,
    };
  };

  const mute = jest.fn();
  const hangup = jest.fn();
  const hold = jest.fn();
  const toolbar = (bounds: object | null) => (
    <VideoCallToolbar
      title="Reception"
      status="1:05"
      bounds={bounds as never}
      actions={[
        { label: 'Unmute', Icon: MicIcon, tone: 'active', onPress: mute },
        { label: 'Hold', Icon: MicIcon, disabled: true, onPress: hold },
        { label: 'End call', Icon: MicIcon, tone: 'reject', onPress: hangup },
      ]}
    />
  );

  it('names the call and its time on the grip, not over the picture', () => {
    const { root } = render(toolbar(null));
    expect(texts(root)).toEqual(['Reception', '1:05']);
  });

  it('offers every control as a labelled button', () => {
    const { root } = render(toolbar(null));

    tap(byLabel(root, 'Unmute'));
    tap(byLabel(root, 'End call'));
    tap(byLabel(root, 'Hold'));

    expect(mute).toHaveBeenCalledTimes(1);
    expect(hangup).toHaveBeenCalledTimes(1);
    expect(hold).not.toHaveBeenCalled();
    expect(byLabel(root, 'Unmute').props.accessibilityState).toEqual({
      disabled: undefined,
      selected: true,
    });
    expect(byLabel(root, 'Hold').props.accessibilityState).toEqual({
      disabled: true,
      selected: false,
    });
  });

  it('leaves a tap to the buttons and takes only a real drag', () => {
    const captured = captureResponder();
    render(toolbar(null));
    const shouldDrag = captured.config!.onMoveShouldSetPanResponder!;

    expect(shouldDrag(event, gesture(3, -4))).toBe(false);
    expect(shouldDrag(event, gesture(12, 0))).toBe(true);
    expect(shouldDrag(event, gesture(0, -12))).toBe(true);
    expect(
      captured.config!.onPanResponderTerminationRequest!(event, gesture(0, 0)),
    ).toBe(false);
  });

  it('follows the finger, and keeps the whole bar on screen', () => {
    const captured = captureResponder();
    const { root } = render(toolbar({ x: 0, y: 0, width: 400, height: 600 }));
    const bar = root.findAll(
      node =>
        node.props.accessibilityLabel === 'Call controls. Drag to move.' &&
        typeof node.props.onLayout === 'function',
    )[0];
    act(() =>
      bar.props.onLayout({
        nativeEvent: { layout: { x: 100, y: 500, width: 200, height: 60 } },
      }),
    );
    const config = captured.config!;

    act(() => {
      config.onPanResponderMove!(event, gesture(-30, -200));
    });
    expect(translation(root)).toEqual({ x: -30, y: -200 });

    // Far past the edges: the bar stops where it still fits.
    act(() => {
      config.onPanResponderRelease!(event, gesture(-1000, 1000));
    });
    expect(translation(root)).toEqual({ x: -100, y: 40 });

    // The next drag starts from where it was dropped.
    act(() => {
      config.onPanResponderMove!(event, gesture(50, -100));
    });
    expect(translation(root)).toEqual({ x: -50, y: -60 });
  });

  it('moves freely until it knows the space it has', () => {
    const captured = captureResponder();
    const { root } = render(toolbar(null));
    act(() => {
      captured.config!.onPanResponderRelease!(event, gesture(-900, 900));
    });
    expect(translation(root)).toEqual({ x: -900, y: 900 });
  });
});
