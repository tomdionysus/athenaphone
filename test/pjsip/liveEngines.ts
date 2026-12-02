//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The engines the live suites run each test on: JsSIP's SipClient, which the
 * app ships until PJSIP replaces it, and PjsipClient on the Node build of the
 * PJSIP engine. PJSIP is skipped with a warning when build/native/engine.node
 * has not been built.
 *
 * A process holds one PJSIP engine with one account (pjsua is a singleton), so
 * a suite gets one PjsipClient for the whole file, as the app has one; a
 * second party on PJSIP runs in a child process (party.ts).
 */

import type { Engine } from '../../src/sip/Engine';
import { PjsipClient } from '../../src/sip/PjsipClient';
import { SipClient } from '../../src/sip/SipClient';
import { nodeBinding, type NodeBinding } from './binding';
import { engineConstructor } from './engine';

export type EngineName = 'JsSIP' | 'PJSIP';

export interface LiveEngine {
  name: EngineName;
  /** False when this engine cannot run here; its tests skip. */
  available: boolean;
  /**
   * A client for a test. JsSIP makes a new one each time; PJSIP hands out its
   * one client, which must have been stopped by the test before.
   */
  client(): Engine;
  /** Stop every client handed out; run after each test. */
  stopAll(): Promise<void>;
  /** Release the engine; run once after the file. */
  close(): void;
}

function jssip(): LiveEngine {
  const clients: SipClient[] = [];
  return {
    name: 'JsSIP',
    available: true,
    client() {
      const client = new SipClient();
      clients.push(client);
      return client;
    },
    async stopAll() {
      await Promise.all(clients.splice(0).map(client => client.stop()));
    },
    close() {},
  };
}

function pjsip(): LiveEngine {
  let binding: NodeBinding | undefined;
  let client: PjsipClient | undefined;
  return {
    name: 'PJSIP',
    available: engineConstructor() !== undefined,
    client() {
      if (!client) {
        binding = nodeBinding();
        if (!binding) {
          throw new Error('build/native/engine.node is not built');
        }
        client = new PjsipClient(binding);
      }
      client.removeAllListeners();
      return client;
    },
    async stopAll() {
      await client?.stop();
      client?.removeAllListeners();
    },
    close() {
      binding?.close();
      binding = undefined;
      client = undefined;
    },
  };
}

let warned = false;

/** Both engines, each with its own state, for one suite file. */
export function liveEngines(): LiveEngine[] {
  const engines = [jssip(), pjsip()];
  if (!engines[1].available && !warned) {
    warned = true;
    console.warn(
      '\n  build/native/engine.node is not built - the PJSIP half of the live suites is skipped. See test/pjsip/engine.ts.\n',
    );
  }
  return engines;
}
