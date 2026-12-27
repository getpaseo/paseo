package sh.paseo.switchcover

import android.content.Context
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import android.widget.ProgressBar
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UIManager
import com.facebook.react.bridge.UIManagerListener
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.uimanager.PointerEvents
import com.facebook.react.uimanager.ReactPointerEventsView
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.types.ColorCompat
import expo.modules.kotlin.views.ExpoView
import java.util.WeakHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Mount-synchronized native workspace switch cover for Android Fabric.
 *
 * `cover(switchId)` synchronously posts to the main Looper (FIFO ahead of the React render and
 * drawer close slide) so the opaque overlay covers the deck immediately. `SwitchMountMarker`
 * records `noteMounted(switchId, liftOnMount)` when attached inside `T_dest`'s mount transaction,
 * and `UIManagerListener.didMountItems` lifts the overlay atomically inside `DISPATCH_UI` before
 * `CALLBACK_TRAVERSAL` draws — eliminating Reanimated's extra `CF + 1` cover-lift frame with zero
 * old-workspace flashes.
 */
class PaseoSwitchCoverModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PaseoSwitchCover")

    Function("cover") { switchId: Int ->
      SwitchCoverCoordinator.forAppContext(appContext).dispatchCover(switchId)
    }

    Function("requestUncover") { switchId: Int, force: Boolean ->
      SwitchCoverCoordinator.forAppContext(appContext).dispatchRequestUncover(switchId, force)
    }

    OnDestroy {
      SwitchCoverCoordinator.remove(appContext)?.dispatchDestroy()
    }

    View(SwitchCoverHostView::class) {
      Name("SwitchCoverHostView")

      Prop("coverColor") { view: SwitchCoverHostView, color: Color ->
        view.setCoverColor(ColorCompat.toArgb(color))
      }

      Prop("spinnerColor") { view: SwitchCoverHostView, color: Color ->
        view.setSpinnerColor(ColorCompat.toArgb(color))
      }

      GroupView<SwitchCoverHostView> {
        AddChildView<View> { parent, child, index ->
          parent.addDeckChild(child, index)
        }
        GetChildCount { parent ->
          parent.deckChildCount()
        }
        GetChildViewAt<View> { parent, index ->
          parent.getDeckChildAt(index)
        }
        RemoveChildViewAt { parent, index ->
          parent.removeDeckChildAt(index)
        }
        RemoveChildView<View> { parent, child ->
          parent.removeDeckChild(child)
        }
      }
    }

    View(SwitchMountMarker::class) {
      Name("SwitchMountMarker")

      Prop("switchId") { view: SwitchMountMarker, switchId: Int ->
        view.switchId = switchId
      }

      Prop("liftOnMount") { view: SwitchMountMarker, liftOnMount: Boolean ->
        view.liftOnMount = liftOnMount
      }

      OnViewDidUpdateProps { view: SwitchMountMarker ->
        view.reportMountIfAttached()
      }
    }
  }
}

internal interface SwitchCoverHost {
  val isCovering: Boolean
  val activeSwitchId: Int
  fun cover(switchId: Int)
  fun requestUncover(switchId: Int, force: Boolean)
  fun noteMounted(switchId: Int, liftOnMount: Boolean)
  fun onDidMountItems(pendingUncoverSwitchId: Int)
  fun destroyCoverState()
}

