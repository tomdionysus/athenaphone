//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The `Engine` on PJSIP (native/engine). The engine does the SIP and the
 * media; this keeps the app's view of it: its call ids, its `Call` records
 * and its registration status, from the engine's reports (pjsipMapping.ts).
 *
 * It reaches the engine through a `PjsipBinding`, so it knows nothing of the
 * platform: the app gives it Android's module (src/services/PjsipEngine.ts).
 * Transfer is not in the engine yet; asked for, it reports an error instead
 * of doing half of it. Video is drawn by the engine into the app's
 * PjsipVideoView, so this engine has no media streams to hand out.
 */

import type {
  Call,
  IceServerConfig,
  RegistrationStatus,
  SipAccount,
} from '../types';
import { TypedEmitter } from '../utils/emitter';
import { uuidv4 } from '../utils/id';
import { bareUri, toSipUri } from '../utils/sipUri';
import { accountIceServers } from './ClientConfig';
import type { Engine, EngineEvents, PlaceCallOptions } from './Engine';
import {
  accountSettings,
  callChanges,
  dtmfMethod,
  haltFor,
  mediaSummary,
  registrationStatus,
  remoteParty,
} from './pjsipMapping';
import type {
  PjsipAccountSettings,
  PjsipCall,
  PjsipDtmf,
  PjsipDtmfMethod,
  PjsipMediaStats,
  PjsipMessage,
  PjsipRegistration,
} from './pjsipTypes';
import { sipTrace } from './SipTrace';

/** What PjsipClient needs of a binding to the engine. */
export interface PjsipBinding {
  start(
    settings: PjsipAccountSettings,
    password: string,
    caPem: string | null,
  ): Promise<void>;
  stop(): Promise<void>;
  unregister(): Promise<void>;
  placeCall(target: string, video: boolean): Promise<number>;
  answer(id: number, video: boolean): Promise<void>;
  addVideo(id: number): Promise<void>;
  setVideoSending(id: number, sending: boolean): Promise<void>;
  switchCamera(id: number): Promise<void>;
  reject(id: number, statusCode: number): Promise<void>;
  hangup(id: number): Promise<void>;
  hangupAll(): Promise<void>;
  setHold(id: number, held: boolean): Promise<void>;
  setMuted(id: number, muted: boolean): Promise<void>;
  sendDtmf(id: number, digits: string, method: PjsipDtmfMethod): Promise<void>;
  setLogLevel(level: number): Promise<void>;
  setMessageTrace(on: boolean): Promise<void>;
  mediaStats(id: number): Promise<PjsipMediaStats>;
  on(
    event: 'registration',
    listener: (r: PjsipRegistration) => void,
  ): () => void;
  on(event: 'call', listener: (c: PjsipCall) => void): () => void;
  on(event: 'dtmf', listener: (d: PjsipDtmf) => void): () => void;
  on(event: 'message', listener: (m: PjsipMessage) => void): () => void;
}

const NOT_YET = 'is not available on the PJSIP engine yet';

/** How often the trace logs a call's media, as the JsSIP engine does. */
const MEDIA_EVERY_MS = 2000;

