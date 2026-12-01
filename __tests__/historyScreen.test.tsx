//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * Recents, used as a person would: each call says who, which way, and how it
 * went, opening the list clears the missed-call count, a tap calls back once,
 * and removing one entry or all of them asks first in the app's own dialog.
 */

import React from 'react';
import { Text, View } from 'react-native';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { DialogHost } from '../src/components/DialogHost';
import { Row } from '../src/components/Row';
import { HistoryScreen } from '../src/screens/HistoryScreen';
import { CallController } from '../src/services/CallController';
import { useDialogStore } from '../src/store/dialogStore';
import { useHistoryStore } from '../src/store/historyStore';
import type { Call, CallHistoryEntry } from '../src/types';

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

const mounted: Renderer[] = [];

function render() {
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(
      <View>
        <HistoryScreen />
        <DialogHost />
      </View>,
    );
  });
  mounted.push(renderer!);
  return renderer!.root;
}

/** Each row as a person reads it: who, then which way and how it went. */
const rows = (root: ReactTestInstance) =>
  root
    .findAllByType(Row)
    .map(row => `${row.props.title} | ${row.props.detail}`);

const NOW = new Date(2026, 10, 30, 15, 0, 0).getTime();
const DAY = 86_400_000;

function entry(overrides: Partial<CallHistoryEntry>): CallHistoryEntry {
  return {
    id: 'h-1',
    accountId: 'acct-1',
    direction: 'outbound',
    remoteUri: 'sip:1002@pbx.example.com',
    hasVideo: false,
    startedAt: NOW - 60_000,
    durationSec: 65,
    missed: false,
    ...overrides,
  };
}

const answered = entry({
  id: 'h-1',
  remoteDisplayName: 'Reception',
  hasVideo: true,
});
const missed = entry({
  id: 'h-2',
  direction: 'inbound',
  remoteUri: 'sip:2000@pbx.example.com',
  durationSec: 0,
  missed: true,
  startedAt: NOW - 2 * DAY,
});
const unanswered = entry({
  id: 'h-3',
  durationSec: 0,
  startedAt: NOW - 30 * DAY,
});
const dropped = entry({
  id: 'h-4',
  direction: 'inbound',
  remoteUri: 'sips:3000@pbx.example.com;transport=tls',
  durationSec: 0,
});

const seed = (entries: CallHistoryEntry[]) =>
  act(() => {
    useHistoryStore.setState({ entries });
  });

const stored = () => useHistoryStore.getState().entries;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
  useHistoryStore.setState({ entries: [] });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('the list', () => {
  it('says what will appear here when there is nothing yet', () => {
    const root = render();
    expect(hasText(root, 'Recents')).toBe(true);
    expect(hasText(root, 'Call history')).toBe(true);
    expect(hasText(root, 'No calls yet')).toBe(true);
    expect(
      hasText(root, 'Calls you make and receive will be listed here.'),
    ).toBe(true);
    expect(byLabel(root, 'Clear call history')).toBeUndefined();
  });

  it('says who each call was with, which way it went and how it ended', () => {
    seed([answered, unanswered, dropped]);
    const root = render();
    expect(rows(root)).toEqual([
      'Reception | Outgoing video - 1:05',
      '1002 | Outgoing - No answer',
      '3000 | Incoming - Not connected',
    ]);
  });

  it('still reads a missed call as Missed after Recents has been opened', async () => {
    seed([missed]);
    const root = render();
    await act(async () => {});

    expect(rows(root)).toEqual(['2000 | Incoming - Missed']);
    expect(root.findByType(Row).props.tone).toBe('fault');
    expect(stored()[0].missed).toBe(true);
  });

  it('reads an inbound call the user declined as Declined, not Missed', async () => {
    const declined = entry({
      id: 'h-5',
      direction: 'inbound',
      remoteUri: 'sip:4000@pbx.example.com',
      durationSec: 0,
      missed: false,
      endReason: 'rejected',
    });
    seed([declined]);
    const root = render();
    await act(async () => {});

    expect(rows(root)).toEqual(['4000 | Incoming - Declined']);
    expect(root.findByType(Row).props.tone).toBe('warn');
    expect(texts(root).some(text => text.endsWith('missed'))).toBe(false);
  });

  it('colours each call by how it went', () => {
    seed([answered, unanswered]);
    const root = render();
    const tones = root.findAllByType(Row).map(row => row.props.tone);
    expect(tones).toEqual(['ok', 'warn']);
  });

  it('dates a call by the time today, the weekday this week, and the date before that', () => {
    seed([answered, missed, unanswered]);
    const root = render();
    const [today, thisWeek, older] = root
      .findAllByType(Row)
      .map(row => row.props.meta as string);

    const time = (at: number) =>
      new Date(at).toLocaleTimeString(undefined, {
        hour: '2-digit',
        minute: '2-digit',
      });
    expect(today).toBe(time(answered.startedAt));
    expect(thisWeek).toBe(
      `${new Date(missed.startedAt).toLocaleDateString(undefined, {
        weekday: 'short',
      })} ${time(missed.startedAt)}`,
    );
    expect(older).toBe(
      new Date(unanswered.startedAt).toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
      }),
    );
  });
});