internal class SwitchCoverCoordinator(
  private val enqueueOnMain: (() -> Unit) -> Unit = Companion::runOnMainFifo,
) {
  private var host: SwitchCoverHost? = null
  // Cross-thread slot written synchronously on the JS thread before posting to mainHandler so an
  // already-running CF doFrame() can observe requestUncover(switchId, false) inside didMountItems()
  // instead of waiting for the queued runnable after draw (CF + 1).
  private val pendingUncoverSwitchId = AtomicInteger(0)

  fun attachHost(view: SwitchCoverHost) {
    host = view
  }

  fun detachHost(view: SwitchCoverHost) {
    if (host === view) {
      host = null
    }
  }

  fun dispatchCover(switchId: Int) {
    if (switchId > 0) {
      pendingUncoverSwitchId.set(0)
    }
    enqueueOnMain { host?.cover(switchId) }
  }

  fun dispatchRequestUncover(switchId: Int, force: Boolean) {
    if (!force && switchId > 0) {
      pendingUncoverSwitchId.set(switchId)
    }
    enqueueOnMain { host?.requestUncover(switchId, force) }
  }

  fun dispatchDestroy() {
    enqueueOnMain { destroy() }
  }

  fun noteMounted(switchId: Int, liftOnMount: Boolean) {
    host?.noteMounted(switchId, liftOnMount)
  }

  fun onDidMountItems() {
    val activeHost = host ?: return
    val activeId = activeHost.activeSwitchId
    val pendingUncover =
      if (activeHost.isCovering && activeId > 0 && pendingUncoverSwitchId.compareAndSet(activeId, 0)) {
        activeId
      } else {
        0
      }
    activeHost.onDidMountItems(pendingUncover)
  }

  fun destroy() {
    pendingUncoverSwitchId.set(0)
    host?.destroyCoverState()
    host = null
  }

  companion object {
    private val lock = Any()
    private val byAppContext = WeakHashMap<AppContext, SwitchCoverCoordinator>()
    private val mainHandler by lazy { Handler(Looper.getMainLooper()) }

    private fun runOnMainFifo(action: () -> Unit) {
      if (Looper.myLooper() == Looper.getMainLooper()) {
        action()
      } else {
        mainHandler.post(action)
      }
    }

    fun forAppContext(appContext: AppContext): SwitchCoverCoordinator =
      synchronized(lock) {
        byAppContext.getOrPut(appContext) { SwitchCoverCoordinator() }
      }

    fun remove(appContext: AppContext): SwitchCoverCoordinator? =
      synchronized(lock) {
        byAppContext.remove(appContext)
      }
  }
}

/**
 * Full-bleed native overlay implementing [ReactPointerEventsView] so React Native's
 * `TouchTargetHelper` skips it when uncovered (`PointerEvents.NONE`) and blocks all touches to
 * the underlying deck while covered (`PointerEvents.BOX_ONLY`).
 */
internal class CoverMaskOverlayView(context: Context) : FrameLayout(context), ReactPointerEventsView {
  var blockingTouches: Boolean = false

  override val pointerEvents: PointerEvents
    get() = if (blockingTouches) PointerEvents.BOX_ONLY else PointerEvents.NONE

  override fun onInterceptTouchEvent(ev: MotionEvent?): Boolean = blockingTouches

  override fun onTouchEvent(event: MotionEvent?): Boolean = blockingTouches
}

/**
 * Owns the native deck container, opaque mask overlay, and centered spinner views and applies
 * visibility, touch interception, and TalkBack accessibility flags together.
 */
internal class SwitchCoverOverlayViews(context: Context) {
  val deckContainer = FrameLayout(context).apply {
    clipChildren = false
    clipToPadding = false
  }

  val spinner = ProgressBar(context, null, android.R.attr.progressBarStyleSmall).apply {
    isIndeterminate = true
    visibility = View.GONE
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  val maskOverlay = CoverMaskOverlayView(context).apply {
    alpha = 0f
    visibility = View.GONE
    isClickable = false
    isFocusable = false
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    addView(
      spinner,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.WRAP_CONTENT,
        FrameLayout.LayoutParams.WRAP_CONTENT,
        Gravity.CENTER,
      ),
    )
  }

  fun setCoverColor(argb: Int) {
    maskOverlay.setBackgroundColor(argb)
  }

  fun setSpinnerColor(argb: Int) {
    spinner.indeterminateTintList = ColorStateList.valueOf(argb)
  }

