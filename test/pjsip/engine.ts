//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import fs from 'node:fs';
import path from 'node:path';

/**
 * The PJSIP engine built for Node (native/node/engine_node.cpp), as the live
 * suites drive it. Built with
 *
 *   cmake -S native -B build/native -DENGINE_BUILD_NODE=ON
 *   cmake --build build/native --target engine_node
 *
 * ENGINE_NODE names another build of it.
 */

import type {
  PjsipAccountSettings,
  PjsipCall,
  PjsipDtmf,
  PjsipDtmfMethod,
  PjsipMediaStats,
  PjsipMessage,
  PjsipRegistration,
} from '../../src/sip/pjsipTypes';

export type { PjsipAccountSettings };

export interface PjsipEngine {
  start(
    settings: PjsipAccountSettings,
    password: string,
    caPem: string | null,
  ): void;
  stop(): void;
  unregister(): void;
  close(): void;
  placeCall(target: string, video?: boolean): number;
  answer(id: number, video?: boolean): void;
  reject(id: number, statusCode?: number): void;
  hangup(id: number): void;
  hangupAll(): void;
  setHold(id: number, held: boolean): void;
  setMuted(id: number, muted: boolean): void;
  sendDtmf(id: number, digits: string, method?: PjsipDtmfMethod): void;
  addVideo(id: number): void;
  setVideoSending(id: number, sending: boolean): void;
  switchCamera(id: number): void;
  call(id: number): PjsipCall | undefined;
  mediaStats(id: number, media?: 'audio' | 'video'): PjsipMediaStats;
  registration(): PjsipRegistration;
  setMessageTrace(on: boolean): void;
}

export interface PjsipListener {
  onRegistration(registration: PjsipRegistration): void;
  onCall(call: PjsipCall): void;
  onDtmf(dtmf: PjsipDtmf): void;
  onMessage?(message: PjsipMessage): void;
}

type EngineConstructor = new (
  listener: PjsipListener,
  options: { logLevel?: number; nullAudio?: boolean; nullVideo?: boolean },
) => PjsipEngine;

/** The Asterisk fixture (test/asterisk), as test:integration reaches it. */
export const FIXTURE_HOST = process.env.ATHENA_FIXTURE_HOST ?? '127.0.0.1';
export const FIXTURE_PASSWORD = 'athenaphone';

export function fixtureCaPem(): string | undefined {
  const file = path.join(__dirname, '..', 'asterisk', 'tls', 'ca.crt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
}

/** Resolve when `check` is true, or reject with `label` at the deadline. */
export function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = setInterval(() => {
      if (check()) {
        clearInterval(poll);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(poll);
        reject(
          new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`),
        );
      }
    }, 50);
  });
}

const ADDON =
  process.env.ENGINE_NODE ??
  path.resolve(__dirname, '..', '..', 'build', 'native', 'engine.node');

/** The engine constructor, or undefined when it has not been built. */
export function engineConstructor(): EngineConstructor | undefined {
  if (!fs.existsSync(ADDON)) return undefined;
  return (require(ADDON) as { Engine: EngineConstructor }).Engine;
}

/** An engine with every event it reports kept, for tests to wait on. */
export function recordingEngine(Engine: EngineConstructor) {
  const registrations: PjsipRegistration[] = [];
  const calls: PjsipCall[] = [];
  const dtmf: { callId: number; tone: string }[] = [];
  const messages: PjsipMessage[] = [];
  const engine = new Engine(
    {
      onRegistration: r => registrations.push(r),
      onCall: c => calls.push(c),
      onDtmf: d => dtmf.push(d),
      onMessage: m => messages.push(m),
    },
    {
      logLevel: Number(process.env.ENGINE_TEST_LOG ?? 0),
      nullAudio: true,
      nullVideo: true,
    },
  );
  return { engine, registrations, calls, dtmf, messages };
}
