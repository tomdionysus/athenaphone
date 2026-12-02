//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

// Proves the JavaScript face of the Android PJSIP module: each request goes
// to the module with the defaults the engine documents (486 to decline,
// automatic DTMF, no CA), resolves to nothing or to what the engine returned,
// events arrive parsed and stop when unsubscribed, and on a platform without
// the module every request fails plainly instead of reaching undefined.

import type { PjsipBinding } from '../src/sip/PjsipClient';
import type { PjsipCall, PjsipRegistration } from '../src/sip/pjsipTypes';

type Engine = typeof import('../src/services/PjsipEngine').PjsipEngine;

// The Android module is what the app gives PjsipClient.
type IsBinding = Engine extends PjsipBinding ? true : never;
export const isBinding: IsBinding = true;

function native() {
  const done = () => jest.fn().mockResolvedValue(null);
  return {
    start: done(),
    stop: done(),
    unregister: done(),
    placeCall: jest.fn().mockResolvedValue(7),
    answer: done(),
    addVideo: done(),
    setVideoSending: done(),
    switchCamera: done(),
    reject: done(),
    hangup: done(),
    hangupAll: done(),
    setHold: done(),
    setMuted: done(),
    sendDtmf: done(),
    call: jest.fn().mockResolvedValue(null),
    mediaStats: jest.fn().mockResolvedValue(null),
    setLogLevel: done(),
    setMessageTrace: done(),
    addListener: jest.fn(),
    removeListeners: jest.fn(),
  };
}

function load(os: 'android' | 'ios') {
  let engine: Engine | undefined;
  let module: ReturnType<typeof native> | undefined;
  let emit: ((event: string, payload: string) => void) | undefined;
  jest.isolateModules(() => {
    const ReactNative = require('react-native');
    jest.replaceProperty(ReactNative.Platform, 'OS', os);
    module = native();
    ReactNative.NativeModules.PjsipEngine = module;
    emit = (event, payload) =>
      ReactNative.DeviceEventEmitter.emit(event, payload);
    engine = require('../src/services/PjsipEngine').PjsipEngine;
  });
  return { engine: engine!, module: module!, emit: emit! };
}

const call: PjsipCall = {
  id: 7,
  direction: 'outbound',
  state: 'active',
  remote: '<sip:100@example.com>',
  statusCode: 200,
  reason: 'OK',
  localHold: false,
  remoteHold: false,
  muted: false,
  endedLocally: false,
  encrypted: true,
  videoOffered: false,
  video: false,
  videoSending: false,
};