  fun showCover(hostWidth: Int, hostHeight: Int) {
    maskOverlay.blockingTouches = true
    maskOverlay.isClickable = true
    maskOverlay.isFocusable = true
    maskOverlay.alpha = 1f
    maskOverlay.visibility = View.VISIBLE
    spinner.visibility = View.GONE
    deckContainer.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    maskOverlay.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
    if (hostWidth > 0 && hostHeight > 0) {
      layoutOverlay(hostWidth, hostHeight)
    }
  }

  fun hideCover() {
    maskOverlay.blockingTouches = false
    maskOverlay.isClickable = false
    maskOverlay.isFocusable = false
    maskOverlay.alpha = 0f
    maskOverlay.visibility = View.GONE
    spinner.visibility = View.GONE
    deckContainer.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    maskOverlay.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
  }

  fun showSpinner(hostWidth: Int, hostHeight: Int) {
    spinner.visibility = View.VISIBLE
    if (hostWidth > 0 && hostHeight > 0) {
      layoutOverlay(hostWidth, hostHeight)
    }
  }

  fun hasNonZeroDeckBounds(hostWidth: Int, hostHeight: Int): Boolean {
    if (hostWidth <= 0 || hostHeight <= 0 || deckContainer.width <= 0 || deckContainer.height <= 0) {
      return false
    }
    if (deckContainer.childCount > 0) {
      val firstChild = deckContainer.getChildAt(0)
      return firstChild.width > 0 && firstChild.height > 0
    }
    return true
  }

  fun measureOverlay(width: Int, height: Int) {
    maskOverlay.measure(
      View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
    )
  }

  fun layoutOverlay(width: Int, height: Int) {
    measureOverlay(width, height)
    maskOverlay.layout(0, 0, width, height)
  }
}

@OptIn(UnstableReactNativeAPI::class)
class SwitchCoverHostView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext), SwitchCoverEffects, SwitchCoverHost, UIManagerListener {
  private val coordinator = SwitchCoverCoordinator.forAppContext(appContext)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val stateMachine = SwitchCoverStateMachine(this)
  internal val overlay = SwitchCoverOverlayViews(context)

  private var registeredUiManager: UIManager? = null
  private var preDrawListener: ViewTreeObserver.OnPreDrawListener? = null

  private val spinnerRunnable = Runnable {
    stateMachine.onSpinnerTimerFired()
  }

  init {
    clipChildren = false
    clipToPadding = false
    addView(overlay.deckContainer)
    addView(overlay.maskOverlay)
  }

  fun setCoverColor(argb: Int) {
    overlay.setCoverColor(argb)
  }

  fun setSpinnerColor(argb: Int) {
    overlay.setSpinnerColor(argb)
  }

  fun addDeckChild(child: View, index: Int) {
    val safeIndex = index.coerceIn(0, overlay.deckContainer.childCount)
    overlay.deckContainer.addView(child, safeIndex)
  }

  fun deckChildCount(): Int = overlay.deckContainer.childCount

  fun getDeckChildAt(index: Int): View? =
    if (index in 0 until overlay.deckContainer.childCount) overlay.deckContainer.getChildAt(index) else null

  fun removeDeckChildAt(index: Int) {
    if (index in 0 until overlay.deckContainer.childCount) {
      overlay.deckContainer.removeViewAt(index)
    }
  }

  fun removeDeckChild(child: View) {
    overlay.deckContainer.removeView(child)
  }

  override val isCovering: Boolean
    get() = stateMachine.isCovering

  override val activeSwitchId: Int
    get() = stateMachine.activeSwitchId

  override fun cover(switchId: Int) {
    stateMachine.cover(switchId)
  }

  override fun requestUncover(switchId: Int, force: Boolean) {
    stateMachine.requestUncover(switchId, force)
  }

  override fun noteMounted(switchId: Int, liftOnMount: Boolean) {
    stateMachine.noteMounted(switchId, liftOnMount)
  }

  override fun onDidMountItems(pendingUncoverSwitchId: Int) {
    stateMachine.onDidMountItems(pendingUncoverSwitchId)
  }

