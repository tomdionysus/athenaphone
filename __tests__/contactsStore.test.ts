//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The local contacts store: the list is always alphabetical by display name
 * so it never needs sorting at render, contacts made here are local (not
 * from the device address book), and every change is persisted.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { Storage, StorageKeys } from '../src/services/Storage';
import { useContactsStore } from '../src/store/contactsStore';
import type { Contact } from '../src/types';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const state = () => useContactsStore.getState();
const persisted = () => Storage.read<Contact[]>(StorageKeys.contacts, []);
const names = (contacts: Contact[]) => contacts.map(entry => entry.displayName);

function contact(id: string, displayName: string): Contact {
  return {
    id,
    displayName,
    numbers: [{ label: 'work', value: `${id}@pbx.example.com` }],
    favorite: false,
    external: false,
  };
}

beforeEach(async () => {
  await AsyncStorage.clear();
  useContactsStore.setState(useContactsStore.getInitialState(), true);
});

describe('hydrate', () => {
  it('restores the stored contacts in alphabetical order', async () => {
    await Storage.write(StorageKeys.contacts, [
      contact('3', 'Carol'),
      contact('1', 'Alice'),
      contact('2', 'Bob'),
    ]);

    await state().hydrate();

    expect(state().hydrated).toBe(true);
    expect(names(state().contacts)).toEqual(['Alice', 'Bob', 'Carol']);
  });

  it('starts empty when nothing is stored', async () => {
    await state().hydrate();

    expect(state().contacts).toEqual([]);
    expect(state().hydrated).toBe(true);
  });
});

describe('addContact', () => {
  it('creates a local, non-favourite contact with a fresh id, in order', async () => {
    await state().addContact({
      displayName: 'Bob',
      numbers: [{ label: 'work', value: '1002' }],
    });
    const added = await state().addContact({
      displayName: 'Alice',
      numbers: [{ label: 'mobile', value: '1001' }],
    });

    expect(added.id).toMatch(UUID_V4);
    expect(added.favorite).toBe(false);
    expect(added.external).toBe(false);
    expect(names(state().contacts)).toEqual(['Alice', 'Bob']);
    expect(names(await persisted())).toEqual(['Alice', 'Bob']);
  });

  it('honours a favourite flag given on creation', async () => {
    const added = await state().addContact({
      displayName: 'Alice',
      numbers: [],
      favorite: true,
    });

    expect(added.favorite).toBe(true);
  });
});

describe('updateContact, removeContact and toggleFavorite', () => {
  beforeEach(async () => {
    await Storage.write(StorageKeys.contacts, [
      contact('1', 'Alice'),
      contact('2', 'Bob'),
    ]);
    await state().hydrate();
  });

  it('applies a change and re-sorts when the name moves', async () => {
    await state().updateContact('1', { displayName: 'Zoe' });

    expect(names(state().contacts)).toEqual(['Bob', 'Zoe']);
    expect(names(await persisted())).toEqual(['Bob', 'Zoe']);
  });

  it('leaves the list alone for an unknown id', async () => {
    await state().updateContact('missing', { displayName: 'Nobody' });

    expect(names(state().contacts)).toEqual(['Alice', 'Bob']);
  });

  it('removes a contact', async () => {
    await state().removeContact('1');

    expect(names(state().contacts)).toEqual(['Bob']);
    expect(names(await persisted())).toEqual(['Bob']);
  });

  it('flips the favourite flag each time and persists it', async () => {
    await state().toggleFavorite('2');
    expect(state().contacts.find(entry => entry.id === '2')?.favorite).toBe(
      true,
    );
    expect((await persisted()).find(entry => entry.id === '2')?.favorite).toBe(
      true,
    );

    await state().toggleFavorite('2');
    expect(state().contacts.find(entry => entry.id === '2')?.favorite).toBe(
      false,
    );
  });

  it('does nothing when toggling an unknown contact', async () => {
    const write = jest.mocked(AsyncStorage.setItem);
    write.mockClear();

    await state().toggleFavorite('missing');

    expect(write).not.toHaveBeenCalled();
  });
});
