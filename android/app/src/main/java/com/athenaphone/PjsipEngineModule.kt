//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

package com.athenaphone

import android.util.Base64
import android.util.Log
import android.view.Surface
import com.athenaphone.engine.PjsipEngine
import java.security.KeyStore
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.facebook.react.uimanager.ViewManager

/**
 * The PJSIP engine for JavaScript (src/sip/PjsipEngine.ts). Events go out as
 * "PjsipEngine:<event>" with the engine's JSON as their payload; methods
 * resolve once the engine has taken them, or reject with its reason.
 */
class PjsipEngineModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {

  // Lazy: the native library is built for arm64-v8a only so far, and loading
  // it on another ABI throws UnsatisfiedLinkError, which must reach the
  // caller as a rejection rather than stop the app.
  private val engine by lazy {
    PjsipEngine { event, json ->
      if (context.hasActiveReactInstance()) {
        context.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java).emit("PjsipEngine:$event", json)
      }
    }
  }
  private var created = false

  override fun getName() = "PjsipEngine"

  private fun run(promise: Promise, body: () -> Any?) {
    try {
      if (!created) {
        engine.create(1)
        created = true
      }
      promise.resolve(body())
    } catch (error: Exception) {
      promise.reject("E_PJSIP", error.message, error)
    } catch (error: LinkageError) {
      promise.reject("E_PJSIP_UNAVAILABLE", error.message, error)
    }
  }

  /**
   * What the app trusts (res/xml/network_security_config.xml): the system's
   * roots and ISRG Root X2, as PEM for OpenSSL, which cannot read Android's
   * store itself. Built once, on the first TLS account without its own CA.
   */
  private val platformTrust: String by lazy {
    val pem = StringBuilder()
    val store = KeyStore.getInstance("AndroidCAStore").apply { load(null) }
    for (alias in store.aliases()) {
      if (!alias.startsWith("system:")) continue
      val certificate = store.getCertificate(alias) ?: continue
      pem.append("-----BEGIN CERTIFICATE-----\n")
        .append(Base64.encodeToString(certificate.encoded, Base64.DEFAULT))
        .append("-----END CERTIFICATE-----\n")
    }
    context.resources.openRawResource(R.raw.isrg_root_x2).bufferedReader().use { pem.append(it.readText()) }
    pem.toString()
  }

  @ReactMethod
  fun start(settings: ReadableMap, password: String, caPem: String?, promise: Promise) = run(promise) {
    val transport = settings.getString("transport") ?: "udp"
    val trust = caPem ?: if (transport == "tls" || transport == "wss") platformTrust else null
    val iceServers = settings.getArray("iceServers")?.toArrayList()?.mapNotNull { server ->
      (server as? Map<*, *>)?.let { "${it["urls"] ?: ""}\n${it["username"] ?: ""}\n${it["credential"] ?: ""}" }
    } ?: emptyList()
    engine.nativeStart(
      settings.getString("username") ?: "",
      settings.getString("domain") ?: "",
      settings.getString("authorizationUser"),
      settings.getString("displayName"),
      transport,
      settings.getString("websocketUri"),
      settings.getString("server"),
      if (settings.hasKey("port") && !settings.isNull("port")) settings.getInt("port") else 0,
      settings.getString("outboundProxy"),
      if (settings.hasKey("registerExpires")) settings.getInt("registerExpires") else 300,
      if (settings.hasKey("keepAliveInterval")) settings.getInt("keepAliveInterval") else 0,
      settings.getString("mediaEncryption") ?: "preferred",
      iceServers.toTypedArray(),
      password,
      trust,
    )
    null
  }

  @ReactMethod fun stop(promise: Promise) = run(promise) { engine.nativeStop(); null }

  @ReactMethod fun unregister(promise: Promise) = run(promise) { engine.nativeUnregister(); null }

  @ReactMethod fun placeCall(target: String, video: Boolean, promise: Promise) = run(promise) { engine.nativePlaceCall(target, video) }

  @ReactMethod fun answer(id: Int, video: Boolean, promise: Promise) = run(promise) { engine.nativeAnswer(id, video); null }

  @ReactMethod fun addVideo(id: Int, promise: Promise) = run(promise) { engine.nativeAddVideo(id); null }

  @ReactMethod
  fun setVideoSending(id: Int, sending: Boolean, promise: Promise) = run(promise) { engine.nativeSetVideoSending(id, sending); null }

  @ReactMethod fun switchCamera(id: Int, promise: Promise) = run(promise) { engine.nativeSwitchCamera(id); null }

  @ReactMethod fun reject(id: Int, statusCode: Int, promise: Promise) = run(promise) { engine.nativeReject(id, statusCode); null }

  @ReactMethod fun hangup(id: Int, promise: Promise) = run(promise) { engine.nativeHangup(id); null }

  @ReactMethod fun hangupAll(promise: Promise) = run(promise) { engine.nativeHangupAll(); null }

  @ReactMethod fun setHold(id: Int, held: Boolean, promise: Promise) = run(promise) { engine.nativeSetHold(id, held); null }

  @ReactMethod fun setMuted(id: Int, muted: Boolean, promise: Promise) = run(promise) { engine.nativeSetMuted(id, muted); null }

  @ReactMethod
  fun sendDtmf(id: Int, digits: String, method: String, promise: Promise) = run(promise) { engine.nativeSendDtmf(id, digits, method); null }

  @ReactMethod fun call(id: Int, promise: Promise) = run(promise) { engine.nativeCall(id) }

  /** A call's media counters, audio or video, as JSON. */
  @ReactMethod fun mediaStats(id: Int, video: Boolean, promise: Promise) = run(promise) { engine.nativeMediaStats(id, video) }

  /**
   * A video view's surface to the engine, or null as it goes. On the UI
   * thread, from [PjsipVideoView]; before the engine runs there is no call
   * to show, and the view hands its surface over again when it is recreated.
   */
  fun setVideoWindow(preview: Boolean, surface: Surface?) {
    if (!created) return
    try {
      engine.nativeSetVideoWindow(preview, surface)
    } catch (error: Exception) {
      Log.w("AthenaPhone", "video window not set: ${error.message}")
    }
  }

  /** 4 logs every SIP message to logcat (AthenaPhoneSip); 1 only errors. */
  @ReactMethod fun setLogLevel(level: Int, promise: Promise) = run(promise) { engine.nativeSetLogLevel(level); null }

  /** Every SIP message as a "message" event, for the app's trace, or none. */
  @ReactMethod fun setMessageTrace(on: Boolean, promise: Promise) = run(promise) { engine.nativeSetMessageTrace(on); null }

  // The event emitter contract for NativeEventEmitter.
  @ReactMethod fun addListener(@Suppress("UNUSED_PARAMETER") event: String) = Unit

  @ReactMethod fun removeListeners(@Suppress("UNUSED_PARAMETER") count: Int) = Unit

  override fun invalidate() {
    if (created) engine.destroy()
    created = false
    super.invalidate()
  }
}

class PjsipEnginePackage : ReactPackage {
  private var module: PjsipEngineModule? = null

  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(PjsipEngineModule(reactContext).also { module = it })

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> =
    listOf(PjsipVideoViewManager { preview, surface -> module?.setVideoWindow(preview, surface) })
}
