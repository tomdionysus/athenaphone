//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The call log: a finished call becomes one entry, newest first, keyed by
 * call id so a second end event cannot add a duplicate row; only inbound
 * calls never answered count as missed; the log stays bounded; and what is
 * shown is what is persisted.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';

import { Storage, StorageKeys } from '../src/services/Storage';
import { useHistoryStore } from '../src/store/historyStore';
import type { Call, CallHistoryEntry } from '../src/types';

function call(changes: Partial<Call> = {}): Call {
  return {
    id: 'c1',
    accountId: 'a1',
    direction: 'outbound',
    state: 'ended',
    remoteUri: '1002@pbx.example.com',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: 10_000,
    ...changes,
  };
}

const state = () => useHistoryStore.getState();
const persisted = () =>
  Storage.read<CallHistoryEntry[]>(StorageKeys.history, []);

beforeEach(async () => {
  await AsyncStorage.clear();
  useHistoryStore.setState(useHistoryStore.getInitialState(), true);
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('recordCall', () => {
  it('turns an answered call into an entry with its connected duration', async () => {
    await state().recordCall(
      call({
        remoteDisplayName: 'Front Desk',
        hasVideo: true,
        answeredAt: 12_000,
        endedAt: 95_400,
        endReason: 'remote-hangup',
      }),
    );

    expect(state().entries).toEqual([
      {
        id: 'c1',
        accountId: 'a1',
        direction: 'outbound',
        remoteUri: '1002@pbx.example.com',
        remoteDisplayName: 'Front Desk',
        hasVideo: true,
        startedAt: 10_000,
        durationSec: 83,
        missed: false,
        endReason: 'remote-hangup',
      },
    ]);
    await expect(persisted()).resolves.toEqual(state().entries);
  });

  it('measures an answered call with no end time up to now', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(42_000);

    await state().recordCall(call({ answeredAt: 12_000 }));

    expect(state().entries[0].durationSec).toBe(30);
  });

  it('counts an unanswered inbound call as missed, with no duration', async () => {
    await state().recordCall(
      call({ direction: 'inbound', endReason: 'cancelled', endedAt: 20_000 }),
    );

    expect(state().entries[0]).toMatchObject({ missed: true, durationSec: 0 });
    expect(state().missedCount()).toBe(1);
  });

  it('does not call an inbound call the user declined missed', async () => {
    await state().recordCall(
      call({
        direction: 'inbound',
        state: 'failed',
        endReason: 'rejected',
        endedLocally: true,
        endedAt: 20_000,
      }),
    );

    expect(state().entries[0]).toMatchObject({
      missed: false,
      durationSec: 0,
      endReason: 'rejected',
    });
    expect(state().missedCount()).toBe(0);
  });

  it('does not call an unanswered outbound call missed', async () => {
    await state().recordCall(call({ endReason: 'no-answer' }));

    expect(state().entries[0].missed).toBe(false);
    expect(state().missedCount()).toBe(0);
  });

  it('does not call an answered inbound call missed', async () => {
    await state().recordCall(
      call({ direction: 'inbound', answeredAt: 11_000, endedAt: 12_000 }),
    );

    expect(state().entries[0].missed).toBe(false);
  });

  it('puts the newest call first', async () => {
    await state().recordCall(call({ id: 'c1' }));
    await state().recordCall(call({ id: 'c2' }));

    expect(state().entries.map(entry => entry.id)).toEqual(['c2', 'c1']);
  });

  it('replaces rather than duplicates a call recorded twice', async () => {
    await state().recordCall(call({ id: 'c1' }));
    await state().recordCall(call({ id: 'c2' }));
    await state().recordCall(
      call({ id: 'c1', answeredAt: 11_000, endedAt: 21_000 }),
    );

    expect(state().entries.map(entry => entry.id)).toEqual(['c1', 'c2']);
    expect(state().entries[0].durationSec).toBe(10);
  });

  it('keeps the log bounded at 500 entries, dropping the oldest', async () => {
    const entries = Array.from({ length: 500 }, (_, i) => ({
      id: `old-${i}`,
      accountId: 'a1',
      direction: 'outbound' as const,
      remoteUri: '1002',
      hasVideo: false,
      startedAt: i,
      durationSec: 0,
      missed: false,
    }));
    useHistoryStore.setState({ entries });

    await state().recordCall(call({ id: 'newest' }));

    expect(state().entries).toHaveLength(500);
    expect(state().entries[0].id).toBe('newest');
    expect(state().entries[499].id).toBe('old-498');
    expect(state().entries.some(entry => entry.id === 'old-499')).toBe(false);
  });
});

describe('markSeen, removeEntry and clear', () => {
  beforeEach(async () => {
    await state().recordCall(call({ id: 'in1', direction: 'inbound' }));
    await state().recordCall(call({ id: 'in2', direction: 'inbound' }));
    await state().recordCall(call({ id: 'out1' }));
  });

  it('clears the missed badge and persists it, leaving the calls missed', async () => {
    expect(state().missedCount()).toBe(2);

    await state().markSeen();

    expect(state().missedCount()).toBe(0);
    const stored = await persisted();
    expect(stored.filter(entry => entry.missed)).toHaveLength(2);
    expect(stored.filter(entry => entry.missed && !entry.seen)).toEqual([]);
    expect(state().entries.map(entry => entry.id)).toEqual([
      'out1',
      'in2',
      'in1',
    ]);
  });

  it('counts a missed call that arrives after the list was seen', async () => {
    await state().markSeen();
    await state().recordCall(call({ id: 'in3', direction: 'inbound' }));

    expect(state().missedCount()).toBe(1);
  });

  it('removes one entry', async () => {
    await state().removeEntry('in2');

    expect(state().entries.map(entry => entry.id)).toEqual(['out1', 'in1']);
    expect((await persisted()).map(entry => entry.id)).toEqual(['out1', 'in1']);
  });

  it('clears the whole log', async () => {
    await state().clear();

    expect(state().entries).toEqual([]);
    await expect(persisted()).resolves.toEqual([]);
  });
});

describe('hydrate', () => {
  const entry = (id: string, durationSec: number): CallHistoryEntry => ({
    id,
    accountId: 'a1',
    direction: 'outbound',
    remoteUri: '1002',
    hasVideo: false,
    startedAt: 0,
    durationSec,
    missed: false,
  });

  it('restores the stored log', async () => {
    await Storage.write(StorageKeys.history, [entry('c2', 5), entry('c1', 3)]);
    const write = jest.mocked(AsyncStorage.setItem);
    write.mockClear();

    await state().hydrate();

    expect(state().hydrated).toBe(true);
    expect(state().entries.map(item => item.id)).toEqual(['c2', 'c1']);
    // Nothing to repair, so nothing is written back.
    expect(write).not.toHaveBeenCalled();
  });

  it('drops duplicates a previous build stored, keeping the newest, and saves the repair', async () => {
    await Storage.write(StorageKeys.history, [
      entry('c2', 7),
      entry('c1', 3),
      entry('c2', 1),
    ]);

    await state().hydrate();

    expect(state().entries).toEqual([entry('c2', 7), entry('c1', 3)]);
    await expect(persisted()).resolves.toEqual(state().entries);
  });

  it('starts empty when the stored log is unreadable', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await AsyncStorage.setItem(StorageKeys.history, '{not json');

    await state().hydrate();

    expect(state().entries).toEqual([]);
    expect(state().hydrated).toBe(true);
  });
});
