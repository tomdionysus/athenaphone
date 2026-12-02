//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

package com.athenaphone.engine

/**
 * The PJSIP engine (native/engine), one per process. Events arrive on PJSIP's
 * threads as an event name and a JSON payload, for [sink] to pass on; the
 * shapes are those of native/android/engine_jni.cpp.
 */
class PjsipEngine(private val sink: (event: String, json: String) -> Unit) {

  /** Called by the native side, on PJSIP's threads. */
  @Suppress("unused")
  private fun emit(event: String, json: String) = sink(event, json)

  fun create(logLevel: Int) = nativeCreate(logLevel)

  fun destroy() = nativeDestroy()

  external fun nativeCreate(logLevel: Int)
  external fun nativeDestroy()
  external fun nativeSetLogLevel(level: Int)
  external fun nativeSetMessageTrace(on: Boolean)
  external fun nativeMediaStats(id: Int, video: Boolean): String?
  external fun nativeStart(
    username: String,
    domain: String,
    authorizationUser: String?,
    displayName: String?,
    transport: String,
    websocketUri: String?,
    server: String?,
    port: Int,
    outboundProxy: String?,
    registerExpires: Int,
    keepAliveInterval: Int,
    mediaEncryption: String,
    iceServers: Array<String>,
    password: String,
    caPem: String?,
  )
  external fun nativeStop()
  external fun nativeUnregister()
  external fun nativePlaceCall(target: String, video: Boolean): Int
  external fun nativeAnswer(id: Int, video: Boolean)
  external fun nativeAddVideo(id: Int)
  external fun nativeSetVideoSending(id: Int, sending: Boolean)
  external fun nativeSwitchCamera(id: Int)

  /** The far end's video, or our preview, into [surface]; null before it goes. */
  external fun nativeSetVideoWindow(preview: Boolean, surface: android.view.Surface?)
  external fun nativeReject(id: Int, statusCode: Int)
  external fun nativeHangup(id: Int)
  external fun nativeHangupAll()
  external fun nativeSetHold(id: Int, held: Boolean)
  external fun nativeSetMuted(id: Int, muted: Boolean)
  external fun nativeSendDtmf(id: Int, digits: String, method: String)
  external fun nativeCall(id: Int): String?

  companion object {
    init {
      System.loadLibrary("athenaphone_engine")
    }
  }
}
