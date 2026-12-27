package com.swmansion.enriched.markdown.utils.text.view

import android.content.Context
import android.graphics.Canvas
import android.view.View
import android.view.ViewTreeObserver
import android.view.accessibility.AccessibilityManager
import android.widget.ScrollView
import androidx.core.widget.NestedScrollView
import kotlin.math.roundToInt

/**
 * Clips hardware-accelerated [View.onDraw] recording for tall or off-screen markdown text views
 * inside a vertical scroll container to the currently visible slice of the view.
 *
 * On Android HWUI, `View.updateDisplayListIfDirty()` opens a `RecordingCanvas` spanning the full
 * bounds of the view, causing `TextView.onDraw` / `Layout.getLineRangeForDraw` to shape and record
 * every off-screen line above or below the viewport on the first frame. Clipping the canvas to the
 * enclosing scroll viewport lets `Layout.getLineRangeForDraw` and `Editor.drawHardwareAccelerated`
 * skip off-screen lines while keeping a single `TextView` (preserving cross-paragraph selection,
 * layout metrics, and accessibility).
 *
 * Transitions are strictly monotonic (`UNINITIALIZED -> CLIPPED -> UNCLIPPED`) and automatically
 * detach scroll/layout listeners once the full view height has been recorded or on detach.
 */
