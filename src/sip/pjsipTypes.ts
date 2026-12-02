//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * What the PJSIP engine (native/engine) takes and reports, the same through
 * every binding: Android's module (src/services/PjsipEngine.ts) and the Node
 * build the live suites drive (test/pjsip).
 */

export interface PjsipRegistration {
  state: 'unregistered' | 'registering' | 'registered' | 'failed';
  statusCode: number;
  reason: string;
  /** A failure's Retry-After in seconds; -1 (or absent) when it had none. */
  retryAfter?: number;
}

/** One SIP message as the engine sent or received it, while traced. */
export interface PjsipMessage {
  direction: 'sent' | 'received';
  transport: string;
  text: string;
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
  /** Inbound: the far end offered video. */
  videoOffered: boolean;
  /** A video stream is up. */
  video: boolean;
  /** Our camera is going out on it. */
  videoSending: boolean;
}

export interface PjsipDtmf {
  callId: number;
  tone: string;
}

export interface PjsipMediaStats {
  packetsSent: number;
  packetsReceived: number;
  /** Of those sent to us (RFC 3550 6.4.1). */
  packetsLost: number;
  /** The last interarrival jitter measured over what we received. */
  jitterMs: number;
  codec: string;
  publishedAddress: string;
}

export type PjsipMediaEncryption = 'required' | 'preferred' | 'off';

export type PjsipDtmfMethod = 'automatic' | 'rfc4733' | 'info';

export interface PjsipAccountSettings {
  username: string;
  domain: string;
  transport: 'udp' | 'tcp' | 'tls' | 'ws' | 'wss';
  /** ws:// or wss:// URI; required for the ws and wss transports. */
  websocketUri?: string;
  authorizationUser?: string;
  displayName?: string;
  server?: string;
  port?: number;
  outboundProxy?: string;
  registerExpires?: number;
  keepAliveInterval?: number;
  mediaEncryption?: PjsipMediaEncryption;
  iceServers?: { urls: string; username?: string; credential?: string }[];
}
