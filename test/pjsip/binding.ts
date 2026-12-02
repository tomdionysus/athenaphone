//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The Node build of the engine dressed as the binding PjsipClient takes, so
 * the live suites run the app's own PjsipClient as the Android module does.
 * The addon's calls are synchronous and throw; the module's resolve or
 * reject, so each call here becomes a promise of the same.
 */

import type { PjsipBinding } from '../../src/sip/PjsipClient';
import type {
  PjsipCall,
  PjsipDtmf,
  PjsipMessage,
  PjsipRegistration,
} from '../../src/sip/pjsipTypes';
import { engineConstructor, type PjsipEngine } from './engine';

type Events = {
  registration: PjsipRegistration;
  call: PjsipCall;
  dtmf: PjsipDtmf;
  message: PjsipMessage;
};

export interface NodeBinding extends PjsipBinding {
  /** Release the engine; nothing may be called on it afterwards. */
  close(): void;
}

/** A binding to a fresh engine, or undefined when the addon is not built. */
export function nodeBinding(): NodeBinding | undefined {
  const Engine = engineConstructor();
  if (!Engine) return undefined;

  const listeners: { [K in keyof Events]: Set<(e: Events[K]) => void> } = {
    registration: new Set(),
    call: new Set(),
    dtmf: new Set(),
    message: new Set(),
  };
  const emit = <K extends keyof Events>(event: K, payload: Events[K]) => {
    for (const listener of [...listeners[event]]) listener(payload);
  };

  const engine: PjsipEngine = new Engine(
    {
      onRegistration: r => emit('registration', r),
      onCall: c => emit('call', c),
      onDtmf: d => emit('dtmf', d),
      onMessage: m => emit('message', m),
    },
    {
      logLevel: Number(process.env.ENGINE_TEST_LOG ?? 0),
      nullAudio: true,
      nullVideo: true,
    },
  );

  const run = <T>(action: () => T): Promise<T> => {
    try {
      return Promise.resolve(action());
    } catch (error) {
      return Promise.reject(error);
    }
  };

  return {
    start: (settings, password, caPem) =>
      run(() => engine.start(settings, password, caPem)),
    stop: () => run(() => engine.stop()),
    unregister: () => run(() => engine.unregister()),
    placeCall: (target, video) => run(() => engine.placeCall(target, video)),
    answer: (id, video) => run(() => engine.answer(id, video)),
    addVideo: id => run(() => engine.addVideo(id)),
    setVideoSending: (id, sending) =>
      run(() => engine.setVideoSending(id, sending)),
    switchCamera: id => run(() => engine.switchCamera(id)),
    reject: (id, statusCode) => run(() => engine.reject(id, statusCode)),
    hangup: id => run(() => engine.hangup(id)),
    hangupAll: () => run(() => engine.hangupAll()),
    setHold: (id, held) => run(() => engine.setHold(id, held)),
    setMuted: (id, muted) => run(() => engine.setMuted(id, muted)),
    sendDtmf: (id, digits, method) =>
      run(() => engine.sendDtmf(id, digits, method)),
    // The Node build takes its log level when it is made.
    setLogLevel: () => Promise.resolve(),
    setMessageTrace: on => run(() => engine.setMessageTrace(on)),
    mediaStats: id => run(() => engine.mediaStats(id)),
    on: ((event: keyof Events, listener: (e: never) => void) => {
      const set = listeners[event] as Set<(e: never) => void>;
      set.add(listener);
      return () => set.delete(listener);
    }) as PjsipBinding['on'],
    close: () => engine.close(),
  };
}
