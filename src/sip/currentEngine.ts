//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The one SIP engine the app runs, chosen here and nowhere else. It is the
 * JsSIP client until the PJSIP engine passes everything the JsSIP one does.
 */

import type { Engine } from './Engine';
import { sipClient } from './SipClient';

export const engine: Engine = sipClient;