export class PjsipClient extends TypedEmitter<EngineEvents> implements Engine {
  private account: SipAccount | undefined;
  private password = '';
  private registration: RegistrationStatus = { state: 'unregistered' };
  /** Live calls, by the app's id, and the engine's id for each. */
  private readonly live = new Map<
    string,
    { call: Call; engineId: number; encrypted?: boolean }
  >();
  private readonly byEngineId = new Map<number, string>();
  /**
   * Reports for an outbound call that arrived before placeCall() learned the
   * engine's id for it, applied once it has.
   */
  private readonly early = new Map<number, PjsipCall[]>();
  private listening = false;
  private tracing = false;
  /** Registering again once a Retry-After the server gave runs out. */
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Work held back until the last call ends, such as a halt. */
  private afterCalls: (() => void) | undefined;
  /** Logs each call's media while the trace is on. */
  private mediaTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly binding: PjsipBinding,
    // The engine takes its ICE servers when an account starts.
    private readonly iceServersFor: (
      account: SipAccount,
      password: string,
    ) => Promise<IceServerConfig[]> = accountIceServers,
  ) {
    super();
  }

  get currentAccount(): SipAccount | undefined {
    return this.account;
  }

  get registrationStatus(): RegistrationStatus {
    return this.registration;
  }

  get calls(): Call[] {
    return [...this.live.values()].map(entry => entry.call);
  }

  readonly drawsVideo = true;

  isConnected(): boolean {
    return this.registration.state === 'registered';
  }

  async start(account: SipAccount, password: string): Promise<void> {
    this.listen();
    this.clearRetry();
    this.afterCalls = undefined;
    this.account = account;
    this.password = password;
    this.setRegistration({ state: 'registering' });
    try {
      const iceServers = await this.iceServersFor(account, password);
      await this.binding.start(
        accountSettings(account, iceServers),
        password,
        account.tlsCaPem?.trim() || null,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setRegistration({ state: 'failed', reason: message });
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.clearRetry();
    this.afterCalls = undefined;
    if (!this.account) {
      return;
    }
    this.account = undefined;
    this.password = '';
    try {
      await this.binding.stop();
    } finally {
      // The engine reports each call's end as it lets it go; any it has not
      // by now ended with it.
      for (const { call } of [...this.live.values()]) {
        this.finish(call, {
          state: call.answeredAt === undefined ? 'failed' : 'ended',
          endedAt: Date.now(),
          endReason: 'local-hangup',
          endedLocally: true,
        });
      }
      this.setRegistration({ state: 'unregistered' });
    }
  }

  register(): void {
    if (this.account) {
      this.run(this.start(this.account, this.password));
    }
  }

  unregister(): void {
    this.run(this.binding.unregister());
  }

  refreshRegistration(): void {
    this.register();
  }

  async placeCall(
    target: string,
    options: PlaceCallOptions = {},
  ): Promise<Call> {
    const account = this.account;
    if (!account) {
      throw new Error('No SIP account is active');
    }
    const video = options.video === true;
    const uri = toSipUri(target, account.domain);
    const engineId = await this.binding.placeCall(uri, video);
    const call: Call = {
      id: uuidv4(),
      accountId: account.id,
      direction: 'outbound',
      state: 'connecting',
      remoteUri: bareUri(uri),
      hasVideo: video,
      muted: false,
      videoEnabled: video,
      speakerOn: false,
      createdAt: Date.now(),
    };
    this.track(call, engineId);
    this.emit('call:new', call);
    const reports = this.early.get(engineId) ?? [];
    this.early.delete(engineId);
    reports.forEach(report => this.onCall(report));
    return this.live.get(call.id)?.call ?? call;
  }

  async answerCall(callId: string, withVideo?: boolean): Promise<void> {
    const entry = this.require(callId);
    const video = withVideo ?? entry.call.hasVideo;
    this.patch(callId, { state: 'answering' });
    await this.binding.answer(entry.engineId, video);
  }

  rejectCall(callId: string, statusCode: 486 | 603 = 486): void {
    const entry = this.live.get(callId);
    if (entry) {
      this.run(this.binding.reject(entry.engineId, statusCode));
    }
  }

  hangup(callId: string): void {
    const entry = this.live.get(callId);
    if (entry) {
      this.run(this.binding.hangup(entry.engineId));
    }
  }

  hangupAll(): void {
    this.run(this.binding.hangupAll());
  }

  setHold(callId: string, held: boolean): void {
    this.run(this.binding.setHold(this.require(callId).engineId, held));
  }

  setMuted(callId: string, muted: boolean): void {
    this.run(this.binding.setMuted(this.require(callId).engineId, muted));
  }

  setVideoEnabled(callId: string, enabled: boolean): void {
    this.run(
      this.binding.setVideoSending(this.require(callId).engineId, enabled),
    );
  }

  switchCamera(callId: string): void {
    this.run(this.binding.switchCamera(this.require(callId).engineId));
  }

  /** Offers video on the call; the engine's reports say once it is up. */
  async upgradeToVideo(callId: string): Promise<void> {
    await this.binding.addVideo(this.require(callId).engineId);
  }

  sendDtmf(callId: string, tones: string): void {
    const engineId = this.require(callId).engineId;
    this.run(
      this.binding.sendDtmf(
        engineId,
        tones,
        dtmfMethod(this.account?.dtmfMode),
      ),
    );
  }

  blindTransfer(): void {
    this.emit('error', { message: `Transfer ${NOT_YET}` });
  }

  attendedTransfer(): void {
    this.emit('error', { message: `Transfer ${NOT_YET}` });
  }

  /**
   * The engine's SIP trace, kept where the JsSIP engine keeps its own: every
   * message goes to `sipTrace`, which redacts digest responses before it
   * stores or logs anything. PJSIP's own log stays below the level that
   * prints messages (4), since it would print them unredacted; while tracing
   * it says what the engine is doing (3), otherwise only errors (1).
   */
  setTrace(enabled: boolean): void {
    if (enabled !== this.tracing) {
      this.tracing = enabled;
      this.run(this.binding.setMessageTrace(enabled));
      this.run(this.binding.setLogLevel(enabled ? 3 : 1));
      if (this.mediaTimer !== undefined) {
        clearInterval(this.mediaTimer);
        this.mediaTimer = undefined;
      }
      if (enabled) {
        this.mediaTimer = setInterval(() => this.logMedia(), MEDIA_EVERY_MS);
      }
    }
  }

  /**
   * Each call with media up, in one line of the trace, as the JsSIP engine
   * logs its peer connections: the signalling says what was agreed, this
   * says whether audio then flowed, and which way it stopped.
   */
  private logMedia(): void {
    for (const { call, engineId, encrypted } of this.live.values()) {
      if (call.state !== 'active' && call.state !== 'held') {
        continue;
      }
      this.binding
        .mediaStats(engineId)
        .then(stats =>
          console.log(
            `[media] ${call.id.slice(0, 8)} ${mediaSummary(
              stats,
              encrypted === true,
            )}`,
          ),
        )
        .catch(() => undefined);
    }
  }

  getCall(callId: string): Call | undefined {
    return this.live.get(callId)?.call;
  }

  getLocalStream(): undefined {
    return undefined;
  }

  getRemoteStream(): undefined {
    return undefined;
  }

  // ------------------------------------------------------- engine reports

  private listen(): void {
    if (this.listening) {
      return;
    }
    this.listening = true;
    this.binding.on('registration', reported => {
      this.setRegistration(registrationStatus(reported, this.registration));
      this.emit('transport:state', {
        connected: reported.state === 'registered',
        reason: reported.state === 'failed' ? reported.reason : undefined,
      });
      const halt = haltFor(reported);
      if (halt) {
        this.halt(halt.retryAt);
      }
    });
    this.binding.on('call', reported => this.onCall(reported));
    this.binding.on('message', ({ direction, transport, text }) =>
      sipTrace.recordMessage(direction, transport, text),
    );
    this.binding.on('dtmf', ({ callId, tone }) => {
      const id = this.byEngineId.get(callId);
      if (id) {
        this.emit('dtmf:received', { callId: id, tone });
      }
    });
  }

  private onCall(reported: PjsipCall): void {
    const id = this.byEngineId.get(reported.id);
    if (id) {
      const entry = this.live.get(id)!;
      entry.encrypted = reported.encrypted;
      const changes = callChanges(entry.call, reported);
      if (reported.state === 'ended') {
        this.finish(entry.call, changes);
      } else {
        this.patch(id, changes);
      }
      return;
    }
    if (reported.direction === 'outbound') {
      // placeCall() has not heard the engine's id for it yet.
      this.early.set(reported.id, [
        ...(this.early.get(reported.id) ?? []),
        reported,
      ]);
      return;
    }
    if (reported.state === 'ended' || !this.account) {
      return;
    }
    const party = remoteParty(reported.remote);
    const call: Call = {
      id: uuidv4(),
      accountId: this.account.id,
      direction: 'inbound',
      state: 'ringing',
      remoteUri: party.uri,
      remoteDisplayName: party.displayName,
      hasVideo: reported.videoOffered,
      muted: false,
      videoEnabled: false,
      speakerOn: false,
      createdAt: Date.now(),
    };
    this.track(call, reported.id);
    this.emit('call:new', call);
  }

  /**
   * Stop registering after a failure more attempts would only repeat
   * (registrationHalt.ts): PJSIP would otherwise send the refused
   * credentials again every few minutes, until the server bans the address.
   * The engine drops the account, so it sends nothing more, and the failure
   * stays on show; registration starts again at `retryAt` when the server
   * gave one, or when the account is next edited or activated. A call in
   * progress is not cut off: the halt, and a retry, wait for it to end.
   */
  private halt(retryAt?: number): void {
    const account = this.account;
    this.clearRetry();
    this.whenNoCalls(() => this.run(this.binding.stop()));
    if (retryAt !== undefined && account) {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.whenNoCalls(() => {
          if (this.account === account) {
            this.register();
          }
        });
      }, Math.max(0, retryAt - Date.now()));
    }
  }

  /** Run `action` now if no call is up, otherwise once the last one ends. */
  private whenNoCalls(action: () => void): void {
    if (this.live.size === 0) {
      action();
    } else {
      this.afterCalls = action;
    }
  }

  private clearRetry(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }

  private track(call: Call, engineId: number): void {
    this.live.set(call.id, { call, engineId });
    this.byEngineId.set(engineId, call.id);
  }

  private patch(callId: string, changes: Partial<Call>): void {
    const entry = this.live.get(callId);
    if (!entry) {
      return;
    }
    entry.call = { ...entry.call, ...changes };
    this.emit('call:update', entry.call);
  }

  private finish(call: Call, changes: Partial<Call>): void {
    const entry = this.live.get(call.id);
    if (!entry) {
      return;
    }
    this.live.delete(call.id);
    this.byEngineId.delete(entry.engineId);
    this.emit('call:ended', { ...entry.call, ...changes });
    if (this.live.size === 0 && this.afterCalls) {
      const action = this.afterCalls;
      this.afterCalls = undefined;
      action();
    }
  }

  private setRegistration(status: RegistrationStatus): void {
    this.registration = status;
    this.emit('registration', status);
  }

  private require(callId: string): { call: Call; engineId: number } {
    const entry = this.live.get(callId);
    if (!entry) {
      throw new Error(`No call ${callId}`);
    }
    return entry;
  }

  /** A request the caller does not wait on: its failure is reported. */
  private run(request: Promise<unknown>): void {
    request.catch((cause: unknown) =>
      this.emit('error', {
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
    );
  }
}
