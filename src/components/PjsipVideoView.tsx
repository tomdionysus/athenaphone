//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

/**
 * Where the PJSIP engine draws a call's video (android PjsipVideoView.kt):
 * the far end's, or with `preview` our camera's. The engine draws into it
 * directly, so there is no stream to pass. Elsewhere it is an empty view.
 */

import React from 'react';
import {
  Platform,
  requireNativeComponent,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

interface Props {
  preview?: boolean;
  style?: StyleProp<ViewStyle>;
}

const NativeVideoView =
  Platform.OS === 'android'
    ? requireNativeComponent<Props>('PjsipVideoView')
    : undefined;

export function PjsipVideoView({ preview = false, style }: Props) {
  return NativeVideoView ? (
    <NativeVideoView preview={preview} style={style} />
  ) : (
    <View style={style} />
  );
}
