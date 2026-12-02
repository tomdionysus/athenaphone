//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * What the app needs from a SIP engine, and nothing about how one works.
 *
 * `CallController` drives an `Engine` and listens to its events; it never sees
 * JsSIP or PJSIP. The JsSIP implementation is `SipClient`; the PJSIP one
 * replaces it (TODO/pjsip-engine.md). JsSIP's video comes as
 * react-native-webrtc streams; PJSIP draws its own into PjsipVideoView.
 */

import type { MediaStream } from 'react-native-webrtc';

import type { Call, RegistrationStatus, SipAccount } from '../types';

export interface EngineEvents {
  'transport:state': { connected: boolean; attempts?: number; reason?: string };
  registration: RegistrationStatus;
  'call:new': Call;
  'call:update': Call;
  'call:ended': Call;
  'call:streams': {
    callId: string;
    local?: MediaStream;
    remote?: MediaStream;
  };
  'dtmf:received': { callId: string; tone: string };
  'message:received': { from: string; body: string };
  error: { message: string; cause?: unknown };
}

export interface PlaceCallOptions {
  video?: boolean;
  extraHeaders?: string[];
}

export interface Engine {
  on<K extends keyof EngineEvents>(
    event: K,
    listener: (payload: EngineEvents[K]) => void,
  ): () => void;
  off<K extends keyof EngineEvents>(
    event: K,
    listener: (payload: EngineEvents[K]) => void,
  ): void;
  removeAllListeners(): void;

  readonly currentAccount: SipAccount | undefined;
  readonly registrationStatus: RegistrationStatus;
  readonly calls: Call[];
  /**
   * True when the engine draws video into PjsipVideoView itself and has no
   * streams to hand out; false when video comes as streams.
   */
  readonly drawsVideo: boolean;
  isConnected(): boolean;

  /** Register `account`, replacing whatever was running. */
  start(account: SipAccount, password: string): Promise<void>;
  /** End every call, unregister and close the transport. */
  stop(): Promise<void>;
  register(): void;
  unregister(): void;
  refreshRegistration(): void;

  placeCall(target: string, options?: PlaceCallOptions): Promise<Call>;
  answerCall(callId: string, withVideo?: boolean): Promise<void>;
  rejectCall(callId: string, statusCode?: 486 | 603): void;
  hangup(callId: string): void;
  hangupAll(): void;
  setHold(callId: string, held: boolean): void;
  setMuted(callId: string, muted: boolean): void;
  setVideoEnabled(callId: string, enabled: boolean): void;
  switchCamera(callId: string): void;
  upgradeToVideo(callId: string): Promise<void>;
  sendDtmf(callId: string, tones: string): void;
  blindTransfer(callId: string, target: string): void;
  attendedTransfer(callId: string, consultCallId: string): void;

  getCall(callId: string): Call | undefined;
  getLocalStream(callId: string): MediaStream | undefined;
  getRemoteStream(callId: string): MediaStream | undefined;
}
