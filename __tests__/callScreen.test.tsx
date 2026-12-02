//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * The call screen, driven as a person would: an incoming call offers decline
 * in red and answer in green in fixed places, a call in progress offers its
 * controls and a red hang-up that acts once, a video call shrinks the controls
 * to one bar, failures are the app's own dialogs, and a call that ends keeps
 * its outcome on screen until it is closed or called again.
 */

import React from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import ReactTestRenderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer as Renderer,
} from 'react-test-renderer';

import { ActionButton } from '../src/components/ActionButton';
import { DialogHost } from '../src/components/DialogHost';
import { Watermark } from '../src/components/Logo';
import { PjsipVideoView } from '../src/components/PjsipVideoView';
import { StatusDot } from '../src/components/StatusDot';
import { VideoCallToolbar } from '../src/components/VideoCallToolbar';
import { CallScreen } from '../src/screens/CallScreen';
import { CallController } from '../src/services/CallController';
import { useCallStore } from '../src/store/callStore';
import { useDialogStore } from '../src/store/dialogStore';
import type { Call } from '../src/types';

jest.mock('../src/services/CallController', () => ({
  CallController: {
    placeCall: jest.fn(() => Promise.resolve()),
    answerCall: jest.fn(() => Promise.resolve()),
    rejectCall: jest.fn(),
    hangup: jest.fn(),
    setMuted: jest.fn(),
    setHold: jest.fn(),
    setSpeaker: jest.fn(),
    switchCamera: jest.fn(),
    upgradeToVideo: jest.fn(() => Promise.resolve()),
    sendDtmf: jest.fn(),
    blindTransfer: jest.fn(),
    connectActiveAccount: jest.fn(() => Promise.resolve()),
    drawsVideo: jest.fn(() => false),
  },
}));

const controller = jest.mocked(CallController);

// helpers: find things the way a person sees them

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

const texts = (root: ReactTestInstance) =>
  root.findAllByType(Text).map(node => textOf(node));

const hasText = (root: ReactTestInstance, text: string) =>
  texts(root).includes(text);

function control(node: ReactTestInstance, handler: string) {
  // First the touchable surface itself - not a component that merely takes
  // an onPress and draws its label outside that surface - then its owner.
  let current: ReactTestInstance | null = node;
  while (
    current &&
    !(
      typeof current.type === 'string' &&
      typeof current.props.onResponderRelease === 'function'
    )
  ) {
    current = current.parent;
  }
  while (current && typeof current.props[handler] !== 'function') {
    current = current.parent;
  }
  return current;
}

/** The control a person would press to act on the words `text`. */
function byText(root: ReactTestInstance, text: string) {
  for (const node of root.findAllByType(Text)) {
    const found = textOf(node) === text ? control(node, 'onPress') : null;
    if (found) {
      return found;
    }
  }
  throw new Error(`no control "${text}" in: ${texts(root).join(' | ')}`);
}

function byLabel(root: ReactTestInstance, label: string) {
  const node = root.findAll(
    candidate =>
      candidate.props.accessibilityLabel === label &&
      typeof candidate.props.onPress === 'function',
  )[0];
  if (!node) {
    throw new Error(`no control labelled "${label}"`);
  }
  return node;
}

const hasLabel = (root: ReactTestInstance, label: string) =>
  root.findAll(
    node =>
      node.props.accessibilityLabel === label &&
      typeof node.props.onPress === 'function',
  ).length > 0;

/** A finger on the control: a disabled one does nothing. */
async function tap(node: ReactTestInstance) {
  if (node.props.disabled) {
    return;
  }
  await act(async () => {
    node.props.onPress();
  });
}

/** The round call buttons on screen, in order, with what each one means. */
const buttons = (root: ReactTestInstance) =>
  root
    .findAllByType(ActionButton)
    .map(button => `${button.props.label}:${button.props.tone ?? 'neutral'}`);

const mounted: Renderer[] = [];

function render(): Renderer {
  let renderer: Renderer | undefined;
  act(() => {
    renderer = ReactTestRenderer.create(
      <View>
        <CallScreen />
        <DialogHost />
      </View>,
    );
  });
  mounted.push(renderer!);
  return renderer!;
}

const NOW = new Date('2026-11-30T12:00:00Z').getTime();

function makeCall(overrides: Partial<Call> = {}): Call {
  return {
    id: 'call-1',
    accountId: 'acct-1',
    direction: 'outbound',
    state: 'active',
    remoteUri: 'sip:1002@pbx.example.com',
    hasVideo: false,
    muted: false,
    videoEnabled: false,
    speakerOn: false,
    createdAt: NOW - 70_000,
    ...overrides,
  };
}

