package sh.paseo.windowlayout

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.content.res.Configuration
import android.view.View
import android.view.ViewTreeObserver
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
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

private data class WindowLayoutMeasurementPx(
  val windowBoundsPx: RectPx,
  val viewFrameInWindowPx: RectPx,
  val insetsPx: InsetsPx,
)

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
  private var attachedViewTreeObserver: ViewTreeObserver? = null
  private val globalLayoutListener = ViewTreeObserver.OnGlobalLayoutListener {
    publish()
  }

  init {
    isClickable = false
    isFocusable = false
    importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      if (!hasPendingWindowLayout(resolveActivity())) {
        publish(insets)
      }
      insets
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    previousPayload = null
    attachGlobalLayoutListener()
    startWindowInfoCollection()
    ViewCompat.requestApplyInsets(this)
    publish()
  }

  override fun onDetachedFromWindow() {
    detachGlobalLayoutListener()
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
    // re-apply insets so onLayout / onGlobalLayout collects settled bounds, insets, and fontScale.
    ViewCompat.requestApplyInsets(this)
  }

  private fun attachGlobalLayoutListener() {
    detachGlobalLayoutListener()
    val observer = viewTreeObserver
    if (observer.isAlive) {
      observer.addOnGlobalLayoutListener(globalLayoutListener)
      attachedViewTreeObserver = observer
    }
  }

  private fun detachGlobalLayoutListener() {
    val observer = attachedViewTreeObserver
    if (observer != null && observer.isAlive) {
      observer.removeOnGlobalLayoutListener(globalLayoutListener)
    } else if (viewTreeObserver.isAlive) {
      viewTreeObserver.removeOnGlobalLayoutListener(globalLayoutListener)
    }
    attachedViewTreeObserver = null
  }

  private fun hasPendingWindowLayout(activity: Activity?): Boolean {
    val decorView = activity?.window?.decorView ?: rootView
    if (decorView?.isLayoutRequested == true) {
      return true
    }
    val contentView = activity?.findViewById<View>(android.R.id.content)
    return contentView?.isLayoutRequested == true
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

  private fun readWindowBoundsAndInsetsPx(
    dispatchedInsets: WindowInsetsCompat?,
  ): WindowLayoutMeasurementPx? {
    if (width <= 0 || height <= 0) {
      return null
    }
    val activity = resolveActivity()
    val decorView = activity?.window?.decorView ?: rootView
    val rootWidth = decorView?.width ?: 0
    val rootHeight = decorView?.height ?: 0
    if (rootWidth <= 0 || rootHeight <= 0) {
      return null
    }

    val location = IntArray(2)
    getLocationInWindow(location)
    val viewFrameInWindowPx = RectPx(
      left = location[0],
      top = location[1],
      right = location[0] + width,
      bottom = location[1] + height,
    )

    // Skip mid-rotation/resize passes where android.R.id.content has already updated its bounds
    // (or margins) but Fabric has not yet committed WindowLayoutView's matching layout.
    val contentView = activity?.findViewById<View>(android.R.id.content)
    if (contentView != null && contentView.width > 0 && contentView.height > 0) {
      val contentLocation = IntArray(2)
      contentView.getLocationInWindow(contentLocation)
      val contentRight = contentLocation[0] + contentView.width
      val contentBottom = contentLocation[1] + contentView.height
      if (
        viewFrameInWindowPx.left < contentLocation[0] ||
          viewFrameInWindowPx.top < contentLocation[1] ||
          viewFrameInWindowPx.right > contentRight ||
          viewFrameInWindowPx.bottom > contentBottom
      ) {
        return null
      }
    }

    // Read live unconsumed window-level insets from the decorView (unaffected by ancestors
    // such as SafeAreaProvider consuming dispatched insets) so bounds and insets always belong
    // to the same layout pass.
    val rootInsets =
      decorView?.let { ViewCompat.getRootWindowInsets(it) }
        ?: ViewCompat.getRootWindowInsets(this)
        ?: dispatchedInsets
        ?: return null

    return WindowLayoutMeasurementPx(
      windowBoundsPx = RectPx(0, 0, rootWidth, rootHeight),
      viewFrameInWindowPx = viewFrameInWindowPx,
      insetsPx = extractSafeAreaInsetsPx(rootInsets),
    )
  }

  private fun publish(dispatchedInsets: WindowInsetsCompat? = null) {
    if (!isAttachedToWindow) return
    val measurement = readWindowBoundsAndInsetsPx(dispatchedInsets) ?: return
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = measurement.windowBoundsPx,
      insetsPx = measurement.insetsPx,
      separatingFoldBoundsPx = separatingFoldBoundsPx,
      density = resources.displayMetrics.density,
      fontScale = resources.configuration.fontScale,
      viewFrameInWindowPx = measurement.viewFrameInWindowPx,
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
