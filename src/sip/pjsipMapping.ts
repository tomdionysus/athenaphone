//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The app's terms in the PJSIP engine's, and back: an account as the engine's
 * settings, and what the engine reports as the app's `Call` and
 * `RegistrationStatus`. Pure, so `PjsipClient` stays a thin adapter.
 *
 * End reasons follow the grouping the JsSIP engine reports (JsSIP's causes by
 * status code), so a call reads the same in history whichever engine placed
 * it.
 */

import type {
  Call,
  CallEndReason,
  CallState,
  DtmfMode,
  IceServerConfig,
  RegistrationStatus,
  SipAccount,
} from '../types';
import type {
  PjsipAccountSettings,
  PjsipCall,
  PjsipDtmfMethod,
  PjsipMediaStats,
  PjsipRegistration,
} from './pjsipTypes';
import { bareUri } from '../utils/sipUri';
import { registrationHalt, type RegistrationHalt } from './registrationHalt';

/** The engine's settings for `account`, with the ICE servers to use. */
export function accountSettings(
  account: SipAccount,
  iceServers: IceServerConfig[] = account.iceServers,
): PjsipAccountSettings {
  const optional = (value: string | undefined) => value?.trim() || undefined;
  return {
    username: account.username,
    domain: account.domain,
    transport: account.transport,
    websocketUri:
      account.transport === 'ws' || account.transport === 'wss'
        ? optional(account.wsUri)
        : undefined,
    authorizationUser: optional(account.authorizationUser),
    displayName: optional(account.displayName),
    server: optional(account.server),
    port: account.port,
    outboundProxy: optional(account.outboundProxy),
    registerExpires: account.registerExpires,
    keepAliveInterval: account.keepAliveInterval,
    mediaEncryption: account.mediaEncryption ?? 'preferred',
    // The engine takes one URI per server; a WebRTC entry may list several
    // URIs for the same credentials.
    iceServers: iceServers.flatMap(server =>
      (Array.isArray(server.urls) ? server.urls : [server.urls]).map(urls => ({
        urls,
        username: server.username,
        credential: server.credential,
      })),
    ),
  };
}

/**
 * The far end of a call as the engine reports it, a name-addr such as
 * `"Alice" <sip:1001@example.com;transport=tcp>` or a bare URI.
 */
export function remoteParty(remote: string): {
  uri: string;
  displayName?: string;
} {
  const nameAddr = /^\s*(?:"((?:[^"\\]|\\.)*)"|([^<]*?))\s*<([^>]*)>/.exec(
    remote,
  );
  if (!nameAddr) {
    return { uri: bareUri(remote.trim()) };
  }
  const displayName = (nameAddr[1] ?? nameAddr[2] ?? '')
    .replace(/\\(.)/g, '$1')
    .trim();
  return { uri: bareUri(nameAddr[3]), displayName: displayName || undefined };
}

/** How the engine should send DTMF for the account's choice. */
export function dtmfMethod(mode: DtmfMode | undefined): PjsipDtmfMethod {
  switch (mode) {
    case 'rfc4733':
    case 'rfc2833':
      return 'rfc4733';
    case 'info':
      return 'info';
    default:
      // 'inband' is not offered by the engine; automatic picks RFC 4733
      // whenever the call negotiated telephone-event.
      return 'automatic';
  }
}

export function registrationStatus(
  reported: PjsipRegistration,
  previous: RegistrationStatus,
  now = Date.now(),
): RegistrationStatus {
  const status: RegistrationStatus = { state: reported.state };
  if (reported.statusCode) {
    status.statusCode = reported.statusCode;
  }
  if (reported.state === 'registered') {
    status.registeredAt = now;
  } else if (reported.state === 'failed') {
    const halt = haltFor(reported, now);
    status.reason = halt?.reason ?? (reported.reason || 'Registration failed');
    status.retryAt = halt?.retryAt;
    status.registeredAt = previous.registeredAt;
  }
  return status;
}

