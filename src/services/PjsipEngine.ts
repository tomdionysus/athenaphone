//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import { NativeEventEmitter, NativeModules, Platform } from 'react-native';

import type {
  PjsipAccountSettings,
  PjsipCall,
  PjsipDtmf,
  PjsipDtmfMethod,
  PjsipMediaStats,
  PjsipMessage,
  PjsipRegistration,
} from '../sip/pjsipTypes';

interface NativePjsipEngine {
  start(
    settings: PjsipAccountSettings,
    password: string,
    caPem: string | null,
  ): Promise<null>;
  stop(): Promise<null>;
  unregister(): Promise<null>;
  placeCall(target: string): Promise<number>;
  answer(id: number): Promise<null>;
  reject(id: number, statusCode: number): Promise<null>;
  hangup(id: number): Promise<null>;
  hangupAll(): Promise<null>;
  setHold(id: number, held: boolean): Promise<null>;
  setMuted(id: number, muted: boolean): Promise<null>;
  sendDtmf(id: number, digits: string, method: PjsipDtmfMethod): Promise<null>;
  call(id: number): Promise<string | null>;
  mediaStats(id: number): Promise<string | null>;
  setLogLevel(level: number): Promise<null>;
  setMessageTrace(on: boolean): Promise<null>;
  addListener(event: string): void;
  removeListeners(count: number): void;
}

interface Events {
  registration: PjsipRegistration;
  call: PjsipCall;
  dtmf: PjsipDtmf;
  message: PjsipMessage;
}

const native: NativePjsipEngine | undefined =
  Platform.OS === 'android' ? NativeModules.PjsipEngine : undefined;

let emitter: NativeEventEmitter | undefined;

function engine(): NativePjsipEngine {
  if (!native) {
    throw new Error('The PJSIP engine is not available on this platform');
  }
  return native;
}

/**
 * The PJSIP engine on Android (android/engine, native/android/engine_jni.cpp).
 * Every method resolves once the engine has taken the request; what follows
 * arrives as events. Not yet what the app calls through: CallController still
 * drives JsSIP until the engine replaces it.
 */
export const PjsipEngine = {
  available(): boolean {
    return native !== undefined;
  },

  start(
    settings: PjsipAccountSettings,
    password: string,
    caPem: string | null = null,
  ): Promise<void> {
    return engine()
      .start(settings, password, caPem)
      .then(() => undefined);
  },
  stop: () =>
    engine()
      .stop()
      .then(() => undefined),
  unregister: () =>
    engine()
      .unregister()
      .then(() => undefined),
  placeCall: (target: string) => engine().placeCall(target),
  answer: (id: number) =>
    engine()
      .answer(id)
      .then(() => undefined),
  /** Decline an incoming call: 486 Busy Here unless told otherwise. */
  reject: (id: number, statusCode = 486) =>
    engine()
      .reject(id, statusCode)
      .then(() => undefined),
  hangup: (id: number) =>
    engine()
      .hangup(id)
      .then(() => undefined),
  hangupAll: () =>
    engine()
      .hangupAll()
      .then(() => undefined),
  setHold: (id: number, held: boolean) =>
    engine()
      .setHold(id, held)
      .then(() => undefined),
  setMuted: (id: number, muted: boolean) =>
    engine()
      .setMuted(id, muted)
      .then(() => undefined),
  sendDtmf: (
    id: number,
    digits: string,
    method: PjsipDtmfMethod = 'automatic',
  ) =>
    engine()
      .sendDtmf(id, digits, method)
      .then(() => undefined),
  /** 4 logs every SIP message to logcat (AthenaPhoneSip); 1 only errors. */
  setLogLevel: (level: number) =>
    engine()
      .setLogLevel(level)
      .then(() => undefined),
  /** Every SIP message as a `message` event while on. */
  setMessageTrace: (on: boolean) =>
    engine()
      .setMessageTrace(on)
      .then(() => undefined),
  /** A call's state now, or undefined once the engine has let it go. */
  async call(id: number): Promise<PjsipCall | undefined> {
    const json = await engine().call(id);
    return json ? (JSON.parse(json) as PjsipCall) : undefined;
  },

  /** A call's media counters; zeros once the call has no media. */
  async mediaStats(id: number): Promise<PjsipMediaStats> {
    const json = await engine().mediaStats(id);
    return json
      ? (JSON.parse(json) as PjsipMediaStats)
      : {
          packetsSent: 0,
          packetsReceived: 0,
          packetsLost: 0,
          jitterMs: 0,
          codec: '',
          publishedAddress: '',
        };
  },

  /** Listen for an engine event; returns the function that stops listening. */
  on<E extends keyof Events>(
    event: E,
    listener: (payload: Events[E]) => void,
  ): () => void {
    emitter ??= new NativeEventEmitter(engine() as never);
    const subscription = emitter.addListener(`PjsipEngine:${event}`, json =>
      listener(JSON.parse(String(json)) as Events[E]),
    );
    return () => subscription.remove();
  },
};
