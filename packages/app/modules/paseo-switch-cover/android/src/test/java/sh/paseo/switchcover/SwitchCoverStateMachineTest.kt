package sh.paseo.switchcover

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SwitchCoverStateMachineTest {
  private class RecordingEffects : SwitchCoverEffects {
    var deckHasNonZeroBounds = true
    var coverVisible = false
    var spinnerVisible = false
    var spinnerScheduledCount = 0
    var spinnerCancelledCount = 0
    var lastScheduledDelayMs: Long? = null
    var preDrawRegistered = false

    override fun showCover() {
      coverVisible = true
    }

    override fun hideCover() {
      coverVisible = false
      spinnerVisible = false
    }

    override fun showSpinner() {
      spinnerVisible = true
    }

    override fun scheduleSpinner(delayMs: Long) {
      spinnerScheduledCount += 1
      lastScheduledDelayMs = delayMs
    }

    override fun cancelSpinner() {
      spinnerCancelledCount += 1
    }

    override fun hasNonZeroDeckBounds(): Boolean = deckHasNonZeroBounds

    override fun registerPreDrawListener() {
      preDrawRegistered = true
    }

    override fun cancelPreDrawListener() {
      preDrawRegistered = false
    }
  }

  @Test
  fun beforeCfRequestUncoverHoldsUntilDestinationMountsAndDidMountItemsLifts() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    assertTrue(effects.coverVisible)
    assertEquals(180L, effects.lastScheduledDelayMs)

    // before_cf: JS calls requestUncover(42, force=false) before T_dest mounts.
    sm.requestUncover(42, force = false)
    assertTrue("Cover must remain opaque before T_dest mounts", effects.coverVisible)

    // Unrelated mount transaction (without marker 42) must not lift.
    sm.onDidMountItems()
    assertTrue(effects.coverVisible)

    // Inside CF DISPATCH_UI: SwitchMountMarker(42) runs during IntBufferBatchMountItem.execute().
    // Must wait for didMountItems() so all sibling views and layout complete first.
    sm.noteMounted(42, liftOnMount = false)
    assertTrue("Must not lift mid-transaction before didMountItems", effects.coverVisible)

    // End of CF DISPATCH_UI before draw: lifts atomically and cancels spinner.
    sm.onDidMountItems()
    assertFalse(effects.coverVisible)
    assertFalse(effects.spinnerVisible)
    assertEquals(1, effects.spinnerCancelledCount)
  }

  @Test
  fun didMountItemsLiftsDirectlyWhenLiftOnMountIsTrue() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.noteMounted(42, liftOnMount = true)
    assertTrue(effects.coverVisible)

    sm.onDidMountItems()
    assertFalse(effects.coverVisible)
    assertEquals(1, effects.spinnerCancelledCount)
  }

  @Test
  fun rapidDoubleTapIgnoresStaleMarkerAndUncoverWithoutRestartingSpinner() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    assertEquals(1, effects.spinnerScheduledCount)

    // Rapid second tap replaces 42 with 43 without uncovering or restarting the spinner delay.
    sm.cover(43)
    assertTrue(effects.coverVisible)
    assertEquals(1, effects.spinnerScheduledCount)

    // Stale marker 42 and stale uncover 42 are completely ignored.
    sm.noteMounted(42, liftOnMount = true)
    sm.requestUncover(42, force = false)
    sm.onDidMountItems()
    assertTrue("Stale switch 42 must never lift cover for active switch 43", effects.coverVisible)

    // Switch 43 mounts and lifts cleanly.
    sm.noteMounted(43, liftOnMount = true)
    sm.onDidMountItems()
    assertFalse(effects.coverVisible)
  }

  @Test
  fun forceUncoverLiftsImmediatelyForActiveOrOlderSwitchAndIgnoresStaleForce() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.cover(43)

    // Stale force uncover for 42 must NOT lift active switch 43.
    sm.requestUncover(42, force = true)
    assertTrue(effects.coverVisible)

    // Force uncover for 43 lifts immediately even without SwitchMountMarker.
    sm.requestUncover(43, force = true)
    assertFalse(effects.coverVisible)
    assertEquals(1, effects.spinnerCancelledCount)
  }

  @Test
  fun nonReadyDestinationStaysCoveredShowsSpinnerAt180msAndLiftsOnLaterUncover() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.noteMounted(42, liftOnMount = false)
    sm.onDidMountItems()
    assertTrue("Non-ready destination must stay covered", effects.coverVisible)
    assertFalse(effects.spinnerVisible)

    // 180 ms timer fires while still covered -> spinner appears.
    sm.onSpinnerTimerFired()
    assertTrue(effects.spinnerVisible)
    assertTrue(effects.coverVisible)

    // Destination later becomes ready -> requestUncover lifts immediately because mountedSwitchId == 42.
    sm.requestUncover(42, force = false)
    assertFalse(effects.coverVisible)
    assertFalse(effects.spinnerVisible)
  }

  @Test
  fun spinnerTimerFiredAfterLiftIsIgnored() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.noteMounted(42, liftOnMount = true)
    sm.onDidMountItems()
    assertFalse(effects.coverVisible)

    sm.onSpinnerTimerFired()
    assertFalse(effects.spinnerVisible)
    assertFalse(effects.coverVisible)
  }

  @Test
  fun zeroSizeDeckDefersLiftToPreDrawFallbackAndCancelsIfReplaced() {
    val effects = RecordingEffects()
    effects.deckHasNonZeroBounds = false
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.noteMounted(42, liftOnMount = true)
    sm.onDidMountItems()

    assertTrue("Must not lift while deck has zero bounds", effects.coverVisible)
    assertTrue(effects.preDrawRegistered)

    // PreDraw fires while still zero-sized -> stays covered.
    sm.onPreDrawOrLayout()
    assertTrue(effects.coverVisible)

    // Bounds become non-zero -> PreDraw lifts and unregisters listener.
    effects.deckHasNonZeroBounds = true
    sm.onPreDrawOrLayout()
    assertFalse(effects.coverVisible)
    assertFalse(effects.preDrawRegistered)

    // Starting a new switch while waiting for pre-draw cancels the pending fallback.
    effects.deckHasNonZeroBounds = false
    sm.cover(44)
    sm.noteMounted(44, liftOnMount = true)
    sm.onDidMountItems()
    assertTrue(effects.preDrawRegistered)

    sm.cover(45)
    assertFalse(effects.preDrawRegistered)
    effects.deckHasNonZeroBounds = true
    sm.onPreDrawOrLayout()
    assertTrue("Switch 45 has not mounted yet", effects.coverVisible)
  }

  private class StateMachineHost(
    val sm: SwitchCoverStateMachine,
  ) : SwitchCoverHost {
    override val isCovering: Boolean
      get() = sm.isCovering

    override val activeSwitchId: Int
      get() = sm.activeSwitchId

    override fun cover(switchId: Int) = sm.cover(switchId)

    override fun requestUncover(switchId: Int, force: Boolean) = sm.requestUncover(switchId, force)

    override fun noteMounted(switchId: Int, liftOnMount: Boolean) = sm.noteMounted(switchId, liftOnMount)

    override fun onDidMountItems(pendingUncoverSwitchId: Int) = sm.onDidMountItems(pendingUncoverSwitchId)

    override fun destroyCoverState() = sm.reset()
  }

  private class CoordinatorHarness {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)
    val mainQueue = ArrayDeque<() -> Unit>()
    val coordinator = SwitchCoverCoordinator(enqueueOnMain = { mainQueue.addLast(it) })

    init {
      coordinator.attachHost(StateMachineHost(sm))
    }

    fun drainMainQueue() {
      while (mainQueue.isNotEmpty()) {
        mainQueue.removeFirst().invoke()
      }
    }
  }

  @Test
  fun midFramePendingUncoverLiftsInsideCfBeforeDrawWithoutWaitingForMainLooper() {
    val h = CoordinatorHarness()

    // 1. JS starts switch 42 and the main queue processes cover(42).
    h.coordinator.dispatchCover(42)
    h.drainMainQueue()
    assertTrue(h.effects.coverVisible)

    // 2. While CF's doFrame() is already running on the main thread, JS calls
    //    dispatchRequestUncover(42, false): its queued main-Looper action is held behind doFrame().
    h.coordinator.dispatchRequestUncover(42, force = false)
    assertEquals(1, h.mainQueue.size)
    assertTrue("Cover stays up until CF finishes mounting", h.effects.coverVisible)

    // 3. Inside CF DISPATCH_UI: SwitchMountMarker(42, liftOnMount=false) mounts, then
    //    didMountItems() consumes the pending uncover and lifts inside CF before draw.
    h.coordinator.noteMounted(42, liftOnMount = false)
    assertTrue("Must not lift before didMountItems", h.effects.coverVisible)

    h.coordinator.onDidMountItems()
    assertFalse("Mid-frame uncover must lift atomically inside CF before queue drains", h.effects.coverVisible)
    assertEquals(1, h.effects.spinnerCancelledCount)

    // 4. Draining the delayed main-Looper runnable after CF returns is a safe no-op.
    assertEquals(1, h.mainQueue.size)
    h.drainMainQueue()
    assertFalse(h.effects.coverVisible)
    assertEquals(1, h.effects.spinnerCancelledCount)
  }

  @Test
  fun midFramePendingUncoverNeverLiftsBeforeDestinationMountsOrWhenListReadyIsDeferred() {
    val h = CoordinatorHarness()

    // Case A: requestUncover arrives mid-doFrame of an unrelated frame BEFORE T_dest mounts.
    h.coordinator.dispatchCover(42)
    h.drainMainQueue()
    h.coordinator.dispatchRequestUncover(42, force = false)

    // Unrelated frame's didMountItems() sees pending uncover 42, records liftRequestedSwitchId=42,
    // and must NOT lift because mountedSwitchId != 42 (zero old-workspace flash).
    h.coordinator.onDidMountItems()
    assertTrue("Must never lift early before SwitchMountMarker(42) mounts", h.effects.coverVisible)
    assertEquals(42, h.sm.liftRequestedSwitchId)

    // Next frame mounts T_dest while mainQueue STILL holds the delayed runnable -> lifts in CF.
    h.coordinator.noteMounted(42, liftOnMount = false)
    h.coordinator.onDidMountItems()
    assertFalse(h.effects.coverVisible)
    h.drainMainQueue()
    assertFalse(h.effects.coverVisible)

    // Case B: T11 deferred list_ready — Commit 1 mounts with liftOnMount=false and NO uncover yet.
    h.coordinator.dispatchCover(43)
    h.drainMainQueue()
    h.coordinator.noteMounted(43, liftOnMount = false)
    h.coordinator.onDidMountItems()
    assertTrue("Deferred list_ready must keep cover opaque on Commit 1", h.effects.coverVisible)

    // Later Commit 2 dispatches requestUncover mid-frame (held in queue) -> lifts inside Commit 2's CF.
    h.coordinator.dispatchRequestUncover(43, force = false)
    h.coordinator.onDidMountItems()
    assertFalse(h.effects.coverVisible)
    h.drainMainQueue()
  }

  @Test
  fun pendingUncoverIsClearedOnNewCoverHandlesIdResetAndPreservesNewerSwitchOnMismatch() {
    val h = CoordinatorHarness()

    // Switch 42 is covered on main; JS dispatches uncover(42) and immediately starts cover(43)
    // and uncover(43) before main processes those queued commands.
    h.coordinator.dispatchCover(42)
    h.drainMainQueue()
    h.coordinator.dispatchRequestUncover(42, force = false)
    h.coordinator.dispatchCover(43)

    // While main is still in 42's doFrame(), 43 cleared 42's pending slot -> 42 must NOT lift.
    h.coordinator.noteMounted(42, liftOnMount = false)
    h.coordinator.onDidMountItems()
    assertTrue("Switch 42 must not lift after cover(43) cleared its pending uncover", h.effects.coverVisible)

    // JS now also finishes 43 (pending slot = 43) while main is still on activeSwitchId = 42.
    // Running didMountItems() for 42 must NOT consume/erase 43's pending uncover.
    h.coordinator.dispatchRequestUncover(43, force = false)
    h.coordinator.onDidMountItems()
    assertTrue("Pending uncover 43 must not lift active switch 42", h.effects.coverVisible)

    // Main processes queued uncover(42) and cover(43), leaving queued uncover(43) held behind 43's CF.
    h.mainQueue.removeFirst().invoke() // stale requestUncover(42)
    h.mainQueue.removeFirst().invoke() // cover(43)
    assertEquals(1, h.mainQueue.size) // requestUncover(43) still queued
    assertTrue(h.effects.coverVisible)
    assertEquals(43, h.sm.activeSwitchId)

    // Switch 43 mounts and consumes its preserved pending uncover inside CF before queue drains.
    h.coordinator.noteMounted(43, liftOnMount = false)
    h.coordinator.onDidMountItems()
    assertFalse("Preserved pending uncover 43 must lift inside 43's CF", h.effects.coverVisible)
    h.drainMainQueue()

    // Force uncover does not write pending non-force uncover; remounted provider restarting at 1 lifts cleanly.
    h.coordinator.dispatchCover(44)
    h.drainMainQueue()
    h.coordinator.dispatchRequestUncover(44, force = true)
    h.coordinator.noteMounted(44, liftOnMount = false)
    h.coordinator.onDidMountItems()
    assertTrue("Force uncover relies on main-queue force path, not non-force pending slot", h.effects.coverVisible)
    h.drainMainQueue()
    assertFalse(h.effects.coverVisible)

    h.coordinator.dispatchCover(1)
    h.drainMainQueue()
    h.coordinator.dispatchRequestUncover(1, force = false)
    h.coordinator.noteMounted(1, liftOnMount = false)
    h.coordinator.onDidMountItems()
    assertFalse("Remounted provider starting at switchId=1 must lift inside CF", h.effects.coverVisible)
    h.drainMainQueue()
  }

  @Test
  fun midFramePendingUncoverWithZeroSizeDeckPreservesLiftRequestUntilPreDraw() {
    val h = CoordinatorHarness()
    h.effects.deckHasNonZeroBounds = false

    h.coordinator.dispatchCover(42)
    h.drainMainQueue()
    h.coordinator.dispatchRequestUncover(42, force = false)
    h.coordinator.noteMounted(42, liftOnMount = false)
    h.coordinator.onDidMountItems()

    assertTrue(h.effects.coverVisible)
    assertTrue(h.effects.preDrawRegistered)
    assertEquals(42, h.sm.liftRequestedSwitchId)

    h.effects.deckHasNonZeroBounds = true
    h.sm.onPreDrawOrLayout()
    assertFalse(h.effects.coverVisible)
    assertFalse(h.effects.preDrawRegistered)
    h.drainMainQueue()
  }
}