describe('PjsipEngine on Android', () => {
  it('is available', () => {
    expect(load('android').engine.available()).toBe(true);
  });

  it('starts an account with no CA unless one is given', async () => {
    const { engine, module } = load('android');
    const settings = {
      username: '1001',
      domain: 'example.com',
      transport: 'tls' as const,
    };
    await expect(engine.start(settings, 'secret')).resolves.toBeUndefined();
    expect(module.start).toHaveBeenLastCalledWith(settings, 'secret', null);
    await engine.start(settings, 'secret', 'PEM');
    expect(module.start).toHaveBeenLastCalledWith(settings, 'secret', 'PEM');
  });

  it('passes each request through and resolves to nothing', async () => {
    const { engine, module } = load('android');
    await expect(engine.stop()).resolves.toBeUndefined();
    await expect(engine.unregister()).resolves.toBeUndefined();
    await expect(engine.answer(7)).resolves.toBeUndefined();
    await expect(engine.hangup(7)).resolves.toBeUndefined();
    await expect(engine.hangupAll()).resolves.toBeUndefined();
    await expect(engine.setHold(7, true)).resolves.toBeUndefined();
    await expect(engine.setMuted(7, false)).resolves.toBeUndefined();
    await expect(engine.setLogLevel(4)).resolves.toBeUndefined();
    expect(module.setLogLevel).toHaveBeenCalledWith(4);
    await expect(engine.setMessageTrace(true)).resolves.toBeUndefined();
    expect(module.setMessageTrace).toHaveBeenCalledWith(true);
    expect(module.stop).toHaveBeenCalled();
    expect(module.unregister).toHaveBeenCalled();
    expect(module.answer).toHaveBeenCalledWith(7, false);
    expect(module.hangup).toHaveBeenCalledWith(7);
    expect(module.hangupAll).toHaveBeenCalled();
    expect(module.setHold).toHaveBeenCalledWith(7, true);
    expect(module.setMuted).toHaveBeenCalledWith(7, false);
  });

  it('returns the id of a placed call', async () => {
    const { engine, module } = load('android');
    await expect(engine.placeCall('100')).resolves.toBe(7);
    expect(module.placeCall).toHaveBeenCalledWith('100', false);
    await engine.placeCall('100', true);
    expect(module.placeCall).toHaveBeenLastCalledWith('100', true);
  });

  it('passes video requests through', async () => {
    const { engine, module } = load('android');
    await expect(engine.answer(7, true)).resolves.toBeUndefined();
    expect(module.answer).toHaveBeenLastCalledWith(7, true);
    await expect(engine.addVideo(7)).resolves.toBeUndefined();
    expect(module.addVideo).toHaveBeenCalledWith(7);
    await expect(engine.setVideoSending(7, false)).resolves.toBeUndefined();
    expect(module.setVideoSending).toHaveBeenCalledWith(7, false);
    await expect(engine.switchCamera(7)).resolves.toBeUndefined();
    expect(module.switchCamera).toHaveBeenCalledWith(7);
  });

  it('declines with 486 Busy Here unless given a code (RFC 3261 21.4.24)', async () => {
    const { engine, module } = load('android');
    await engine.reject(7);
    expect(module.reject).toHaveBeenLastCalledWith(7, 486);
    await engine.reject(7, 603);
    expect(module.reject).toHaveBeenLastCalledWith(7, 603);
  });

  it('sends DTMF the automatic way unless told otherwise', async () => {
    const { engine, module } = load('android');
    await engine.sendDtmf(7, '12#');
    expect(module.sendDtmf).toHaveBeenLastCalledWith(7, '12#', 'automatic');
    await engine.sendDtmf(7, '5', 'info');
    expect(module.sendDtmf).toHaveBeenLastCalledWith(7, '5', 'info');
  });

  it("reads a call's state, and nothing once the engine has let it go", async () => {
    const { engine, module } = load('android');
    module.call.mockResolvedValueOnce(JSON.stringify(call));
    await expect(engine.call(7)).resolves.toEqual(call);
    await expect(engine.call(8)).resolves.toBeUndefined();
  });

  it("reads a call's media counters, and zeros when it has no media", async () => {
    const { engine, module } = load('android');
    const stats = {
      packetsSent: 10,
      packetsReceived: 9,
      packetsLost: 1,
      jitterMs: 2.5,
      codec: 'opus/48000',
      publishedAddress: '192.0.2.7:4000',
    };
    module.mediaStats.mockResolvedValueOnce(JSON.stringify(stats));
    await expect(engine.mediaStats(7)).resolves.toEqual(stats);
    expect(module.mediaStats).toHaveBeenCalledWith(7, false);
    module.mediaStats.mockResolvedValueOnce(JSON.stringify(stats));
    await engine.mediaStats(7, 'video');
    expect(module.mediaStats).toHaveBeenLastCalledWith(7, true);
    await expect(engine.mediaStats(8)).resolves.toMatchObject({
      packetsSent: 0,
      packetsReceived: 0,
      codec: '',
    });
  });

  it('passes a rejection from the engine on', async () => {
    const { engine, module } = load('android');
    module.placeCall.mockRejectedValueOnce(new Error('not registered'));
    await expect(engine.placeCall('100')).rejects.toThrow('not registered');
  });

  it('delivers events parsed, and stops when unsubscribed', () => {
    const { engine, emit } = load('android');
    const registrations: PjsipRegistration[] = [];
    const calls: PjsipCall[] = [];
    const tones: string[] = [];
    const stop = engine.on('registration', r => registrations.push(r));
    engine.on('call', c => calls.push(c));
    engine.on('dtmf', d => tones.push(d.tone));
    const messages: string[] = [];
    engine.on('message', m => messages.push(m.text));

    const registered = { state: 'registered', statusCode: 200, reason: 'OK' };
    emit('PjsipEngine:registration', JSON.stringify(registered));
    emit('PjsipEngine:call', JSON.stringify(call));
    emit('PjsipEngine:dtmf', JSON.stringify({ callId: 7, tone: '5' }));
    emit(
      'PjsipEngine:message',
      JSON.stringify({
        direction: 'sent',
        transport: 'TLS',
        text: 'OPTIONS sip:a SIP/2.0\r\n\r\n',
      }),
    );
    stop();
    emit('PjsipEngine:registration', JSON.stringify(registered));

    expect(registrations).toEqual([registered]);
    expect(calls).toEqual([call]);
    expect(tones).toEqual(['5']);
    expect(messages).toEqual(['OPTIONS sip:a SIP/2.0\r\n\r\n']);
  });
});

describe('PjsipEngine where there is no module', () => {
  it('is unavailable, and refuses requests plainly', () => {
    const { engine } = load('ios');
    expect(engine.available()).toBe(false);
    expect(() => engine.placeCall('100')).toThrow(
      'The PJSIP engine is not available on this platform',
    );
    expect(() => engine.on('call', () => {})).toThrow(/not available/);
  });
});
