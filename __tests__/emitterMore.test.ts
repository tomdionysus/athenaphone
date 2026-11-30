//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The typed emitter beyond emitter.test.ts: emitting with no listeners is a
 * no-op, events are kept apart, a once listener can be cancelled before it
 * fires, and removeAllListeners silences everything.
 */

import { TypedEmitter } from '../src/utils/emitter';

interface Events {
  ping: { value: number };
  pong: undefined;
}

describe('TypedEmitter', () => {
  it('does nothing when an event has no listeners', () => {
    const emitter = new TypedEmitter<Events>();

    expect(() => emitter.emit('ping', { value: 1 })).not.toThrow();
    expect(() => emitter.off('ping', () => {})).not.toThrow();
  });

  it('delivers only to listeners of the emitted event', () => {
    const emitter = new TypedEmitter<Events>();
    const ping = jest.fn();
    const pong = jest.fn();
    emitter.on('ping', ping);
    emitter.on('pong', pong);

    emitter.emit('pong', undefined);

    expect(pong).toHaveBeenCalledTimes(1);
    expect(ping).not.toHaveBeenCalled();
  });

  it('lets a once listener be cancelled before it fires', () => {
    const emitter = new TypedEmitter<Events>();
    const listener = jest.fn();

    const cancel = emitter.once('ping', listener);
    cancel();
    emitter.emit('ping', { value: 1 });

    expect(listener).not.toHaveBeenCalled();
  });

  it('removes a listener by reference with off', () => {
    const emitter = new TypedEmitter<Events>();
    const kept = jest.fn();
    const removed = jest.fn();
    emitter.on('ping', kept);
    emitter.on('ping', removed);

    emitter.off('ping', removed);
    emitter.emit('ping', { value: 2 });

    expect(kept).toHaveBeenCalledWith({ value: 2 });
    expect(removed).not.toHaveBeenCalled();
  });

  it('silences every event after removeAllListeners, and accepts new ones', () => {
    const emitter = new TypedEmitter<Events>();
    const ping = jest.fn();
    const pong = jest.fn();
    emitter.on('ping', ping);
    emitter.on('pong', pong);

    emitter.removeAllListeners();
    emitter.emit('ping', { value: 1 });
    emitter.emit('pong', undefined);

    expect(ping).not.toHaveBeenCalled();
    expect(pong).not.toHaveBeenCalled();

    emitter.on('ping', ping);
    emitter.emit('ping', { value: 3 });
    expect(ping).toHaveBeenCalledWith({ value: 3 });
  });

  it('names the event when a listener throws', () => {
    const emitter = new TypedEmitter<Events>();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('listener blew up');
    emitter.on('pong', () => {
      throw failure;
    });

    emitter.emit('pong', undefined);

    expect(error).toHaveBeenCalledWith(
      '[emitter] listener for "pong" threw',
      failure,
    );
    error.mockRestore();
  });
});