function seed(calls: Call[], extra: object = {}) {
  act(() => {
    useCallStore.setState({
      calls,
      focusedCallId: calls[0]?.id,
      localStreams: {},
      remoteStreams: {},
      dtmfBuffer: '',
      concluded: undefined,
      ...extra,
    });
  });
}

const stream = (url: string) => ({ toURL: () => url } as never);

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.clearAllMocks();
  useDialogStore.setState({ queue: [] });
});

afterEach(() => {
  act(() => mounted.splice(0).forEach(renderer => renderer.unmount()));
  jest.useRealTimers();
});

describe('with nothing to show', () => {
  it('draws nothing', () => {
    seed([]);
    expect(render().root.findAllByType(CallScreen)[0].children).toEqual([]);
  });
});

describe('an incoming audio call', () => {
  const ringing = makeCall({
    direction: 'inbound',
    state: 'ringing',
    remoteDisplayName: 'Reception',
    remoteUri: 'sip:2000@pbx.example.com',
    createdAt: NOW,
  });

  it('says who is calling and that it is ringing', () => {
    seed([ringing]);
    const { root } = render();
    expect(hasText(root, 'Incoming')).toBe(true);
    expect(hasText(root, 'Reception')).toBe(true);
    expect(hasText(root, '2000')).toBe(true);
    expect(hasText(root, 'Ringing')).toBe(true);
    expect(root.findAllByType(StatusDot)[0].props.tone).toBe('warn');
  });

  it('offers decline in red on the left and answer in green on the right, nothing else', () => {
    seed([ringing]);
    const { root } = render();
    expect(buttons(root)).toEqual(['Decline:reject', 'Answer:accept']);
  });

  it('answers without video', async () => {
    seed([ringing]);
    const { root } = render();
    await tap(byLabel(root, 'Answer'));
    expect(controller.answerCall).toHaveBeenCalledWith('call-1', false);
  });

  it('declines once, however often Decline is pressed', async () => {
    seed([ringing]);
    const { root } = render();
    await tap(byLabel(root, 'Decline'));
    await tap(byLabel(root, 'Decline'));
    expect(controller.rejectCall).toHaveBeenCalledTimes(1);
    expect(controller.rejectCall).toHaveBeenCalledWith('call-1');
    expect(byLabel(root, 'Decline').props.disabled).toBe(true);

    // The guard lifts after its cooldown.
    act(() => jest.advanceTimersByTime(1500));
    expect(byLabel(root, 'Decline').props.disabled).toBe(false);
  });

  it('answers once, however often Answer is pressed', async () => {
    seed([ringing]);
    const { root } = render();
    const answer = byLabel(root, 'Answer');
    // Two presses in the same frame, before the screen can redraw.
    await act(async () => {
      answer.props.onPress();
      answer.props.onPress();
    });
    await tap(byLabel(root, 'Answer'));
    expect(controller.answerCall).toHaveBeenCalledTimes(1);
    expect(controller.answerCall).toHaveBeenCalledWith('call-1', false);
    expect(byLabel(root, 'Answer').props.disabled).toBe(true);

    act(() => jest.advanceTimersByTime(1500));
    expect(byLabel(root, 'Answer').props.disabled).toBe(false);
  });
});

describe('an incoming video call', () => {
  const ringing = makeCall({
    direction: 'inbound',
    state: 'ringing',
    hasVideo: true,
    createdAt: NOW,
  });

  it('offers audio-only and video answers, both green, with decline in red first', () => {
    seed([ringing]);
    const { root } = render();
    expect(hasText(root, 'Incoming video')).toBe(true);
    expect(buttons(root)).toEqual([
      'Decline:reject',
      'Audio:accept',
      'Video:accept',
    ]);
  });

  it('answers with or without the camera as chosen', async () => {
    seed([ringing]);
    const { root } = render();
    await tap(byLabel(root, 'Audio'));
    expect(controller.answerCall).toHaveBeenLastCalledWith('call-1', false);
    act(() => jest.advanceTimersByTime(1500));
    await tap(byLabel(root, 'Video'));
    expect(controller.answerCall).toHaveBeenLastCalledWith('call-1', true);
  });

  it('answers once when Audio and Video are pressed together', async () => {
    seed([ringing]);
    const { root } = render();
    const audio = byLabel(root, 'Audio');
    const video = byLabel(root, 'Video');
    await act(async () => {
      video.props.onPress();
      audio.props.onPress();
    });
    expect(controller.answerCall).toHaveBeenCalledTimes(1);
    expect(controller.answerCall).toHaveBeenCalledWith('call-1', true);
    expect(byLabel(root, 'Audio').props.disabled).toBe(true);
    expect(byLabel(root, 'Video').props.disabled).toBe(true);
  });
});

