package sh.paseo.windowlayout

import android.app.Activity
import android.content.Context
import androidx.core.content.ContextCompat
import androidx.core.util.Consumer
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowLayoutInfo
import com.facebook.react.uimanager.PixelUtil
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

/**
 * Publishes the window's fold divisions in the payload shape of the iOS probe, so the shared
 * JS window layout places panels on either side of a half-opened fold.
 *
 * Android reports folds through Jetpack WindowManager rather than layout guides, so the other
 * iOS fields (vertical bar, bar guides, occlusions) keep their "none" values.
 */
class WindowLayoutView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onGeometryChange by EventDispatcher()
  private var tracker: WindowInfoTrackerCallbackAdapter? = null
  private var trackedActivity: Activity? = null
  private var folds: List<Fold> = emptyList()
  private var previousPayload: Map<String, Any>? = null
  private val location = IntArray(2)

  private val layoutListener = Consumer<WindowLayoutInfo> { info ->
    folds = info.displayFeatures.filterIsInstance<FoldingFeature>().map { feature ->
      val bounds = feature.bounds
      Fold(
        bounds = PxRect(bounds.left, bounds.top, bounds.right, bounds.bottom),
        vertical = feature.orientation == FoldingFeature.Orientation.VERTICAL,
        separating = feature.isSeparating,
      )
    }
    publish()
  }

  init {
    isClickable = false
    isFocusable = false
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    previousPayload = null
    startTracking()
    publish()
  }

  override fun onDetachedFromWindow() {
    stopTracking()
    super.onDetachedFromWindow()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    publish()
  }

  private fun startTracking() {
    val activity = appContext.currentActivity ?: return
    if (trackedActivity === activity) return
    stopTracking()
    val adapter = WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(activity))
    adapter.addWindowLayoutInfoListener(activity, ContextCompat.getMainExecutor(activity), layoutListener)
    tracker = adapter
    trackedActivity = activity
  }

  private fun stopTracking() {
    tracker?.removeWindowLayoutInfoListener(layoutListener)
    tracker = null
    trackedActivity = null
    folds = emptyList()
  }

  private fun publish() {
    if (!isAttachedToWindow || width <= 0 || height <= 0) return
    getLocationInWindow(location)
    val divisions =
      resolveFoldDivisions(
        folds = folds,
        viewLeft = location[0],
        viewTop = location[1],
        viewWidth = width,
        viewHeight = height,
        minExtentPx = PixelUtil.toPixelFromDIP(FOLD_DIVISION_MIN_EXTENT_DP).toInt(),
      )
    // Expo events carry no null values; the JS provider fills in the missing vertical bar.
    val payload: Map<String, Any> =
      mapOf(
        "bounds" to rect(PxRect(0, 0, width, height)),
        "verticalBarEdge" to "none",
        "occlusions" to emptyList<Map<String, Double>>(),
        "divisions" to divisions.map(::rect),
      )
    if (payload == previousPayload) return
    previousPayload = payload
    onGeometryChange(payload)
  }

  private fun rect(frame: PxRect): Map<String, Double> =
    mapOf(
      "x" to PixelUtil.toDIPFromPixel(frame.left.toFloat()).toDouble(),
      "y" to PixelUtil.toDIPFromPixel(frame.top.toFloat()).toDouble(),
      "width" to PixelUtil.toDIPFromPixel((frame.right - frame.left).toFloat()).toDouble(),
      "height" to PixelUtil.toDIPFromPixel((frame.bottom - frame.top).toFloat()).toDouble(),
    )

  private companion object {
    /** Keeps text and controls this far clear of a crease, half on each side. */
    const val FOLD_DIVISION_MIN_EXTENT_DP = 24f
  }
}
