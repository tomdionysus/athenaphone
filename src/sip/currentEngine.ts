//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The one SIP engine the app runs. It is the JsSIP client until the PJSIP
 * engine passes everything the JsSIP one does; CallController may select the
 * PJSIP one at start, before either has been used, when the settings ask.
 */

import type { Engine } from './Engine';
import { sipClient } from './SipClient';

export let engine: Engine = sipClient;

/** Run `next` from now on. Only before the engine has started anything. */
export function selectEngine(next: Engine): void {
  engine = next;
}