describe('an outgoing call not yet answered', () => {
  const calling = makeCall({ state: 'connecting', createdAt: NOW });

  it('shows the number being called and that it is calling', () => {
    seed([calling]);
    const { root } = render();
    expect(hasText(root, 'Outgoing')).toBe(true);
    expect(hasText(root, '1002')).toBe(true);
    expect(hasText(root, 'Calling')).toBe(true);
    // No display name, so the number is not repeated underneath.
    expect(texts(root).filter(text => text === '1002')).toHaveLength(1);
  });

  it('keeps hang-up red and last, and holds back what needs an answered call', () => {
    seed([calling]);
    const { root } = render();
    expect(buttons(root)).toEqual([
      'Mute:neutral',
      'Keypad:neutral',
      'Speaker:neutral',
      'Hold:neutral',
      'Transfer:neutral',
      'Video:neutral',
      'End call:reject',
    ]);
    for (const label of ['Hold', 'Transfer', 'Video']) {
      expect(byLabel(root, label).props.disabled).toBe(true);
    }
  });

  it('hangs up once, however often End call is pressed', async () => {
    seed([calling]);
    const { root } = render();
    await tap(byLabel(root, 'End call'));
    await tap(byLabel(root, 'End call'));
    expect(controller.hangup).toHaveBeenCalledTimes(1);
    expect(controller.hangup).toHaveBeenCalledWith('call-1');
  });

  it('shows each state the call passes through', () => {
    seed([makeCall({ state: 'ringing', createdAt: NOW })]);
    const { root } = render();
    expect(hasText(root, 'Ringing')).toBe(true);

    seed([makeCall({ state: 'answering', createdAt: NOW })]);
    expect(hasText(root, 'Connecting')).toBe(true);
  });
});

