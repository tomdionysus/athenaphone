//
// AthenaPhone - Open Source SIP Softphone
//
// Copyright (C) 2026 Tom Cully <mail@tomcully.com>
// Licensed under the GNU GPLv3 - see <https://www.gnu.org/licenses/gpl-3.0.html>
//

package com.athenaphone

import android.content.Context
import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.annotations.ReactProp

/**
 * Where the PJSIP engine draws video: the far end's, or with [preview] our
 * camera's. Its surface goes to the engine while it exists, and is taken
 * back before Android destroys it.
 */
class PjsipVideoView(context: Context, private val hand: (preview: Boolean, surface: Surface?) -> Unit) :
  SurfaceView(context), SurfaceHolder.Callback {

  private var surface: Surface? = null

  var preview = false
    set(value) {
      if (field == value) return
      surface?.let { hand(field, null) }
      field = value
      // The preview sits over the far end's video.
      setZOrderMediaOverlay(value)
      surface?.let { hand(value, it) }
    }

  init {
    holder.addCallback(this)
  }

  override fun surfaceCreated(holder: SurfaceHolder) {
    surface = holder.surface
    hand(preview, surface)
  }

  override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit

  override fun surfaceDestroyed(holder: SurfaceHolder) {
    hand(preview, null)
    surface = null
  }
}

class PjsipVideoViewManager(private val hand: (preview: Boolean, surface: Surface?) -> Unit) : SimpleViewManager<PjsipVideoView>() {
  override fun getName() = "PjsipVideoView"

  override fun createViewInstance(context: ThemedReactContext) = PjsipVideoView(context, hand)

  @ReactProp(name = "preview")
  fun setPreview(view: PjsipVideoView, preview: Boolean) {
    view.preview = preview
  }
}