internal class ViewportDrawClipper(
  private val view: View,
  internal var isHardwareCanvas: (Canvas) -> Boolean = { it.isHardwareAccelerated },
  internal var isTouchExplorationEnabledProvider: () -> Boolean = {
    val am = view.context.getSystemService(Context.ACCESSIBILITY_SERVICE) as? AccessibilityManager
    am?.isTouchExplorationEnabled == true
  },
) {
  private enum class State {
    UNINITIALIZED,
    CLIPPED,
    UNCLIPPED,
  }

  private var state: State = State.UNINITIALIZED
  private var clipTop: Int = 0
  private var clipBottom: Int = 0
  private var lastVisTop: Int = 0
  private var lastVisBottom: Int = 0
  private var listenersAttached: Boolean = false
  private val viewportRange = IntArray(2)

  internal val isClipped: Boolean get() = state == State.CLIPPED

  private val scrollListener =
    ViewTreeObserver.OnScrollChangedListener {
      onViewportMayHaveChanged()
    }

  private val globalLayoutListener =
    ViewTreeObserver.OnGlobalLayoutListener {
      onViewportMayHaveChanged()
    }

  fun reset() {
    state = State.UNINITIALIZED
    clipTop = 0
    clipBottom = 0
    lastVisTop = 0
    lastVisBottom = 0
    detachListeners()
  }

  fun unclip() {
    val wasClipped = state == State.CLIPPED
    state = State.UNCLIPPED
    clipTop = 0
    clipBottom = view.height
    detachListeners()
    if (wasClipped) {
      view.invalidate()
    }
  }

  fun draw(
    canvas: Canvas,
    hasSelection: Boolean,
    hasSpoiler: Boolean,
    drawContent: (Canvas) -> Unit,
  ) {
    if (!isHardwareCanvas(canvas) || hasSelection || hasSpoiler || view.isFocused || isTouchExplorationEnabled()) {
      if (state == State.CLIPPED) {
        state = State.UNCLIPPED
        clipTop = 0
        clipBottom = view.height
        detachListeners()
      }
      drawContent(canvas)
      return
    }

    if (state == State.UNINITIALIZED) {
      initializeClipWindow()
    }

    if (state != State.CLIPPED) {
      drawContent(canvas)
      return
    }

    // Completely off-screen view: skip drawContent entirely until scrolled near viewport.
    if (clipTop >= clipBottom) {
      return
    }

    val saveCount = canvas.save()
    canvas.clipRect(0, clipTop, view.width, clipBottom)
    try {
      drawContent(canvas)
    } finally {
      canvas.restoreToCount(saveCount)
    }
  }

  internal fun onViewportMayHaveChanged() {
    if (state != State.CLIPPED || !view.isAttachedToWindow) return

    val height = view.height
    if (height <= 0) {
      reset()
      return
    }
    if (!findVerticalViewportInLocalCoords(viewportRange)) {
      unclip()
      return
    }

    val visTop = viewportRange[0]
    val visBottom = viewportRange[1]
    val density = view.resources.displayMetrics.density
    val preheatTriggerPx = (PREHEAT_TRIGGER_DP * density).toInt()
    val offscreenTriggerPx = (OFFSCREEN_TRIGGER_DP * density).toInt()
    val expandBufferPx = (EXPAND_BUFFER_DP * density).toInt()

    if (clipTop >= clipBottom) {
      // Currently empty (completely off-screen): reveal once within offscreenTriggerPx of viewport.
      if (visBottom >= -offscreenTriggerPx && visTop <= height + offscreenTriggerPx) {
        clipTop = (visTop - expandBufferPx).coerceIn(0, height)
        clipBottom = (visBottom + expandBufferPx).coerceIn(0, height)
        lastVisTop = visTop
        lastVisBottom = visBottom
        if (clipTop <= 0 && clipBottom >= height) {
          state = State.UNCLIPPED
          detachListeners()
        }
        view.invalidate()
      } else {
        lastVisTop = visTop
        lastVisBottom = visBottom
      }
      return
    }

    // Partially visible clipped view: expand only when viewport enters uncovered pixels OR moves
    // closer to a clipped edge within preheatTriggerPx. When an ancestor list inserts rows above
    // and shifts scrollY by the exact same delta, visTop/visBottom stay unchanged -> 0 invalidations.
    val movedUp = visTop < lastVisTop
    val movedDown = visBottom > lastVisBottom
    val needTop = clipTop > 0 && (visTop < clipTop || (movedUp && visTop < clipTop + preheatTriggerPx))
    val needBottom = clipBottom < height && (visBottom > clipBottom || (movedDown && visBottom > clipBottom - preheatTriggerPx))

    lastVisTop = visTop
    lastVisBottom = visBottom

    if (!needTop && !needBottom) return

    if (needTop) {
      clipTop = minOf(clipTop, (visTop - expandBufferPx).coerceAtLeast(0))
    }
    if (needBottom) {
      clipBottom = maxOf(clipBottom, (visBottom + expandBufferPx).coerceAtMost(height))
    }
    if (clipTop <= 0 && clipBottom >= height) {
      state = State.UNCLIPPED
      detachListeners()
    }
    view.invalidate()
  }

  private fun initializeClipWindow() {
    val height = view.height
    if (!view.isAttachedToWindow || view.width <= 0 || height <= 0) {
      return
    }
    if (!findVerticalViewportInLocalCoords(viewportRange)) {
      state = State.UNCLIPPED
      return
    }

    val visTop = viewportRange[0]
    val visBottom = viewportRange[1]
    val density = view.resources.displayMetrics.density
    val initialPadPx = (INITIAL_CLIP_PAD_DP * density).toInt()
    val minExcessPx = (MIN_OFFSCREEN_EXCESS_DP * density).toInt()

    lastVisTop = visTop
    lastVisBottom = visBottom

    // Completely outside vertical scroll viewport (e.g. scroll-reserve row above the fold).
    if (visBottom <= -initialPadPx || visTop >= height + initialPadPx) {
      state = State.CLIPPED
      clipTop = height
      clipBottom = 0
      attachListeners()
      return
    }

    val targetTop = (visTop - initialPadPx).coerceAtLeast(0)
    val targetBottom = (visBottom + initialPadPx).coerceAtMost(height)
    val clippedOutHeight = targetTop + (height - targetBottom)
    if (clippedOutHeight <= minExcessPx) {
      state = State.UNCLIPPED
      clipTop = 0
      clipBottom = height
      return
    }

    state = State.CLIPPED
    clipTop = targetTop
    clipBottom = targetBottom
    attachListeners()
  }

  /**
   * Projects the enclosing vertical scroll container's viewport `[0, scrollView.height]` into this
   * view's local Y coordinate space. Returns `false` if no vertical scroll ancestor exists or any
   * intermediate view applies non-identity vertical scale or rotation.
   */
  private fun findVerticalViewportInLocalCoords(outRange: IntArray): Boolean {
    var current: View = view
    var offsetY = 0
    while (true) {
      val parent = current.parent as? View ?: return false
      if (current.scaleY != 1f || current.rotation != 0f) return false
      offsetY += current.top + current.translationY.roundToInt() - parent.scrollY
      if (parent is ScrollView || parent is NestedScrollView) {
        val viewportHeight = parent.height
        if (viewportHeight <= 0) return false
        outRange[0] = -offsetY
        outRange[1] = viewportHeight - offsetY
        return true
      }
      current = parent
    }
  }

  private fun isTouchExplorationEnabled(): Boolean = isTouchExplorationEnabledProvider()

  private fun attachListeners() {
    if (listenersAttached) return
    val observer = view.viewTreeObserver
    if (!observer.isAlive) return
    observer.addOnScrollChangedListener(scrollListener)
    observer.addOnGlobalLayoutListener(globalLayoutListener)
    listenersAttached = true
  }

  private fun detachListeners() {
    if (!listenersAttached) return
    listenersAttached = false
    val observer = view.viewTreeObserver
    if (observer.isAlive) {
      observer.removeOnScrollChangedListener(scrollListener)
      observer.removeOnGlobalLayoutListener(globalLayoutListener)
    }
  }

  companion object {
    private const val INITIAL_CLIP_PAD_DP = 48f
    private const val MIN_OFFSCREEN_EXCESS_DP = 200f
    private const val PREHEAT_TRIGGER_DP = 240f
    private const val OFFSCREEN_TRIGGER_DP = 480f
    private const val EXPAND_BUFFER_DP = 560f
  }
}