describe('a call in progress', () => {
  const active = makeCall({
    answeredAt: NOW - 65_000,
    remoteDisplayName: 'Reception',
  });

  it('counts the time since it was answered', () => {
    seed([active]);
    const { root } = render();
    expect(hasText(root, '1:05')).toBe(true);
    expect(root.findAllByType(StatusDot)[0].props.tone).toBe('ok');

    act(() => jest.advanceTimersByTime(5000));
    expect(hasText(root, '1:10')).toBe(true);
  });

  it('mutes and unmutes', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Mute'));
    expect(controller.setMuted).toHaveBeenCalledWith('call-1', true);

    seed([{ ...active, muted: true }]);
    expect(buttons(root)).toContain('Unmute:active');
    await tap(byLabel(root, 'Unmute'));
    expect(controller.setMuted).toHaveBeenLastCalledWith('call-1', false);
  });

  it('turns the speaker on and off', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Speaker'));
    expect(controller.setSpeaker).toHaveBeenCalledWith('call-1', true);

    seed([{ ...active, speakerOn: true }]);
    expect(buttons(root)).toContain('Speaker:active');
    await tap(byLabel(root, 'Speaker'));
    expect(controller.setSpeaker).toHaveBeenLastCalledWith('call-1', false);
  });

  it('holds and resumes', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Hold'));
    expect(controller.setHold).toHaveBeenCalledWith('call-1', true);

    seed([{ ...active, state: 'held' }]);
    expect(buttons(root)).toContain('Hold:active');
    await tap(byLabel(root, 'Hold'));
    expect(controller.setHold).toHaveBeenLastCalledWith('call-1', false);
  });

  it('says when the far end has put the call on hold', () => {
    seed([makeCall({ state: 'remote-held' })]);
    const { root } = render();
    expect(hasText(root, 'Held by remote')).toBe(true);
    expect(byLabel(root, 'Transfer').props.disabled).toBe(false);
  });

  it('sends keypad digits and shows them, then hides the keypad', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Keypad'));
    expect(hasText(root, 'Hide keypad')).toBe(true);

    await tap(byLabel(root, 'Dial 5'));
    await tap(byLabel(root, 'Dial #'));
    expect(controller.sendDtmf.mock.calls).toEqual([
      ['call-1', '5'],
      ['call-1', '#'],
    ]);

    act(() => useCallStore.setState({ dtmfBuffer: '5#' }));
    expect(hasText(root, '5#')).toBe(true);
    // Hang-up stays where it was while the keypad is up.
    expect(buttons(root)).toEqual(['End call:reject']);

    await tap(byText(root, 'Hide keypad'));
    expect(hasText(root, 'Hide keypad')).toBe(false);
    expect(hasLabel(root, 'Mute')).toBe(true);
  });

  it('transfers blind to the number typed', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Transfer'));
    expect(hasText(root, 'Blind transfer')).toBe(true);

    const input = root.findByType(TextInput);
    expect(input.props.placeholder).toBe('Number or SIP address');
    act(() => input.props.onChangeText(' 1003 '));
    await tap(byText(root, 'Transfer'));

    expect(controller.blindTransfer).toHaveBeenCalledWith('call-1', '1003');
    expect(hasText(root, 'Blind transfer')).toBe(false);
  });

  it('drops a transfer that is cancelled', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Transfer'));
    await tap(byText(root, 'Cancel'));
    expect(hasText(root, 'Blind transfer')).toBe(false);
    expect(controller.blindTransfer).not.toHaveBeenCalled();
  });

  it('adds video to the call', async () => {
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Video'));
    expect(controller.upgradeToVideo).toHaveBeenCalledWith('call-1');
    expect(useDialogStore.getState().queue).toHaveLength(0);
  });

  it('explains in its own dialog when video cannot start', async () => {
    controller.upgradeToVideo.mockRejectedValueOnce(
      new Error('Camera permission denied'),
    );
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Video'));

    expect(hasText(root, 'Could not start video')).toBe(true);
    expect(hasText(root, 'Camera permission denied')).toBe(true);
    await tap(byText(root, 'OK'));
    expect(hasText(root, 'Could not start video')).toBe(false);
  });

  it('still explains a failure that carries no message', async () => {
    controller.upgradeToVideo.mockRejectedValueOnce('nope');
    seed([active]);
    const { root } = render();
    await tap(byLabel(root, 'Video'));
    expect(hasText(root, 'Unknown error')).toBe(true);
  });

  it('says how many other calls are waiting on hold', () => {
    seed([
      active,
      makeCall({ id: 'call-2', state: 'held' }),
      makeCall({ id: 'call-3', state: 'held' }),
    ]);
    const { root } = render();
    expect(hasText(root, '2 other calls on hold')).toBe(true);

    seed([active, makeCall({ id: 'call-2', state: 'held' })]);
    expect(hasText(root, '1 other call on hold')).toBe(true);
  });
});

describe('a video call on the PJSIP engine, which draws its own video', () => {
  const video = makeCall({
    hasVideo: true,
    videoEnabled: true,
    answeredAt: NOW - 3_000,
    remoteDisplayName: 'Lobby camera',
  });

  const drawn = (root: ReactTestInstance) =>
    root.findAllByType(PjsipVideoView).map(view => Boolean(view.props.preview));

  beforeEach(() => controller.drawsVideo.mockReturnValue(true));
  afterEach(() => controller.drawsVideo.mockReturnValue(false));

  it('shows the far end and our camera, with nothing drawn over the picture', () => {
    seed([video]);
    const { root } = render();
    expect(drawn(root)).toEqual([false, true]);
    expect(root.findAll(node => (node.type as unknown) === 'RTCView')).toEqual(
      [],
    );
    expect(root.findAllByType(Watermark)).toHaveLength(0);
    expect(root.findAllByType(VideoCallToolbar)).toHaveLength(1);
  });

  it('drops our camera while it is not going out', () => {
    seed([{ ...video, videoEnabled: false }]);
    expect(drawn(render().root)).toEqual([false]);
  });

  it('draws no video before the call is up', () => {
    seed([{ ...video, state: 'connecting', answeredAt: undefined }]);
    const { root } = render();
    expect(drawn(root)).toEqual([]);
    expect(root.findAllByType(Watermark)).toHaveLength(1);
  });
});

