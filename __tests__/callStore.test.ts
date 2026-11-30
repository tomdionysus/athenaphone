//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The live-call store: legs are kept newest last and ended legs removed;
 * ending one leg of two keeps the user on the call screen with the other;
 * a concluded call stays on screen until dismissed or a new call arrives;
 * and media streams are dropped with their leg.
 */

import type { MediaStream } from 'react-native-webrtc';

import {
  selectFocusedCall,
  selectHasActiveCall,
  selectShowCallScreen,
  useCallStore,
} from '../src/store/callStore';
import type { Call } from '../src/types';

function call(id: string, changes: Partial<Call> = {}): Call {
  return {
    id,
    accountId: 'a1',
    direction: 'outbound',
    state: 'connecting',
    remoteUri: '1002@pbx.example.com',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: 1_000,
    ...changes,
  };
}

const stream = (label: string) => ({ label } as unknown as MediaStream);
const state = () => useCallStore.getState();

beforeEach(() => {
  useCallStore.setState(useCallStore.getInitialState(), true);
});

describe('upsertCall', () => {
  it('adds a new leg and focuses it when nothing else is focused', () => {
    state().upsertCall(call('c1'));

    expect(state().calls.map(entry => entry.id)).toEqual(['c1']);
    expect(state().focusedCallId).toBe('c1');
    expect(selectHasActiveCall(state())).toBe(true);
    expect(selectFocusedCall(state())?.id).toBe('c1');
  });

  it('appends a second leg newest last without stealing focus', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));

    expect(state().calls.map(entry => entry.id)).toEqual(['c1', 'c2']);
    expect(state().focusedCallId).toBe('c1');
  });

  it('updates a known leg in place', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));
    state().upsertCall(call('c1', { state: 'active', answeredAt: 2_000 }));

    expect(state().calls.map(entry => entry.id)).toEqual(['c1', 'c2']);
    expect(state().calls[0]).toMatchObject({
      state: 'active',
      answeredAt: 2_000,
    });
  });

  it('clears a concluded call, since a new call replaces it on screen', () => {
    state().conclude(call('old', { state: 'failed', endReason: 'busy' }));
    expect(selectShowCallScreen(state())).toBe(true);

    state().upsertCall(call('c1'));

    expect(state().concluded).toBeUndefined();
  });
});

describe('removeCall', () => {
  it('falls back to the leg still up when the focused one ends', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));
    state().upsertCall(call('c3'));
    state().appendDtmf('5');

    state().removeCall('c1');

    expect(state().calls.map(entry => entry.id)).toEqual(['c2', 'c3']);
    expect(state().focusedCallId).toBe('c3');
    // Another leg is still up, so its keypad digits stay.
    expect(state().dtmfBuffer).toBe('5');
  });

  it('keeps focus where it is when an unfocused leg ends', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));

    state().removeCall('c2');

    expect(state().focusedCallId).toBe('c1');
  });

  it('clears focus and keypad digits when the last leg ends', () => {
    state().upsertCall(call('c1'));
    state().appendDtmf('1');

    state().removeCall('c1');

    expect(state().calls).toEqual([]);
    expect(state().focusedCallId).toBeUndefined();
    expect(state().dtmfBuffer).toBe('');
    expect(selectHasActiveCall(state())).toBe(false);
    expect(selectShowCallScreen(state())).toBe(false);
    expect(selectFocusedCall(state())).toBeUndefined();
  });

  it('drops the ended leg streams and keeps the others', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));
    state().setStreams('c1', { local: stream('l1'), remote: stream('r1') });
    state().setStreams('c2', { local: stream('l2'), remote: stream('r2') });

    state().removeCall('c1');

    expect(Object.keys(state().localStreams)).toEqual(['c2']);
    expect(Object.keys(state().remoteStreams)).toEqual(['c2']);
  });
});

describe('streams, focus and keypad', () => {
  it('sets the local and remote stream independently', () => {
    state().setStreams('c1', { local: stream('l1') });
    expect(state().localStreams).toEqual({ c1: stream('l1') });
    expect(state().remoteStreams).toEqual({});

    state().setStreams('c1', { remote: stream('r1') });
    expect(state().localStreams).toEqual({ c1: stream('l1') });
    expect(state().remoteStreams).toEqual({ c1: stream('r1') });
  });

  it('collects keypad digits and clears them', () => {
    state().appendDtmf('1');
    state().appendDtmf('#');
    expect(state().dtmfBuffer).toBe('1#');

    state().clearDtmf();
    expect(state().dtmfBuffer).toBe('');
  });

  it('switches focus between legs and starts the keypad afresh', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));
    state().appendDtmf('9');

    state().focusCall('c2');

    expect(selectFocusedCall(state())?.id).toBe('c2');
    expect(state().dtmfBuffer).toBe('');
  });

  it('shows the first leg when the focused id names no leg', () => {
    state().upsertCall(call('c1'));
    state().upsertCall(call('c2'));

    state().focusCall('gone');

    expect(selectFocusedCall(state())?.id).toBe('c1');
  });
});

describe('concluded calls', () => {
  it('keeps the call screen up until the outcome is dismissed', () => {
    const ended = call('c1', { state: 'failed', endReason: 'unavailable' });
    state().upsertCall(call('c1'));
    state().removeCall('c1');
    state().conclude(ended);

    expect(state().concluded).toEqual(ended);
    expect(selectShowCallScreen(state())).toBe(true);
    expect(selectHasActiveCall(state())).toBe(false);

    state().dismissConcluded();

    expect(state().concluded).toBeUndefined();
    expect(selectShowCallScreen(state())).toBe(false);
  });

  it('resets everything', () => {
    state().upsertCall(call('c1'));
    state().setStreams('c1', { local: stream('l1'), remote: stream('r1') });
    state().appendDtmf('2');
    state().conclude(call('c0'));

    state().reset();

    expect(state()).toMatchObject({
      calls: [],
      focusedCallId: undefined,
      localStreams: {},
      remoteStreams: {},
      dtmfBuffer: '',
      concluded: undefined,
    });
  });
});
