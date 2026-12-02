//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

import { Platform } from 'react-native';

import { engine, selectEngine } from '../sip/currentEngine';
import { PjsipClient } from '../sip/PjsipClient';
import { sipClient } from '../sip/SipClient';
import { useAccountStore } from '../store/accountStore';
import { useCallStore } from '../store/callStore';
import { useHistoryStore } from '../store/historyStore';
import { useSettingsStore } from '../store/settingsStore';
import type { Call, SipAccount } from '../types';
import { shouldHoldOutcome, wasMissed } from '../utils/callOutcome';
import { AudioService } from './AudioService';
import { CallKeepService } from './CallKeepService';
import { CredentialStore } from './CredentialStore';
import { DtmfTone } from './DtmfTone';
import { PermissionsService } from './PermissionsService';
import { PjsipEngine } from './PjsipEngine';
import { RegistrationNotice } from './RegistrationNotice';

/**
 * The seam between the SIP engine and everything platform-shaped.
 *
 * The SIP engine (`Engine`) knows nothing about CallKit, audio routing or
 * persistence; the stores know nothing about SIP. This module is the only
 * place that knows about both, so call actions from the UI go through here
 * rather than touching the engine directly.
 */
class CallControllerImpl {
  private initialized = false;
  private unsubscribers: (() => void)[] = [];
  /** iOS defers audio to CallKit; this is the call waiting for that handshake. */
  private pendingAudioCallId?: string;
  /**
   * Set while an outbound call is being placed.
   *
   * Placing a call is asynchronous - permissions, then getUserMedia, then the
   * INVITE - and until the SIP session exists there is nothing in the store
   * to show a call is already under way. A second tap in that window starts a
   * genuinely separate call, which is how one press of the dial button ends up
   * with two channels and "1 other call on hold".
   */
  private placingCall = false;

  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    const pjsip =
      useSettingsStore.getState().pjsipEngine && PjsipEngine.available()
        ? new PjsipClient(PjsipEngine)
        : undefined;
    selectEngine(pjsip ?? sipClient);
    if (pjsip) {
      // The engine's trace follows the same setting as JsSIP's.
      pjsip.setTrace(useSettingsStore.getState().verboseSipLogging);
      this.unsubscribers.push(
        useSettingsStore.subscribe(state =>
          pjsip.setTrace(state.verboseSipLogging),
        ),
      );
    }