describe('a video call', () => {
  const video = makeCall({
    hasVideo: true,
    answeredAt: NOW - 3_000,
    remoteDisplayName: 'Lobby camera',
  });
  const withPicture = {
    remoteStreams: { 'call-1': stream('remote-1') },
    localStreams: { 'call-1': stream('local-1') },
  };

  const views = (root: ReactTestInstance) =>
    root.findAll(node => (node.type as unknown) === 'RTCView');

  it('shows the picture, with nothing drawn over it, and the camera inset', () => {
    seed([video], withPicture);
    const { root } = render();
    const [remote, local] = views(root);
    expect(remote.props.streamURL).toBe('remote-1');
    expect(local.props.streamURL).toBe('local-1');
    expect(local.props.mirror).toBe(true);
    expect(root.findAllByType(Watermark)).toHaveLength(0);
  });

  it('shrinks the controls to one bar named for the call', () => {
    seed([video], withPicture);
    const { root } = render();
    const bar = root.findByType(VideoCallToolbar);
    expect(bar.props.title).toBe('Lobby camera');
    expect(bar.props.status).toBe('0:03');
    expect(root.findAllByType(ActionButton)).toHaveLength(0);
    expect(
      bar.props.actions.map((action: { label: string }) => action.label),
    ).toEqual([
      'Mute',
      'Speaker',
      'Flip camera',
      'Keypad',
      'Hold',
      'Transfer',
      'End call',
    ]);
    expect(bar.props.actions[6].tone).toBe('reject');
  });

  it('acts from the bar', async () => {
    seed([video], withPicture);
    const { root } = render();

    await tap(byLabel(root, 'Mute'));
    await tap(byLabel(root, 'Speaker'));
    await tap(byLabel(root, 'Flip camera'));
    await tap(byLabel(root, 'Hold'));
    await tap(byLabel(root, 'End call'));

    expect(controller.setMuted).toHaveBeenCalledWith('call-1', true);
    expect(controller.setSpeaker).toHaveBeenCalledWith('call-1', true);
    expect(controller.switchCamera).toHaveBeenCalledWith('call-1');
    expect(controller.setHold).toHaveBeenCalledWith('call-1', true);
    expect(controller.hangup).toHaveBeenCalledWith('call-1');
  });

  it('reflects muted, speaker and held state on the bar', async () => {
    seed(
      [{ ...video, muted: true, speakerOn: true, state: 'held' }],
      withPicture,
    );
    const { root } = render();
    const tones = root
      .findByType(VideoCallToolbar)
      .props.actions.map(
        (action: { label: string; tone?: string }) =>
          `${action.label}:${action.tone ?? 'neutral'}`,
      );
    expect(tones).toEqual(
      expect.arrayContaining([
        'Unmute:active',
        'Speaker:active',
        'Hold:active',
      ]),
    );
    await tap(byLabel(root, 'Unmute'));
    await tap(byLabel(root, 'Hold'));
    expect(controller.setMuted).toHaveBeenCalledWith('call-1', false);
    expect(controller.setHold).toHaveBeenCalledWith('call-1', false);
  });

  it('opens the full keypad from the bar, and transfer from the bar', async () => {
    seed([video], withPicture);
    const { root } = render();

    await tap(byLabel(root, 'Keypad'));
    expect(hasText(root, 'Hide keypad')).toBe(true);
    expect(root.findAllByType(VideoCallToolbar)).toHaveLength(0);
    await tap(byText(root, 'Hide keypad'));

    await tap(byLabel(root, 'Transfer'));
    expect(hasText(root, 'Blind transfer')).toBe(true);
  });

  it('gives the bar the screen area it may be dragged within', () => {
    seed([video], withPicture);
    const { root } = render();
    const area = root.findAll(
      node =>
        typeof node.props.onLayout === 'function' &&
        Array.isArray(node.props.edges),
    )[0];
    act(() =>
      area.props.onLayout({
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height: 800 } },
      }),
    );
    expect(root.findByType(VideoCallToolbar).props.bounds).toEqual({
      x: 0,
      y: 0,
      width: 390,
      height: 800,
    });
  });

  it('keeps the full controls until the picture arrives, with Flip in place of Video', async () => {
    seed([video], { localStreams: { 'call-1': stream('local-1') } });
    const { root } = render();
    expect(root.findAllByType(VideoCallToolbar)).toHaveLength(0);
    expect(root.findAllByType(Watermark)).toHaveLength(1);
    expect(hasText(root, 'Outgoing video')).toBe(true);
    expect(hasLabel(root, 'Video')).toBe(false);

    await tap(byLabel(root, 'Flip'));
    expect(controller.switchCamera).toHaveBeenCalledWith('call-1');
  });

  it('keeps the green and red answer controls while a video call rings', () => {
    seed(
      [
        makeCall({
          direction: 'inbound',
          state: 'ringing',
          hasVideo: true,
        }),
      ],
      withPicture,
    );
    const { root } = render();
    expect(root.findAllByType(VideoCallToolbar)).toHaveLength(0);
    expect(buttons(root)).toEqual([
      'Decline:reject',
      'Audio:accept',
      'Video:accept',
    ]);
  });
});

