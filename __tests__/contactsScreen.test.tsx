//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The contacts list, used as a person would: favourites first, a search that
 * matches names and numbers, a tap that calls once, a long press that edits,
 * favours or deletes through the app's own menu, and adding a contact through
 * the app's own form.
 */

import React from 'react';
import { Text, TextInput, View } from 'react-native';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { DialogHost } from '../src/components/DialogHost';
import { StatusDot } from '../src/components/StatusDot';
import { ContactsScreen } from '../src/screens/ContactsScreen';
import { CallController } from '../src/services/CallController';
import { useContactsStore } from '../src/store/contactsStore';
import { useDialogStore } from '../src/store/dialogStore';
import type { Contact } from '../src/types';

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

const input = (root: ReactTestInstance, label: string) =>
  root.findAll(
    node =>
      node.type === TextInput &&
      (node.props.accessibilityLabel === label ||
        node.props.placeholder === label),
  )[0];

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

const mounted: Renderer[] = [];

function render() {
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(
      <View>
        <ContactsScreen />
        <DialogHost />
      </View>,
    );
  });
  mounted.push(renderer!);
  return renderer!.root;
}

const reception: Contact = {
  id: 'c-1',
  displayName: 'Reception',
  numbers: [
    { label: 'Desk', value: '2000' },
    { label: 'Mobile', value: 'sip:2001@pbx.example.com' },
  ],
  favorite: true,
  external: false,
};
const lobby: Contact = {
  id: 'c-2',
  displayName: 'Lobby',
  numbers: [{ label: 'SIP', value: '3000' }],
  favorite: false,
  external: false,
};
const nobody: Contact = {
  id: 'c-3',
  displayName: 'No number',
  numbers: [],
  favorite: false,
  external: false,
};

const seed = (contacts: Contact[]) =>
  act(() => {
    useContactsStore.setState({ contacts });
  });

const stored = () => useContactsStore.getState().contacts;

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
  useContactsStore.setState({ contacts: [] });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('the list', () => {
  it('says how to start when there are no contacts', () => {
    const root = render();
    expect(hasText(root, 'Contacts')).toBe(true);
    expect(hasText(root, 'No contacts yet')).toBe(true);
    expect(hasText(root, 'Add the extensions you call often.')).toBe(true);
  });

  it('shows favourites first, marked, then everyone else', () => {
    seed([lobby, reception]);
    const root = render();
    const shown = texts(root);
    expect(shown.indexOf('Favourites')).toBeLessThan(
      shown.indexOf('Reception'),
    );
    expect(shown.indexOf('Reception')).toBeLessThan(
      shown.indexOf('All contacts'),
    );
    expect(shown.indexOf('All contacts')).toBeLessThan(shown.indexOf('Lobby'));
    expect(hasText(root, '2000  sip:2001@pbx.example.com')).toBe(true);
    expect(root.findAllByType(StatusDot)).toHaveLength(1);
  });

  it('leaves out a heading with nothing under it', () => {
    seed([lobby]);
    const root = render();
    expect(hasText(root, 'Favourites')).toBe(false);
    expect(hasText(root, 'All contacts')).toBe(true);
  });

  it('finds contacts by name or by number', () => {
    seed([lobby, reception]);
    const root = render();
    const search = input(root, 'Search');

    act(() => search.props.onChangeText('LOB'));
    expect(hasText(root, 'Lobby')).toBe(true);
    expect(hasText(root, 'Reception')).toBe(false);

    act(() => search.props.onChangeText('2001'));
    expect(hasText(root, 'Reception')).toBe(true);
    expect(hasText(root, 'Lobby')).toBe(false);

    act(() => search.props.onChangeText('9999'));
    expect(hasText(root, 'No matches')).toBe(true);
    expect(hasText(root, 'Try a different name or number.')).toBe(true);

    act(() => search.props.onChangeText('  '));
    expect(hasText(root, 'Lobby')).toBe(true);
    expect(hasText(root, 'Reception')).toBe(true);
  });
});

describe('calling a contact', () => {
  it('calls the first number, once, on a tap', async () => {
    seed([reception]);
    const root = render();
    await tap(byText(root, 'Reception'));
    await tap(byText(root, 'Reception'));
    expect(controller.placeCall).toHaveBeenCalledTimes(1);
    expect(controller.placeCall).toHaveBeenCalledWith('2000');
  });

  it('does nothing for a contact with no number', async () => {
    seed([nobody]);
    const root = render();
    await tap(byText(root, 'No number'));
    expect(controller.placeCall).not.toHaveBeenCalled();
  });

  it('explains in its own dialog when the call cannot be placed', async () => {
    controller.placeCall.mockRejectedValueOnce(new Error('Not registered'));
    seed([lobby]);
    const root = render();
    await tap(byText(root, 'Lobby'));
    expect(hasText(root, 'Could not place call')).toBe(true);
    expect(hasText(root, 'Not registered')).toBe(true);
  });

  it('still explains a failure with no message', async () => {
    controller.placeCall.mockRejectedValueOnce({});
    seed([lobby]);
    const root = render();
    await tap(byText(root, 'Lobby'));
    expect(hasText(root, 'Unknown error')).toBe(true);
  });
});