/**
 * A call's media in one trace line, the PJSIP counterpart of the JsSIP
 * engine's: whether packets leave, arrive and are lost, so a silent call
 * shows which way it stalled.
 */
export function mediaSummary(
  stats: PjsipMediaStats,
  encrypted: boolean,
): string {
  return (
    `${stats.codec || 'no codec'} ${encrypted ? 'srtp' : 'rtp'} ` +
    `out=${stats.packetsSent} in=${stats.packetsReceived} ` +
    `lost=${stats.packetsLost} jitter=${stats.jitterMs.toFixed(1)}ms ` +
    `at=${stats.publishedAddress || '?'}`
  );
}

/**
 * Whether a failed registration should stop the client registering, and
 * until when (registrationHalt.ts): the same rule the JsSIP engine follows.
 */
export function haltFor(
  reported: PjsipRegistration,
  now = Date.now(),
): RegistrationHalt | undefined {
  if (reported.state !== 'failed') {
    return undefined;
  }
  const retryAfter =
    reported.retryAfter !== undefined && reported.retryAfter >= 0
      ? String(reported.retryAfter)
      : undefined;
  return registrationHalt(reported.statusCode, retryAfter, now);
}

/**
 * The app's state for a call the engine reports. A call that ends without
 * having been answered has failed, as the JsSIP engine reports it.
 */
export function callState(reported: PjsipCall, answered: boolean): CallState {
  switch (reported.state) {
    case 'calling':
      return 'connecting';
    case 'early':
    case 'ringing':
      return 'ringing';
    case 'answering':
      return 'answering';
    case 'active':
      if (reported.localHold) {
        return 'held';
      }
      return reported.remoteHold ? 'remote-held' : 'active';
    case 'ended':
      return answered ? 'ended' : 'failed';
  }
}

/**
 * Why a call ended, from its final status and who ended it. The engine
 * reports 200 for a BYE after an answer, and its own 408 and 503 when a
 * request timed out or the transport failed.
 */
export function endReason(
  reported: PjsipCall,
  answered: boolean,
): CallEndReason {
  const code = reported.statusCode;
  if (answered) {
    if (code === 408 || code === 503) {
      return 'network-error';
    }
    return reported.endedLocally ? 'local-hangup' : 'remote-hangup';
  }
  switch (code) {
    case 486:
    case 600:
      return 'busy';
    case 403:
    case 603:
      return 'rejected';
    case 487:
      return 'cancelled';
    case 404:
    case 604:
    case 410:
    case 430:
    case 480:
      return 'unavailable';
    case 408:
      return 'no-answer';
    case 503:
      return 'network-error';
    default:
      return 'error';
  }
}

/** The changes to `call` that the engine's report brings. */
export function callChanges(
  call: Call,
  reported: PjsipCall,
  now = Date.now(),
): Partial<Call> {
  const answered = call.answeredAt !== undefined;
  const changes: Partial<Call> = {
    state: callState(reported, answered),
    muted: reported.muted,
    // Ringing, a video offer makes it a video call until answered; then
    // whether video was agreed.
    hasVideo:
      reported.video || (reported.state === 'ringing' && reported.videoOffered),
    videoEnabled: reported.videoSending,
  };
  if (reported.state === 'active' && !answered) {
    changes.answeredAt = now;
  }
  if (reported.state === 'ended') {
    const reason = endReason(reported, answered);
    changes.endedAt = now;
    changes.endReason = reason;
    changes.endedLocally =
      reported.endedLocally && reason !== 'error' && reason !== 'network-error';
    // Only a failure the far end sent; a local decline or cancel has none.
    if (!answered && !reported.endedLocally && reported.statusCode >= 300) {
      changes.endStatus = {
        code: reported.statusCode,
        phrase: reported.reason,
      };
    }
  }
  return changes;
}