    if (useSettingsStore.getState().useSystemCallUi) {
      // The telecom permissions must be granted before CallKeep is set up.
      // Without them the first outbound call dies in a system service
      // callback with an uncatchable SecurityException, so refusing to enable
      // CallKeep at all is the safe outcome.
      const telecomGranted = await PermissionsService.requestForTelecom();
      if (telecomGranted) {
        await CallKeepService.setup();
      } else {
        console.warn(
          '[calls] telecom permissions denied; using the in-app call UI only',
        );
      }
    }
    this.bindSipEvents();
    this.bindCallKeepEvents();
  }

  // ------------------------------------------------------------- account

  /** Bring the active account online. Safe to call repeatedly. */
  async connectActiveAccount(): Promise<void> {
    const account = useAccountStore.getState().activeAccount();
    if (!account || !account.enabled) {
      await engine.stop();
      return;
    }
    await this.connect(account);
  }

  async connect(account: SipAccount): Promise<void> {
    const password = await CredentialStore.load(account.id);
    if (password === undefined) {
      useAccountStore.getState().setRegistration({
        state: 'failed',
        reason: 'No saved password for this account',
      });
      return;
    }
    await engine.start(account, password);
  }

  async disconnect(): Promise<void> {
    await engine.stop();
    useCallStore.getState().reset();
  }

  // ---------------------------------------------------------------- calls

  /**
   * Place a call. Throws if the microphone is denied, so the caller can show
   * a message rather than leaving a dead call on screen.
   */
  async placeCall(target: string, video?: boolean): Promise<Call> {
    if (this.placingCall) {
      throw new Error('A call is already being placed');
    }
    this.placingCall = true;

    try {
      const settings = useSettingsStore.getState();
      const wantsVideo = video ?? settings.preferVideo;

      const granted = await PermissionsService.requestForCall(wantsVideo);
      if (!granted) {
        throw new Error('Microphone permission is required to place a call');
      }

      const call = await engine.placeCall(target, { video: wantsVideo });
      CallKeepService.reportOutgoing(call);
      this.startAudio(call);
      return call;
    } finally {
      this.placingCall = false;
    }
  }

  async answerCall(callId: string, withVideo?: boolean): Promise<void> {
    const call = engine.getCall(callId);
    if (!call) {
      return;
    }
    const wantsVideo = withVideo ?? call.hasVideo;

    const granted = await PermissionsService.requestForCall(wantsVideo);
    if (!granted) {
      engine.rejectCall(callId);
      return;
    }

    AudioService.stopRingtone();
    await engine.answerCall(callId, wantsVideo);
    this.startAudio({ ...call, hasVideo: wantsVideo });
  }

  rejectCall(callId: string): void {
    AudioService.stopRingtone();
    engine.rejectCall(callId);
  }

  hangup(callId: string): void {
    engine.hangup(callId);
  }

  setMuted(callId: string, muted: boolean): void {
    engine.setMuted(callId, muted);
    AudioService.setMicrophoneMuted(muted);
    CallKeepService.syncMuted(callId, muted);
  }

  setHold(callId: string, held: boolean): void {
    engine.setHold(callId, held);
    CallKeepService.syncHold(callId, held);
  }

  setSpeaker(callId: string, on: boolean): void {
    AudioService.setSpeaker(on);
    const call = engine.getCall(callId);
    if (call) {
      useCallStore.getState().upsertCall({ ...call, speakerOn: on });
    }
  }

  /** Whether the engine draws video into PjsipVideoView, with no streams. */
  drawsVideo(): boolean {
    return engine.drawsVideo;
  }

  setVideoEnabled(callId: string, enabled: boolean): void {
    engine.setVideoEnabled(callId, enabled);
  }

  switchCamera(callId: string): void {
    engine.switchCamera(callId);
  }

  async upgradeToVideo(callId: string): Promise<void> {
    const granted = await PermissionsService.requestForCall(true);
    if (!granted) {
      throw new Error('Camera permission is required for video');
    }
    await engine.upgradeToVideo(callId);
    AudioService.start(true);
  }

  sendDtmf(callId: string, digit: string): void {
    if (useSettingsStore.getState().dialpadTones) {
      DtmfTone.play(digit, true);
    }
    engine.sendDtmf(callId, digit);
    useCallStore.getState().appendDtmf(digit);
  }

  blindTransfer(callId: string, target: string): void {
    engine.blindTransfer(callId, target);
  }

  attendedTransfer(callId: string, consultCallId: string): void {
    engine.attendedTransfer(callId, consultCallId);
  }

  /**
   * Put the current call on hold and dial a second party, which is the first
   * half of an attended transfer and also how you start a conference.
   */
  async startConsultationCall(
    activeCallId: string,
    target: string,
  ): Promise<Call> {
    this.setHold(activeCallId, true);
    return this.placeCall(target, false);
  }

  // --------------------------------------------------------------- wiring

  private bindSipEvents(): void {
    const callStore = useCallStore.getState();

    this.unsubscribers.push(
      engine.on('registration', status => {
        useAccountStore.getState().setRegistration(status);
        RegistrationNotice.sync();
      }),

      engine.on('call:new', call => {
        callStore.upsertCall(call);
        if (call.direction === 'inbound') {
          this.handleIncoming(call);
        }
      }),

      engine.on('call:update', call => {
        useCallStore.getState().upsertCall(call);

        if (call.state === 'ringing' && call.direction === 'outbound') {
          CallKeepService.reportRinging(call.id);
          AudioService.startRingback();
        }
        if (call.state === 'active') {
          AudioService.stopRingback();
          CallKeepService.reportConnected(call.id, call.direction);
        }
      }),

      engine.on('call:streams', ({ callId, local, remote }) => {
        useCallStore.getState().setStreams(callId, { local, remote });
      }),

      engine.on('call:ended', call => {
        this.handleEnded(call);
      }),

      engine.on('dtmf:received', ({ callId, tone }) => {
        console.log(`[call ${callId}] remote DTMF: ${tone}`);
      }),
    );
  }

  private bindCallKeepEvents(): void {
    this.unsubscribers.push(
      CallKeepService.on('answer', ({ callId }) => {
        void this.answerCall(callId);
      }),

      CallKeepService.on('end', ({ callId }) => {
        // Covers both "decline" while ringing and "hang up" while connected.
        const call = engine.getCall(callId);
        if (call?.state === 'ringing' && call.direction === 'inbound') {
          this.rejectCall(callId);
        } else {
          this.hangup(callId);
        }
      }),

      CallKeepService.on('mute', ({ callId, muted }) => {
        engine.setMuted(callId, muted);
        AudioService.setMicrophoneMuted(muted);
      }),

      CallKeepService.on('hold', ({ callId, held }) => {
        engine.setHold(callId, held);
      }),

      CallKeepService.on('dtmf', ({ callId, digits }) => {
        engine.sendDtmf(callId, digits);
      }),

      // iOS hands us the audio session only after CallKit has set it up.
      CallKeepService.on('audioSessionActivated', () => {
        const callId = this.pendingAudioCallId;
        const call = callId ? engine.getCall(callId) : undefined;
        AudioService.start(call?.hasVideo ?? false);
        this.pendingAudioCallId = undefined;
      }),

      CallKeepService.on('audioSessionDeactivated', () => {
        AudioService.stop();
      }),

      CallKeepService.on('startCall', ({ handle, video }) => {
        void this.placeCall(handle, video);
      }),
    );
  }

  private handleIncoming(call: Call): void {
    const settings = useSettingsStore.getState();

    if (settings.useSystemCallUi && CallKeepService.isReady) {
      CallKeepService.reportIncoming(call);

      // CallKit rings; a SELF_MANAGED ConnectionService does not. Android
      // draws the call UI and leaves the sound to the app, so deferring to
      // "the system" here is right on iOS and silent on Android - an
      // inbound call that shows a card and makes no noise, which is
      // indistinguishable from a call that never arrived.
      if (Platform.OS === 'android' && settings.ringtoneEnabled) {
        AudioService.startRingtone();
      }
    } else if (settings.ringtoneEnabled) {
      AudioService.startRingtone();
    }

    if (settings.autoAnswer) {
      void this.answerCall(call.id);
    }
  }

  private handleEnded(call: Call): void {
    // A call that ends while still ringing - cancelled by the caller, or
    // timed out unanswered - never passes through answerCall or rejectCall,
    // so this is the only place that stops the ringtone for it. A second
    // inbound call still ringing keeps its ringtone (law 2).
    const store = useCallStore.getState();
    store.removeCall(call.id);
    const stillRinging = useCallStore
      .getState()
      .calls.some(c => c.direction === 'inbound' && c.state === 'ringing');
    if (!stillRinging) {
      AudioService.stopRingtone();
    }
    void useHistoryStore.getState().recordCall(call);
    // Keep the outcome up when it was not the user's doing and nothing else
    // is on screen; a second leg still in progress takes precedence.
    if (shouldHoldOutcome(call) && useCallStore.getState().calls.length === 0) {
      store.conclude(call);
    }

    // A cancel or a decline ends through the failed path, so our own doing
    // is checked before the state.
    const endedHere = call.endedLocally || call.endReason === 'local-hangup';
    CallKeepService.reportEnded(
      call.id,
      wasMissed(call)
        ? 'missed'
        : endedHere
        ? 'local'
        : call.state === 'failed'
        ? 'failed'
        : 'remote',
    );

    // Only release the audio session once the last leg is gone, so ending a
    // consultation call does not mute the call we are returning to.
    if (useCallStore.getState().calls.length === 0) {
      AudioService.stop(call.endReason === 'busy');
      this.pendingAudioCallId = undefined;
    }
  }

  /**
   * Enter in-call audio mode. On iOS this waits for CallKit's
   * `didActivateAudioSession`; on Android we can start right away.
   */
  private startAudio(call: Call): void {
    if (Platform.OS === 'ios' && CallKeepService.isReady) {
      this.pendingAudioCallId = call.id;
      return;
    }
    AudioService.start(call.hasVideo);
  }

  dispose(): void {
    for (const unsubscribe of this.unsubscribers) {
      unsubscribe();
    }
    this.unsubscribers = [];
    CallKeepService.teardown();
    this.initialized = false;
  }
}

export const CallController = new CallControllerImpl();
