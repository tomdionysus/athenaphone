//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import { create } from 'zustand';

import { Storage, StorageKeys } from '../services/Storage';
import type { Call, CallHistoryEntry } from '../types';
import { wasMissed } from '../utils/callOutcome';

/** Keep the log bounded; the UI never paginates past this. */
const MAX_ENTRIES = 500;

interface HistoryState {
  entries: CallHistoryEntry[];
  hydrated: boolean;

  hydrate: () => Promise<void>;
  recordCall: (call: Call) => Promise<void>;
  markSeen: () => Promise<void>;
  removeEntry: (id: string) => Promise<void>;
  clear: () => Promise<void>;
  missedCount: () => number;
}

/** A missed call the user has not yet looked at, which the badge counts. */
export function isUnseenMissed(entry: CallHistoryEntry): boolean {
  return entry.missed && !entry.seen;
}

/** Turn a finished call into a log entry. */
function toEntry(call: Call): CallHistoryEntry {
  const answered = call.answeredAt !== undefined;
  const durationSec = answered
    ? Math.round(((call.endedAt ?? Date.now()) - call.answeredAt!) / 1000)
    : 0;

  return {
    id: call.id,
    accountId: call.accountId,
    direction: call.direction,
    remoteUri: call.remoteUri,
    remoteDisplayName: call.remoteDisplayName,
    hasVideo: call.hasVideo,
    startedAt: call.createdAt,
    durationSec,
    missed: wasMissed(call),
    endReason: call.endReason,
  };
}

export const useHistoryStore = create<HistoryState>((set, get) => ({
  entries: [],
  hydrated: false,

  async hydrate() {
    const entries = await Storage.read<CallHistoryEntry[]>(
      StorageKeys.history,
      [],
    );
    // Drop duplicates a previous build may have persisted, keeping the newest.
    const seen = new Set<string>();
    const unique = entries.filter(entry =>
      seen.has(entry.id) ? false : (seen.add(entry.id), true),
    );
    set({ entries: unique, hydrated: true });
    if (unique.length !== entries.length) {
      await Storage.write(StorageKeys.history, unique);
    }
  },

  async recordCall(call) {
    // Newest first, so the list renders without sorting. Keyed by call id and
    // replaced rather than appended, so recording the same call twice - a
    // second end event, or a dev reload re-running the listeners - cannot
    // leave two rows with one key.
    const entries = [
      toEntry(call),
      ...get().entries.filter(entry => entry.id !== call.id),
    ].slice(0, MAX_ENTRIES);
    set({ entries });
    await Storage.write(StorageKeys.history, entries);
  },

  /**
   * Clear the missed-call badge once the user has looked at the list. The
   * calls stay missed; only the count of ones not yet seen goes to zero.
   */
  async markSeen() {
    if (!get().entries.some(isUnseenMissed)) {
      return;
    }
    const entries = get().entries.map(entry =>
      isUnseenMissed(entry) ? { ...entry, seen: true } : entry,
    );
    set({ entries });
    await Storage.write(StorageKeys.history, entries);
  },

  async removeEntry(id) {
    const entries = get().entries.filter(entry => entry.id !== id);
    set({ entries });
    await Storage.write(StorageKeys.history, entries);
  },

  async clear() {
    set({ entries: [] });
    await Storage.write(StorageKeys.history, []);
  },

  /** Missed calls not yet seen in Recents: the number on the badge. */
  missedCount() {
    return get().entries.filter(isUnseenMissed).length;
  },
}));
