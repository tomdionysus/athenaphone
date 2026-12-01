//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The hook that binds a critical action (dial, answer, hang up, transfer) to
 * a control: one press does it exactly once, `busy` is true for exactly as
 * long as further presses are refused (in flight plus the cooldown), the
 * lock survives re-renders, and the newest action is the one that runs.
 */

import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';

import { useCriticalAction } from '../src/hooks/useCriticalAction';
import {
  DEFAULT_COOLDOWN_MS,
  type SingleFlightOptions,
} from '../src/utils/criticalAction';

type Action = (target: string) => Promise<unknown> | unknown;

let hook: { run: (target: string) => void; busy: boolean };

function Probe({
  action,
  options,
}: {
  action: Action;
  options?: SingleFlightOptions;
}) {
  hook = useCriticalAction(action, options);
  return null;
}

async function render(action: Action, options?: SingleFlightOptions) {
  let renderer!: ReactTestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = ReactTestRenderer.create(
      <Probe action={action} options={options} />,
    );
  });
  return renderer;
}

/** A pending action the test settles by hand. */
function deferred() {
  let settle: () => void = () => {};
  const action = jest.fn(
    (_target: string) => new Promise<void>(resolve => (settle = resolve)),
  );
  return { action, settle: () => settle() };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('useCriticalAction', () => {
  it('runs the action once with its arguments and is idle before', async () => {
    const action = jest.fn();
    await render(action);
    expect(hook.busy).toBe(false);

    await act(async () => hook.run('1002'));

    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith('1002');
  });

  it('is busy while in flight and through the cooldown, then idle', async () => {
    const { action, settle } = deferred();
    await render(action, { cooldownMs: 1000 });

    await act(async () => hook.run('1002'));
    expect(hook.busy).toBe(true);

    await act(async () => settle());
    expect(hook.busy).toBe(true);

    await act(async () => {
      jest.advanceTimersByTime(999);
    });
    expect(hook.busy).toBe(true);

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(hook.busy).toBe(false);
  });

  it('uses the default cooldown when none is given', async () => {
    await render(jest.fn());

    await act(async () => hook.run('1002'));
    await act(async () => {
      jest.advanceTimersByTime(DEFAULT_COOLDOWN_MS - 1);
    });
    expect(hook.busy).toBe(true);

    await act(async () => {
      jest.advanceTimersByTime(1);
    });
    expect(hook.busy).toBe(false);
  });

  it('ignores a second press in flight and in the cooldown, and reports it', async () => {
    const { action, settle } = deferred();
    const onIgnored = jest.fn();
    await render(action, { cooldownMs: 1000, onIgnored });

    await act(async () => hook.run('1002'));
    await act(async () => hook.run('1002'));
    await act(async () => settle());
    await act(async () => hook.run('1002'));

    expect(action).toHaveBeenCalledTimes(1);
    expect(onIgnored).toHaveBeenCalledTimes(2);

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    await act(async () => hook.run('1003'));
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('keeps the lock across a re-render with a new action, and runs the newest', async () => {
    const { action: first, settle } = deferred();
    const options = { cooldownMs: 1000 };
    const renderer = await render(first, options);

    await act(async () => hook.run('1002'));

    const second = jest.fn();
    await act(async () => {
      renderer.update(<Probe action={second} options={options} />);
    });
    await act(async () => hook.run('1002'));

    // Rebuilding the guard on render would let this through.
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    await act(async () => settle());
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    await act(async () => hook.run('1003'));

    expect(second).toHaveBeenCalledWith('1003');
    expect(first).toHaveBeenCalledTimes(1);
  });

  it('keeps the lock when the caller passes an inline onIgnored, and reports to the newest', async () => {
    const { action, settle } = deferred();
    const ignored = jest.fn();

    // The options object, and so onIgnored, is new on every render, as it
    // is for a screen that writes it inline.
    function InlineProbe({ tag }: { tag: string }) {
      hook = useCriticalAction(action, {
        cooldownMs: 1000,
        onIgnored: () => ignored(tag),
      });
      return null;
    }

    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await act(async () => {
      renderer = ReactTestRenderer.create(<InlineProbe tag="first" />);
    });

    // setBusy(true) re-renders with a new onIgnored.
    await act(async () => hook.run('1002'));
    await act(async () => {
      renderer.update(<InlineProbe tag="second" />);
    });
    await act(async () => hook.run('1002'));

    expect(action).toHaveBeenCalledTimes(1);
    expect(ignored).toHaveBeenCalledTimes(1);
    expect(ignored).toHaveBeenCalledWith('second');

    await act(async () => settle());
  });

  it('does not touch state for a press that lands after unmount', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const renderer = await render(jest.fn(), { cooldownMs: 1000 });
    const { run } = hook;

    await act(async () => {
      renderer.unmount();
    });
    await act(async () => run('1002'));
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('does not touch state after unmount when the cooldown ends', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const renderer = await render(jest.fn(), { cooldownMs: 1000 });
    await act(async () => hook.run('1002'));

    await act(async () => {
      renderer.unmount();
    });
    await act(async () => {
      jest.advanceTimersByTime(1000);
    });

    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
