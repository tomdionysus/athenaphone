//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The account store: accounts persist without their passwords (those go to
 * the keychain, per `SipAccount`), there is always a selectable active
 * account while any account exists, and a stale active id from storage never
 * leaves the app pointing at nothing.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { CredentialStore } from '../src/services/CredentialStore';
import { Storage, StorageKeys } from '../src/services/Storage';
import {
  accountDefaults,
  useAccountStore,
  type AccountDraft,
} from '../src/store/accountStore';
import type { SipAccount } from '../src/types';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function draft(changes: Partial<AccountDraft> = {}): AccountDraft {
  return {
    ...accountDefaults,
    name: 'Test PBX',
    username: '1001',
    domain: 'pbx.example.com',
    password: 'secret-1001',
    ...changes,
  };
}

function stored(id: string, changes: Partial<SipAccount> = {}): SipAccount {
  const { password: _password, ...rest } = draft();
  return { ...rest, id, createdAt: 1_000, ...changes };
}

const state = () => useAccountStore.getState();

let save: jest.SpyInstance;
let remove: jest.SpyInstance;

beforeEach(async () => {
  await AsyncStorage.clear();
  useAccountStore.setState(useAccountStore.getInitialState(), true);
  save = jest.spyOn(CredentialStore, 'save').mockResolvedValue(undefined);
  remove = jest.spyOn(CredentialStore, 'remove').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('accountDefaults', () => {
  it('defaults to UDP, which every SIP element implements (RFC 3261 section 18)', () => {
    expect(accountDefaults.transport).toBe('udp');
    expect(accountDefaults.enabled).toBe(true);
    expect(accountDefaults.autoRegister).toBe(true);
  });
});

describe('hydrate', () => {
  it('starts empty and marks itself hydrated when nothing is stored', async () => {
    await state().hydrate();

    expect(state().accounts).toEqual([]);
    expect(state().activeAccountId).toBeUndefined();
    expect(state().hydrated).toBe(true);
  });

  it('restores the stored accounts and the stored active account', async () => {
    const accounts = [stored('a1'), stored('a2')];
    await Storage.write(StorageKeys.accounts, accounts);
    await Storage.write(StorageKeys.activeAccountId, 'a2');

    await state().hydrate();

    expect(state().accounts).toEqual(accounts);
    expect(state().activeAccountId).toBe('a2');
    expect(state().activeAccount()?.id).toBe('a2');
  });

  it('falls back to the first account when the stored active id is stale', async () => {
    await Storage.write(StorageKeys.accounts, [stored('a1'), stored('a2')]);
    await Storage.write(StorageKeys.activeAccountId, 'deleted-elsewhere');

    await state().hydrate();

    expect(state().activeAccountId).toBe('a1');
  });

  it('falls back to the first account when no active id was stored', async () => {
    await Storage.write(StorageKeys.accounts, [stored('a1')]);

    await state().hydrate();

    expect(state().activeAccountId).toBe('a1');
  });
});

describe('addAccount', () => {
  it('keeps the password out of the account and hands it to the keychain', async () => {
    const account = await state().addAccount(draft());

    expect(account).not.toHaveProperty('password');
    expect(save).toHaveBeenCalledWith(account.id, '1001', 'secret-1001');

    const persisted = await Storage.read<SipAccount[]>(
      StorageKeys.accounts,
      [],
    );
    expect(persisted).toEqual([account]);
    expect(JSON.stringify(persisted)).not.toContain('secret-1001');
  });

  it('gives each account a v4 UUID and its creation time', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(1_700_000_000_000);

    const first = await state().addAccount(draft());
    const second = await state().addAccount(draft({ username: '1002' }));

    expect(first.id).toMatch(UUID_V4);
    expect(second.id).toMatch(UUID_V4);
    expect(first.id).not.toBe(second.id);
    expect(first.createdAt).toBe(1_700_000_000_000);
  });

  it('makes the first account active and leaves the active one alone after that', async () => {
    const first = await state().addAccount(draft());
    await state().addAccount(draft({ username: '1002' }));

    expect(state().accounts).toHaveLength(2);
    expect(state().activeAccountId).toBe(first.id);
    await expect(Storage.read(StorageKeys.activeAccountId, null)).resolves.toBe(
      first.id,
    );
  });
});

describe('updateAccount', () => {
  it('merges the changes and persists them', async () => {
    const account = await state().addAccount(draft());
    save.mockClear();

    const updated = await state().updateAccount(account.id, {
      name: 'Renamed',
      transport: 'tls',
    });

    expect(updated).toMatchObject({
      id: account.id,
      name: 'Renamed',
      transport: 'tls',
      username: '1001',
    });
    expect(state().accounts[0]).toEqual(updated);
    expect(save).not.toHaveBeenCalled();
    const persisted = await Storage.read<SipAccount[]>(
      StorageKeys.accounts,
      [],
    );
    expect(persisted[0].name).toBe('Renamed');
  });

  it('stores a changed password in the keychain, never in the account', async () => {
    const account = await state().addAccount(draft());
    save.mockClear();

    const updated = await state().updateAccount(account.id, {
      username: '2001',
      password: 'new-secret',
    });

    expect(save).toHaveBeenCalledWith(account.id, '2001', 'new-secret');
    expect(updated).not.toHaveProperty('password');
    const raw = await AsyncStorage.getItem(StorageKeys.accounts);
    expect(raw).not.toContain('new-secret');
  });

  it('returns undefined and changes nothing for an unknown account', async () => {
    await state().addAccount(draft());
    const before = state().accounts;
    save.mockClear();

    await expect(
      state().updateAccount('missing', { name: 'x', password: 'p' }),
    ).resolves.toBeUndefined();

    expect(state().accounts).toEqual(before);
    expect(save).not.toHaveBeenCalled();
  });
});

describe('removeAccount', () => {
  it('removes the account and its credentials', async () => {
    const account = await state().addAccount(draft());

    await state().removeAccount(account.id);

    expect(state().accounts).toEqual([]);
    expect(remove).toHaveBeenCalledWith(account.id);
    expect(state().activeAccountId).toBeUndefined();
    await expect(Storage.read(StorageKeys.accounts, null)).resolves.toEqual([]);
    await expect(
      Storage.read(StorageKeys.activeAccountId, 'unset'),
    ).resolves.toBeNull();
  });

  it('moves the active account to one that remains when the active one goes', async () => {
    const first = await state().addAccount(draft());
    const second = await state().addAccount(draft({ username: '1002' }));

    await state().removeAccount(first.id);

    expect(state().activeAccountId).toBe(second.id);
  });

  it('keeps the active account when another one is removed', async () => {
    const first = await state().addAccount(draft());
    const second = await state().addAccount(draft({ username: '1002' }));

    await state().removeAccount(second.id);

    expect(state().activeAccountId).toBe(first.id);
    expect(state().accounts.map(account => account.id)).toEqual([first.id]);
  });
});

describe('active account and registration', () => {
  it('switches and persists the active account', async () => {
    await state().addAccount(draft());
    const second = await state().addAccount(draft({ username: '1002' }));

    await state().setActiveAccount(second.id);

    expect(state().activeAccount()).toEqual(second);
    await expect(Storage.read(StorageKeys.activeAccountId, null)).resolves.toBe(
      second.id,
    );
  });

  it('reports no active account once the selection is cleared', async () => {
    await state().addAccount(draft());

    await state().setActiveAccount(undefined);

    expect(state().activeAccount()).toBeUndefined();
    await expect(
      Storage.read(StorageKeys.activeAccountId, 'unset'),
    ).resolves.toBeNull();
  });

  it('starts unregistered and records each registration status as given', () => {
    expect(state().registration).toEqual({ state: 'unregistered' });

    const status = {
      state: 'failed' as const,
      reason: 'Forbidden',
      statusCode: 403,
      retryAt: 1_700_000_060_000,
    };
    state().setRegistration(status);

    expect(state().registration).toEqual(status);
  });
});