describe('a call that has ended', () => {
  const busy = makeCall({
    state: 'failed',
    remoteDisplayName: 'Reception',
    remoteUri: 'sip:2000@pbx.example.com',
    endReason: 'busy',
    endStatus: { code: 486, phrase: 'Busy Here' },
    endedAt: NOW,
  });

  const conclude = (call: Call) => seed([], { concluded: call });

  it('stays on screen with its outcome until closed', () => {
    conclude(busy);
    const { root } = render();
    expect(hasText(root, 'Outgoing')).toBe(true);
    expect(hasText(root, 'Reception')).toBe(true);
    expect(hasText(root, '2000')).toBe(true);
    expect(hasText(root, 'Busy')).toBe(true);
    expect(hasText(root, '486 Busy Here')).toBe(true);
    expect(root.findAllByType(StatusDot)[0].props.tone).toBe('fault');
    expect(buttons(root)).toEqual(['Close:neutral', 'Call again:accept']);

    act(() => jest.advanceTimersByTime(15_000));
    expect(hasText(root, 'Busy')).toBe(true);
  });

  it('centres the outcome and its detail, however long the detail', () => {
    conclude({
      ...busy,
      endReason: 'network-error',
      endStatus: {
        code: 503,
        phrase: 'SSL certificate verification error (PJSIP_TLS_ECERTVERIF)',
      },
    });
    const { root } = render();
    for (const text of [
      'Could not connect',
      '503 SSL certificate verification error (PJSIP_TLS_ECERTVERIF)',
    ]) {
      const [node] = root.findAll(
        n => n.type === Text && n.props.children === text,
      );
      expect(StyleSheet.flatten(node.props.style).textAlign).toBe('center');
    }
  });

  it('goes away when closed', async () => {
    conclude(busy);
    const renderer = render();
    await tap(byLabel(renderer.root, 'Close'));
    expect(useCallStore.getState().concluded).toBeUndefined();
    expect(texts(renderer.root)).toEqual([]);
  });

  it('calls the same number again, once', async () => {
    conclude(busy);
    const { root } = render();
    await tap(byLabel(root, 'Call again'));
    await tap(byLabel(root, 'Call again'));
    expect(controller.placeCall).toHaveBeenCalledTimes(1);
    expect(controller.placeCall).toHaveBeenCalledWith(
      'sip:2000@pbx.example.com',
      false,
    );
  });

  it('explains in its own dialog when calling again fails', async () => {
    controller.placeCall.mockRejectedValueOnce(new Error('Not registered'));
    conclude(busy);
    const { root } = render();
    await tap(byLabel(root, 'Call again'));
    expect(hasText(root, 'Could not place call')).toBe(true);
    expect(hasText(root, 'Not registered')).toBe(true);
  });

  it('reports an unexplained failure as well', async () => {
    controller.placeCall.mockRejectedValueOnce(undefined);
    conclude(busy);
    const { root } = render();
    await tap(byLabel(root, 'Call again'));
    expect(hasText(root, 'Unknown error')).toBe(true);
  });

  it('shows how long an answered call lasted, and calls back with video', async () => {
    conclude(
      makeCall({
        direction: 'inbound',
        hasVideo: true,
        state: 'ended',
        answeredAt: NOW - 65_000,
        endedAt: NOW,
        endReason: 'remote-hangup',
      }),
    );
    const { root } = render();
    expect(hasText(root, 'Incoming video')).toBe(true);
    expect(hasText(root, 'Call ended')).toBe(true);
    expect(hasText(root, '1:05')).toBe(true);
    expect(root.findAllByType(StatusDot)[0].props.tone).toBe('unknown');

    await tap(byLabel(root, 'Call again'));
    expect(controller.placeCall).toHaveBeenCalledWith(
      'sip:1002@pbx.example.com',
      true,
    );
  });

  it('gives way to a new call', () => {
    conclude(busy);
    const { root } = render();
    act(() => {
      useCallStore.getState().upsertCall(makeCall({ state: 'connecting' }));
    });
    expect(hasText(root, 'Busy')).toBe(false);
    expect(hasText(root, 'Calling')).toBe(true);
  });
});