describe('missed calls', () => {
  it('are marked seen once the list is opened', async () => {
    seed([missed, answered]);
    const root = render();
    await act(async () => {});
    expect(useHistoryStore.getState().missedCount()).toBe(0);
    expect(texts(root).some(text => text.endsWith('missed'))).toBe(false);
  });

  it('are counted when one arrives while the list is open', async () => {
    const root = render();
    const call: Call = {
      id: 'call-9',
      accountId: 'acct-1',
      direction: 'inbound',
      state: 'ended',
      remoteUri: 'sip:2000@pbx.example.com',
      hasVideo: false,
      muted: false,
      videoEnabled: false,
      speakerOn: false,
      createdAt: NOW,
    };
    await act(async () => {
      await useHistoryStore.getState().recordCall(call);
    });
    expect(hasText(root, '1 missed')).toBe(true);
    expect(rows(root)).toEqual(['2000 | Incoming - Missed']);
    expect(root.findByType(Row).props.tone).toBe('fault');
  });
});

describe('calling back', () => {
  it('calls the same address back, with video if the call had it, once', async () => {
    seed([answered]);
    const root = render();
    await tap(byText(root, 'Reception'));
    await tap(byText(root, 'Reception'));
    expect(controller.placeCall).toHaveBeenCalledTimes(1);
    expect(controller.placeCall).toHaveBeenCalledWith(
      'sip:1002@pbx.example.com',
      true,
    );
  });

  it('explains in its own dialog when the call cannot be placed', async () => {
    controller.placeCall.mockRejectedValueOnce(new Error('Not registered'));
    seed([unanswered]);
    const root = render();
    await tap(byText(root, '1002'));
    expect(hasText(root, 'Could not place call')).toBe(true);
    expect(hasText(root, 'Not registered')).toBe(true);
  });

  it('still explains a failure with no message', async () => {
    controller.placeCall.mockRejectedValueOnce('down');
    seed([unanswered]);
    const root = render();
    await tap(byText(root, '1002'));
    expect(hasText(root, 'Unknown error')).toBe(true);
  });
});

describe('removing history', () => {
  it('asks before removing one call, naming it', async () => {
    seed([answered, unanswered]);
    const root = render();
    await hold(byText(root, '1002', 'onLongPress'));
    expect(hasText(root, 'Remove from history')).toBe(true);
    expect(texts(root)).toContain('1002');

    await tap(byText(root, 'Remove'));
    expect(stored().map(item => item.id)).toEqual(['h-1']);
    expect(rows(root)).toEqual(['Reception | Outgoing video - 1:05']);
  });

  it('keeps the call when removal is cancelled', async () => {
    seed([answered]);
    const root = render();
    await hold(byText(root, 'Reception', 'onLongPress'));
    await tap(byText(root, 'Cancel'));
    expect(stored()).toHaveLength(1);
  });

  it('asks before clearing everything', async () => {
    seed([answered, unanswered]);
    const root = render();
    await tap(byLabel(root, 'Clear call history'));
    expect(hasText(root, 'Clear all history')).toBe(true);
    expect(hasText(root, 'This cannot be undone.')).toBe(true);

    await tap(byText(root, 'Clear'));
    expect(stored()).toEqual([]);
    expect(hasText(root, 'No calls yet')).toBe(true);
    expect(byLabel(root, 'Clear call history')).toBeUndefined();
  });

  it('keeps everything when clearing is cancelled', async () => {
    seed([answered, unanswered]);
    const root = render();
    await tap(byLabel(root, 'Clear call history'));
    await tap(byText(root, 'Cancel'));
    expect(stored()).toHaveLength(2);
  });
});
