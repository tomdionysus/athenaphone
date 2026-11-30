//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The in-call timer: empty until the call is answered, so the screen shows
 * the call state instead; counting from the moment of answer, shown at once
 * rather than after a second at 0:00; ticking once a second; and stopping
 * its interval when the call goes away.
 */

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

import { useCallTimer } from '../src/hooks/useCallTimer';
import type { Call } from '../src/types';

const NOW = 1_700_000_000_000;

function call(changes: Partial<Call> = {}): Call {
  return {
    id: 'c1',
    accountId: 'a1',
    direction: 'outbound',
    state: 'active',
    remoteUri: '1002@pbx.example.com',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: NOW - 100_000,
    ...changes,
  };
}

let shown: string[] = [];

function Probe({ value }: { value: Call | undefined }) {
  shown.push(useCallTimer(value));
  return null;
}

const latest = () => shown[shown.length - 1];

async function render(value: Call | undefined) {
  let renderer!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = ReactTestRenderer.create(<Probe value={value} />);
  });
  return renderer;
}

beforeEach(() => {
  shown = [];
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});

afterEach(() => {
  jest.useRealTimers();
});

describe('useCallTimer', () => {
  it('shows nothing before the call is answered', async () => {
    await render(call({ state: 'ringing' }));

    expect(latest()).toBe('');

    const renders = shown.length;
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    // Nothing ticks before answer.
    expect(shown.length).toBe(renders);
  });

  it('shows nothing when there is no call', async () => {
    await render(undefined);

    expect(latest()).toBe('');
  });

  it('shows the time since answer immediately, not 0:00', async () => {
    await render(call({ answeredAt: NOW - 65_000 }));

    expect(latest()).toBe('1:05');
  });

  it('ticks once a second', async () => {
    await render(call({ answeredAt: NOW }));
    expect(latest()).toBe('0:00');

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(latest()).toBe('0:01');

    await act(async () => {
      jest.advanceTimersByTime(59_000);
    });
    expect(latest()).toBe('1:00');
  });

  it('shows hours on a long call', async () => {
    await render(call({ answeredAt: NOW - (3600 + 2 * 60 + 3) * 1000 }));

    expect(latest()).toBe('1:02:03');
  });

  it('starts counting when the call is answered', async () => {
    const renderer = await render(call({ state: 'ringing' }));
    expect(latest()).toBe('');

    await act(async () => {
      renderer.update(<Probe value={call({ answeredAt: NOW })} />);
    });
    expect(latest()).toBe('0:00');

    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(latest()).toBe('0:03');
  });

  it('clears and stops when the call goes away', async () => {
    const renderer = await render(call({ answeredAt: NOW - 5000 }));
    expect(latest()).toBe('0:05');

    await act(async () => {
      renderer.update(<Probe value={undefined} />);
    });
    expect(latest()).toBe('');

    const renders = shown.length;
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(shown.length).toBe(renders);
  });

  it('stops ticking on unmount', async () => {
    const clear = jest.spyOn(globalThis, 'clearInterval');
    const renderer = await render(call({ answeredAt: NOW }));
    const renders = shown.length;

    await act(async () => {
      renderer.unmount();
    });
    await act(async () => {
      jest.advanceTimersByTime(5000);
    });

    expect(clear).toHaveBeenCalled();
    expect(shown.length).toBe(renders);
    clear.mockRestore();
  });
});
