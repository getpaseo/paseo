package sh.paseo.windowlayout

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowMetricsCalculator
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class PaseoWindowLayoutModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PaseoWindowLayout")
    View(WindowLayoutView::class) {
      Events("onGeometryChange")
    }
  }
}

class WindowLayoutView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val onGeometryChange by EventDispatcher<Map<String, Any?>>()
  private var separatingFoldBoundsPx: List<RectPx> = emptyList()
  private var previousPayload: WindowGeometryPayload? = null
  private var windowInfoScope: CoroutineScope? = null

  init {
    isClickable = false
    isFocusable = false
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      publish(insets)
      insets
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    previousPayload = null
    startWindowInfoCollection()
    ViewCompat.requestApplyInsets(this)
    publish()
  }

  override fun onDetachedFromWindow() {
    stopWindowInfoCollection()
    previousPayload = null
    super.onDetachedFromWindow()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    publish()
  }

  override fun onConfigurationChanged(newConfig: Configuration?) {
    super.onConfigurationChanged(newConfig)
    // Do not publish mid-rotation before the layout pass and insets settle; ask Android to
    // run insets + layout so publish() collects bounds and insets from the same settled pass.
    ViewCompat.requestApplyInsets(this)
    requestLayout()
  }

  private fun startWindowInfoCollection() {
    stopWindowInfoCollection()
    val activity = resolveActivity() ?: return
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    windowInfoScope = scope
    scope.launch {
      WindowInfoTracker.getOrCreate(activity)
        .windowLayoutInfo(activity)
        .collect { layoutInfo ->
          separatingFoldBoundsPx = layoutInfo.displayFeatures
            .filterIsInstance<FoldingFeature>()
            .filter { it.isSeparating }
            .map { feature ->
              val rect = feature.bounds
              RectPx(rect.left, rect.top, rect.right, rect.bottom)
            }
          publish()
        }
    }
  }

  private fun stopWindowInfoCollection() {
    windowInfoScope?.cancel()
    windowInfoScope = null
  }

  private fun resolveActivity(): Activity? {
    appContext.currentActivity?.let { return it }
    var current: Context? = context
    while (current is ContextWrapper) {
      if (current is Activity) return current
      current = current.baseContext
    }
    return null
  }

  private fun readWindowBoundsAndInsetsPx(dispatchedInsets: WindowInsetsCompat?): Pair<RectPx, InsetsPx>? {
    val activity = resolveActivity()
    val windowBoundsPx = if (activity != null) {
      val metricsBounds = WindowMetricsCalculator.getOrCreate()
        .computeCurrentWindowMetrics(activity)
        .bounds
      if (metricsBounds.width() > 0 && metricsBounds.height() > 0) {
        RectPx(
          metricsBounds.left,
          metricsBounds.top,
          metricsBounds.right,
          metricsBounds.bottom,
        )
      } else {
        RectPx(0, 0, width, height)
      }
    } else {
      RectPx(0, 0, width, height)
    }

    // Read live unconsumed window-level insets from the decorView (unaffected by ancestors
    // such as SafeAreaProvider consuming dispatched insets) so bounds and insets always belong
    // to the same layout pass.
    val rootInsets =
      activity?.window?.decorView?.let { ViewCompat.getRootWindowInsets(it) }
        ?: ViewCompat.getRootWindowInsets(this)
        ?: dispatchedInsets
        ?: return null

    return Pair(windowBoundsPx, extractSafeAreaInsetsPx(rootInsets))
  }

  private fun publish(dispatchedInsets: WindowInsetsCompat? = null) {
    if (!isAttachedToWindow) return
    val (windowBoundsPx, insetsPx) = readWindowBoundsAndInsetsPx(dispatchedInsets) ?: return
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = windowBoundsPx,
      insetsPx = insetsPx,
      separatingFoldBoundsPx = separatingFoldBoundsPx,
      density = resources.displayMetrics.density,
      fontScale = resources.configuration.fontScale,
    ) ?: return
    if (payload == previousPayload) return
    previousPayload = payload
    onGeometryChange(payload.toEventMap())
  }

  private fun extractSafeAreaInsetsPx(insets: WindowInsetsCompat): InsetsPx {
    val safe = insets.getInsets(
      WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
    )
    return InsetsPx(
      top = safe.top,
      right = safe.right,
      bottom = safe.bottom,
      left = safe.left,
    )
  }
}