  override fun destroyCoverState() {
    unregisterUiManagerListener()
    stateMachine.reset()
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    val width = MeasureSpec.getSize(widthMeasureSpec)
    val height = MeasureSpec.getSize(heightMeasureSpec)
    setMeasuredDimension(width, height)
    if (width > 0 && height > 0) {
      overlay.measureOverlay(width, height)
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    val width = right - left
    val height = bottom - top
    // Lay out deckContainer to full host bounds without re-measuring Fabric-managed React children.
    overlay.deckContainer.layout(0, 0, width, height)
    if (width > 0 && height > 0) {
      overlay.layoutOverlay(width, height)
      stateMachine.onPreDrawOrLayout()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    coordinator.attachHost(this)
    registerUiManagerListener()
  }

  override fun onDetachedFromWindow() {
    destroyCoverState()
    coordinator.detachHost(this)
    super.onDetachedFromWindow()
  }

  // MARK: - SwitchCoverEffects

  override fun showCover() {
    overlay.showCover(width, height)
  }

  override fun hideCover() {
    overlay.hideCover()
  }

  override fun showSpinner() {
    overlay.showSpinner(width, height)
  }

  override fun scheduleSpinner(delayMs: Long) {
    mainHandler.removeCallbacks(spinnerRunnable)
    mainHandler.postDelayed(spinnerRunnable, delayMs)
  }

  override fun cancelSpinner() {
    mainHandler.removeCallbacks(spinnerRunnable)
  }

  override fun hasNonZeroDeckBounds(): Boolean = overlay.hasNonZeroDeckBounds(width, height)

  override fun registerPreDrawListener() {
    if (preDrawListener != null) return
    val listener = ViewTreeObserver.OnPreDrawListener {
      stateMachine.onPreDrawOrLayout()
      true
    }
    preDrawListener = listener
    viewTreeObserver.addOnPreDrawListener(listener)
  }

  override fun cancelPreDrawListener() {
    val listener = preDrawListener ?: return
    preDrawListener = null
    val observer = viewTreeObserver
    if (observer.isAlive) {
      observer.removeOnPreDrawListener(listener)
    }
  }

  // MARK: - UIManagerListener (Fabric DISPATCH_UI)

  override fun willDispatchViewUpdates(uiManager: UIManager) = Unit

  override fun willMountItems(uiManager: UIManager) = Unit

  override fun didMountItems(uiManager: UIManager) {
    coordinator.onDidMountItems()
  }

  override fun didDispatchMountItems(uiManager: UIManager) = Unit

  override fun didScheduleMountItems(uiManager: UIManager) = Unit

  private fun registerUiManagerListener() {
    if (registeredUiManager != null) return
    val reactContext = (appContext.reactContext as? ReactContext) ?: (context as? ReactContext) ?: return
    val uiManager = UIManagerHelper.getUIManager(reactContext, UIManagerType.FABRIC) ?: return
    uiManager.addUIManagerEventListener(this)
    registeredUiManager = uiManager
  }

  private fun unregisterUiManagerListener() {
    val uiManager = registeredUiManager ?: return
    registeredUiManager = null
    uiManager.removeUIManagerEventListener(this)
  }
}

/**
 * Zero-size Fabric marker rendered inside `WorkspaceGate` during `T_dest` commit.
 *
 * Only reports `noteMounted` once attached to the window so Fabric view pre-allocation never
 * triggers a false mount signal before `T_dest`'s `INSTRUCTION_INSERT` runs.
 */
class SwitchMountMarker(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext) {
  private val coordinator = SwitchCoverCoordinator.forAppContext(appContext)

  var switchId: Int = 0
  var liftOnMount: Boolean = false

  init {
    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
  }

  fun reportMountIfAttached() {
    if (!isAttachedToWindow || switchId <= 0) return
    coordinator.noteMounted(switchId, liftOnMount)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    reportMountIfAttached()
  }
}
