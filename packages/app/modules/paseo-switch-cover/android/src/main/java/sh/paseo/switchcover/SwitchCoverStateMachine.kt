package sh.paseo.switchcover

/** Side-effect boundary driven by [SwitchCoverStateMachine] on the UI thread. */
interface SwitchCoverEffects {
  fun showCover()
  fun hideCover()
  fun showSpinner()
  fun scheduleSpinner(delayMs: Long)
  fun cancelSpinner()
  fun hasNonZeroDeckBounds(): Boolean
  fun registerPreDrawListener()
  fun cancelPreDrawListener()
}

/**
 * Pure UI-thread state machine for the mount-synchronized workspace switch cover.
 *
 * Guarantees zero old-workspace flashes:
 * - A non-force `requestUncover(switchId, false)` before `T_dest` mounts (`before_cf`) is held
 *   until `SwitchMountMarker(switchId)` mounts and `onDidMountItems()` completes before draw.
 * - Rapid double-taps (`42 -> 43`) advance `activeSwitchId` without uncovering or restarting the
 *   spinner delay, ignoring stale `42` mount markers and uncovers.
 * - Non-ready destinations (`liftOnMount = false`) stay covered (showing the spinner after 180 ms)
 *   until a matching `requestUncover(switchId, false)` arrives after mount.
 * - Zero-sized layouts defer lifting to the pre-draw/layout fallback until non-zero bounds exist.
 */
class SwitchCoverStateMachine(
  private val effects: SwitchCoverEffects,
  private val spinnerDelayMs: Long = DEFAULT_SPINNER_DELAY_MS,
) {
  companion object {
    const val DEFAULT_SPINNER_DELAY_MS: Long = 180L
  }

  var activeSwitchId: Int = 0
    private set
  var isCovering: Boolean = false
    private set
  var isSpinnerVisible: Boolean = false
    private set
  var mountedSwitchId: Int = 0
    private set
  var mountedLiftOnMount: Boolean = false
    private set
  var liftRequestedSwitchId: Int = 0
    private set

  private var pendingLayoutLift: Boolean = false

  fun cover(switchId: Int) {
    if (switchId <= 0) return
    if (isCovering && switchId < activeSwitchId) return

    val wasCovering = isCovering
    activeSwitchId = switchId
    isCovering = true
    mountedSwitchId = 0
    mountedLiftOnMount = false
    liftRequestedSwitchId = 0
    cancelPendingLayoutLift()

    if (!wasCovering) {
      isSpinnerVisible = false
      effects.showCover()
      effects.scheduleSpinner(spinnerDelayMs)
    }
  }

  fun onSpinnerTimerFired() {
    if (!isCovering || isSpinnerVisible) return
    isSpinnerVisible = true
    effects.showSpinner()
  }

  fun noteMounted(switchId: Int, liftOnMount: Boolean) {
    if (!isCovering || switchId <= 0 || switchId != activeSwitchId) return
    mountedSwitchId = switchId
    if (liftOnMount) {
      mountedLiftOnMount = true
    }
  }

  fun requestUncover(switchId: Int, force: Boolean) {
    if (!isCovering) return
    if (force) {
      if (switchId <= 0 || activeSwitchId <= switchId) {
        liftNow()
      }
      return
    }
    if (switchId != activeSwitchId) return
    liftRequestedSwitchId = switchId
    if (mountedSwitchId == activeSwitchId) {
      tryLiftOrDeferToLayout()
    }
  }

  fun onDidMountItems() {
    if (!isCovering) return
    if (!canLiftActiveSwitch()) return
    tryLiftOrDeferToLayout()
  }

  fun onPreDrawOrLayout() {
    if (!pendingLayoutLift) return
    if (!isCovering || !canLiftActiveSwitch()) {
      cancelPendingLayoutLift()
      return
    }
    if (effects.hasNonZeroDeckBounds()) {
      liftNow()
    }
  }

  fun reset() {
    activeSwitchId = 0
    isCovering = false
    isSpinnerVisible = false
    mountedSwitchId = 0
    mountedLiftOnMount = false
    liftRequestedSwitchId = 0
    pendingLayoutLift = false
    effects.cancelSpinner()
    effects.cancelPreDrawListener()
    effects.hideCover()
  }

  private fun canLiftActiveSwitch(): Boolean =
    mountedSwitchId == activeSwitchId &&
      (mountedLiftOnMount || liftRequestedSwitchId == activeSwitchId)

  private fun tryLiftOrDeferToLayout() {
    if (effects.hasNonZeroDeckBounds()) {
      liftNow()
    } else if (!pendingLayoutLift) {
      pendingLayoutLift = true
      effects.registerPreDrawListener()
    }
  }

  private fun cancelPendingLayoutLift() {
    if (pendingLayoutLift) {
      pendingLayoutLift = false
      effects.cancelPreDrawListener()
    }
  }

  private fun liftNow() {
    activeSwitchId = 0
    isCovering = false
    isSpinnerVisible = false
    mountedSwitchId = 0
    mountedLiftOnMount = false
    liftRequestedSwitchId = 0
    pendingLayoutLift = false
    effects.cancelSpinner()
    effects.cancelPreDrawListener()
    effects.hideCover()
  }
}
