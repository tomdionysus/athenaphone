//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The in-app dialogs that replace React Native's `Alert`: requests queue
 * rather than overwrite, so a second alert is never swallowed; each dialog
 * resolves once it closes; and `confirm` is true only for the confirming
 * action.
 */

import { Dialog, useDialogStore } from '../src/store/dialogStore';

const state = () => useDialogStore.getState();
const front = () => state().queue[0];

beforeEach(() => {
  useDialogStore.setState(useDialogStore.getInitialState(), true);
});

describe('the queue', () => {
  it('queues requests in order with distinct ids', () => {
    state().push({ title: 'First', actions: [], resolve: () => {} });
    state().push({ title: 'Second', actions: [], resolve: () => {} });

    expect(state().queue.map(entry => entry.title)).toEqual([
      'First',
      'Second',
    ]);
    expect(state().queue[0].id).not.toBe(state().queue[1].id);
  });

  it('removes only the dismissed request and resolves it with the label', () => {
    const resolveFirst = jest.fn();
    const resolveSecond = jest.fn();
    state().push({ title: 'First', actions: [], resolve: resolveFirst });
    state().push({ title: 'Second', actions: [], resolve: resolveSecond });

    state().dismiss(front().id, 'OK');

    expect(resolveFirst).toHaveBeenCalledWith('OK');
    expect(resolveSecond).not.toHaveBeenCalled();
    expect(state().queue.map(entry => entry.title)).toEqual(['Second']);
  });

  it('ignores a dismiss for a request that is no longer queued', () => {
    state().push({ title: 'First', actions: [], resolve: () => {} });

    expect(() => state().dismiss('gone')).not.toThrow();
    expect(state().queue).toHaveLength(1);
  });
});

describe('Dialog', () => {
  it('alert shows one OK button and resolves when dismissed', async () => {
    const closed = Dialog.alert('Registration failed', '403 Forbidden');

    expect(front()).toMatchObject({
      title: 'Registration failed',
      message: '403 Forbidden',
      actions: [{ label: 'OK' }],
    });

    state().dismiss(front().id, 'OK');
    await expect(closed).resolves.toBeUndefined();
    expect(state().queue).toEqual([]);
  });

  it('does not swallow a second alert raised while the first is open', async () => {
    const first = Dialog.alert('One');
    const second = Dialog.alert('Two');

    state().dismiss(front().id, 'OK');
    await first;
    expect(front().title).toBe('Two');

    state().dismiss(front().id, 'OK');
    await expect(second).resolves.toBeUndefined();
  });

  it('confirm resolves true only for the confirming action', async () => {
    const yes = Dialog.confirm({ title: 'Delete account?' });
    expect(front().actions).toEqual([
      { label: 'Cancel', tone: 'cancel' },
      { label: 'Confirm', tone: 'default' },
    ]);
    state().dismiss(front().id, 'Confirm');
    await expect(yes).resolves.toBe(true);

    const no = Dialog.confirm({ title: 'Delete account?' });
    state().dismiss(front().id, 'Cancel');
    await expect(no).resolves.toBe(false);

    // Closed without choosing, e.g. by the back button.
    const dismissed = Dialog.confirm({ title: 'Delete account?' });
    state().dismiss(front().id);
    await expect(dismissed).resolves.toBe(false);
  });

  it('confirm uses the given labels and marks a destructive choice', async () => {
    const answer = Dialog.confirm({
      title: 'Delete account?',
      message: 'This cannot be undone.',
      confirmLabel: 'Delete',
      cancelLabel: 'Keep',
      destructive: true,
    });

    expect(front()).toMatchObject({
      message: 'This cannot be undone.',
      actions: [
        { label: 'Keep', tone: 'cancel' },
        { label: 'Delete', tone: 'danger' },
      ],
    });

    state().dismiss(front().id, 'Delete');
    await expect(answer).resolves.toBe(true);
  });

  it('actions offers the given choices plus Cancel and resolves on close', async () => {
    const onPress = jest.fn();
    const closed = Dialog.actions({
      title: '1002',
      actions: [{ label: 'Call', onPress }],
    });

    expect(front().actions).toEqual([
      { label: 'Call', onPress },
      { label: 'Cancel', tone: 'cancel' },
    ]);

    state().dismiss(front().id, 'Cancel');
    await expect(closed).resolves.toBeUndefined();
  });
});
