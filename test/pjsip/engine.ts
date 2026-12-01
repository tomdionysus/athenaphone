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

export interface PjsipRegistration {
  state: 'unregistered' | 'registering' | 'registered' | 'failed';
  statusCode: number;
  reason: string;
}

export interface PjsipCall {
  id: number;
  direction: 'outbound' | 'inbound';
  state: 'calling' | 'early' | 'ringing' | 'answering' | 'active' | 'ended';
  remote: string;
  statusCode: number;
  reason: string;
  localHold: boolean;
  remoteHold: boolean;
  muted: boolean;
  endedLocally: boolean;
  encrypted: boolean;
}

export interface PjsipMediaStats {
  packetsSent: number;
  packetsReceived: number;
  codec: string;
  publishedAddress: string;
}

export interface PjsipAccountSettings {
  username: string;
  domain: string;
  transport: 'udp' | 'tcp' | 'tls' | 'ws' | 'wss';
  server?: string;
  port?: number;
  registerExpires?: number;
  mediaEncryption?: 'required' | 'preferred' | 'off';
  iceServers?: { urls: string; username?: string; credential?: string }[];
}

export interface PjsipEngine {
  start(
    settings: PjsipAccountSettings,
    password: string,
    caPem: string | null,
  ): void;
  stop(): void;
  unregister(): void;
  close(): void;
  placeCall(target: string): number;
  answer(id: number): void;
  reject(id: number, statusCode?: number): void;
  hangup(id: number): void;
  hangupAll(): void;
  setHold(id: number, held: boolean): void;
  setMuted(id: number, muted: boolean): void;
  sendDtmf(
    id: number,
    digits: string,
    method?: 'automatic' | 'rfc4733' | 'info',
  ): void;
  call(id: number): PjsipCall | undefined;
  mediaStats(id: number): PjsipMediaStats;
  registration(): PjsipRegistration;
}

export interface PjsipListener {
  onRegistration(registration: PjsipRegistration): void;
  onCall(call: PjsipCall): void;
  onDtmf(dtmf: { callId: number; tone: string }): void;
}

type EngineConstructor = new (
  listener: PjsipListener,
  options: { logLevel?: number; nullAudio?: boolean },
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
  const engine = new Engine(
    {
      onRegistration: r => registrations.push(r),
      onCall: c => calls.push(c),
      onDtmf: d => dtmf.push(d),
    },
    { logLevel: Number(process.env.ENGINE_TEST_LOG ?? 0), nullAudio: true },
  );
  return { engine, registrations, calls, dtmf };
}