describe('adding a contact', () => {
  it('adds a contact from the form', async () => {
    const root = render();
    await tap(byLabel(root, 'Add contact'));
    expect(hasText(root, 'New contact')).toBe(true);

    act(() => input(root, 'Name').props.onChangeText(' Lobby '));
    act(() => input(root, 'Number or SIP address').props.onChangeText('3000'));
    await tap(byText(root, 'Add'));

    expect(hasText(root, 'New contact')).toBe(false);
    expect(stored()).toEqual([
      expect.objectContaining({
        displayName: 'Lobby',
        numbers: [{ label: 'SIP', value: '3000' }],
        favorite: false,
      }),
    ]);
    expect(hasText(root, 'Lobby')).toBe(true);
  });

  it('adds nothing when the form is cancelled', async () => {
    const root = render();
    await tap(byLabel(root, 'Add contact'));
    act(() => input(root, 'Name').props.onChangeText('Lobby'));
    await tap(byText(root, 'Cancel'));
    expect(hasText(root, 'New contact')).toBe(false);
    expect(stored()).toEqual([]);
  });
});

describe('the long-press menu', () => {
  it('offers edit, favourite and delete, and can be cancelled', async () => {
    seed([lobby]);
    const root = render();
    await hold(byText(root, 'Lobby', 'onLongPress'));

    for (const choice of [
      'Edit contact',
      'Add favourite',
      'Delete contact',
      'Cancel',
    ]) {
      expect(hasText(root, choice)).toBe(true);
    }
    await tap(byText(root, 'Cancel'));
    expect(hasText(root, 'Edit contact')).toBe(false);
    expect(stored()).toEqual([lobby]);
  });

  it('makes a contact a favourite, and back', async () => {
    seed([lobby]);
    const root = render();
    await hold(byText(root, 'Lobby', 'onLongPress'));
    await tap(byText(root, 'Add favourite'));
    expect(stored()[0].favorite).toBe(true);
    expect(hasText(root, 'Favourites')).toBe(true);

    await hold(byText(root, 'Lobby', 'onLongPress'));
    await tap(byText(root, 'Remove favourite'));
    expect(stored()[0].favorite).toBe(false);
  });

  it('asks before deleting a contact, and keeps it when cancelled', async () => {
    seed([lobby, reception]);
    const root = render();
    await hold(byText(root, 'Lobby', 'onLongPress'));
    await tap(byText(root, 'Delete contact'));

    expect(hasText(root, 'Delete Lobby?')).toBe(true);
    expect(hasText(root, 'This cannot be undone.')).toBe(true);
    expect(stored()).toEqual([lobby, reception]);

    await tap(byText(root, 'Cancel'));
    expect(hasText(root, 'Delete Lobby?')).toBe(false);
    expect(stored()).toEqual([lobby, reception]);
  });

  it('deletes a contact once confirmed', async () => {
    seed([lobby, reception]);
    const root = render();
    await hold(byText(root, 'Lobby', 'onLongPress'));
    await tap(byText(root, 'Delete contact'));
    await tap(byText(root, 'Delete'));
    expect(stored().map(contact => contact.id)).toEqual(['c-1']);
    expect(hasText(root, 'Lobby')).toBe(false);
  });

  it('edits the name and first number, keeping the others', async () => {
    seed([reception]);
    const root = render();
    await hold(byText(root, 'Reception', 'onLongPress'));
    await tap(byText(root, 'Edit contact'));

    expect(hasText(root, 'Edit contact')).toBe(true);
    expect(input(root, 'Name').props.value).toBe('Reception');
    expect(input(root, 'Number or SIP address').props.value).toBe('2000');

    act(() => input(root, 'Name').props.onChangeText('Front desk'));
    act(() => input(root, 'Number or SIP address').props.onChangeText('2002'));
    await tap(byText(root, 'Save'));

    expect(stored()[0]).toEqual(
      expect.objectContaining({
        displayName: 'Front desk',
        numbers: [
          { label: 'Desk', value: '2002' },
          { label: 'Mobile', value: 'sip:2001@pbx.example.com' },
        ],
      }),
    );
    expect(hasText(root, 'Front desk')).toBe(true);
  });

  it('gives a first number to a contact that had none', async () => {
    seed([nobody]);
    const root = render();
    await hold(byText(root, 'No number', 'onLongPress'));
    await tap(byText(root, 'Edit contact'));
    act(() => input(root, 'Number or SIP address').props.onChangeText('4000'));
    await tap(byText(root, 'Save'));
    expect(stored()[0].numbers).toEqual([{ label: 'SIP', value: '4000' }]);
  });

  it('changes nothing when editing is cancelled', async () => {
    seed([lobby]);
    const root = render();
    await hold(byText(root, 'Lobby', 'onLongPress'));
    await tap(byText(root, 'Edit contact'));
    act(() => input(root, 'Name').props.onChangeText('Changed'));
    await tap(byText(root, 'Cancel'));
    expect(stored()).toEqual([lobby]);
  });
});
