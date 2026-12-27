package sh.paseo.switchcover

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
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

  @Test
  fun midFramePendingUncoverLiftsInsideCfBeforeDrawWithoutWaitingForMainLooper() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)
    val coordinator = SwitchCoverCoordinator()

    // 1. JS starts switch 42 and UI thread covers the deck.
    coordinator.noteCoverDispatched(42)
    sm.cover(42)
    assertTrue(effects.coverVisible)

    // 2. UI thread enters CF doFrame() (early pre-alloc) while JS finishes list_ready -> cover_off
    //    on the JS thread and posts requestUncover(42, false) behind the running doFrame().
    val enteredDoFrame = CountDownLatch(1)
    val jsDispatchedUncover = CountDownLatch(1)
    val jsThread = Thread {
      assertTrue(enteredDoFrame.await(2, TimeUnit.SECONDS))
      coordinator.noteUncoverDispatched(42, force = false)
      jsDispatchedUncover.countDown()
    }
    jsThread.start()
    enteredDoFrame.countDown()
    assertTrue(jsDispatchedUncover.await(2, TimeUnit.SECONDS))
    jsThread.join(2000)

    // 3. Inside CF DISPATCH_UI: SwitchMountMarker(42, liftOnMount=false) mounts, then didMountItems
    //    consumes the synchronous pending uncover and lifts inside CF before draw.
    sm.noteMounted(42, liftOnMount = false)
    assertTrue("Must not lift before didMountItems", effects.coverVisible)

    val pendingUncover = coordinator.consumePendingUncover(sm.activeSwitchId)
    assertEquals(42, pendingUncover)
    sm.onDidMountItems(pendingUncover)

    assertFalse("Mid-frame uncover must lift atomically inside CF", effects.coverVisible)
    assertEquals(1, effects.spinnerCancelledCount)

    // 4. Consuming again returns 0, and the trailing main-Looper runnable is a safe no-op.
    assertEquals(0, coordinator.consumePendingUncover(42))
    sm.requestUncover(42, force = false)
    assertFalse(effects.coverVisible)
  }

  @Test
  fun midFramePendingUncoverNeverLiftsBeforeDestinationMountsOrWhenListReadyIsDeferred() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)
    val coordinator = SwitchCoverCoordinator()

    // Case A: requestUncover arrives mid-doFrame of an unrelated frame BEFORE T_dest mounts.
    coordinator.noteCoverDispatched(42)
    sm.cover(42)
    coordinator.noteUncoverDispatched(42, force = false)

    val pendingBeforeMount = coordinator.consumePendingUncover(sm.activeSwitchId)
    assertEquals(42, pendingBeforeMount)
    sm.onDidMountItems(pendingBeforeMount)
    assertTrue("Must never lift early before SwitchMountMarker(42) mounts", effects.coverVisible)
    assertEquals(42, sm.liftRequestedSwitchId)

    // Next frame mounts T_dest -> lifts inside CF even though pending was already consumed.
    sm.noteMounted(42, liftOnMount = false)
    sm.onDidMountItems(coordinator.consumePendingUncover(sm.activeSwitchId))
    assertFalse(effects.coverVisible)

    // Case B: T11 deferred list_ready — Commit 1 mounts with liftOnMount=false and NO uncover yet.
    coordinator.noteCoverDispatched(43)
    sm.cover(43)
    sm.noteMounted(43, liftOnMount = false)
    sm.onDidMountItems(coordinator.consumePendingUncover(sm.activeSwitchId))
    assertTrue("Deferred list_ready must keep cover opaque on Commit 1", effects.coverVisible)

    // Later Commit 2 triggers requestUncover mid-frame -> lifts inside Commit 2's CF.
    coordinator.noteUncoverDispatched(43, force = false)
    sm.onDidMountItems(coordinator.consumePendingUncover(sm.activeSwitchId))
    assertFalse(effects.coverVisible)
  }

  @Test
  fun pendingUncoverIsClearedOnNewCoverHandlesIdResetAndPreservesNewerSwitchOnMismatch() {
    val effects = RecordingEffects()
    val sm = SwitchCoverStateMachine(effects)
    val coordinator = SwitchCoverCoordinator()

    // Rapid replacement 42 -> 43 clears 42's pending uncover and ignores stale 42.
    coordinator.noteCoverDispatched(42)
    sm.cover(42)
    coordinator.noteUncoverDispatched(42, force = false)
    coordinator.noteCoverDispatched(43)
    assertEquals(0, coordinator.consumePendingUncover(42))

    // JS advances to 43 and already dispatches uncover(43) before UI finishes 42's doFrame.
    // Checking consumePendingUncover(42) must NOT clear 43's pending uncover.
    coordinator.noteUncoverDispatched(43, force = false)
    assertEquals(0, coordinator.consumePendingUncover(42))
    sm.noteMounted(42, liftOnMount = false)
    sm.onDidMountItems(0)
    assertTrue("Switch 42 must not lift after 43 replaced it", effects.coverVisible)

    // Switch 43 covers, mounts, and consumes its preserved pending uncover 43.
    sm.cover(43)
    sm.noteMounted(43, liftOnMount = false)
    val pending43 = coordinator.consumePendingUncover(sm.activeSwitchId)
    assertEquals(43, pending43)
    sm.onDidMountItems(pending43)
    assertFalse(effects.coverVisible)

    // Force uncover does not populate pending non-force uncover, and ID reset (43 -> 1) works.
    coordinator.noteCoverDispatched(44)
    coordinator.noteUncoverDispatched(44, force = true)
    assertEquals(0, coordinator.consumePendingUncover(44))

    coordinator.noteCoverDispatched(1)
    sm.cover(1)
    coordinator.noteUncoverDispatched(1, force = false)
    sm.noteMounted(1, liftOnMount = false)
    sm.onDidMountItems(coordinator.consumePendingUncover(sm.activeSwitchId))
    assertFalse("Remounted provider starting at switchId=1 must lift cleanly", effects.coverVisible)
  }

  @Test
  fun midFramePendingUncoverWithZeroSizeDeckPreservesLiftRequestUntilPreDraw() {
    val effects = RecordingEffects()
    effects.deckHasNonZeroBounds = false
    val sm = SwitchCoverStateMachine(effects)
    val coordinator = SwitchCoverCoordinator()

    coordinator.noteCoverDispatched(42)
    sm.cover(42)
    coordinator.noteUncoverDispatched(42, force = false)
    sm.noteMounted(42, liftOnMount = false)
    sm.onDidMountItems(coordinator.consumePendingUncover(sm.activeSwitchId))

    assertTrue(effects.coverVisible)
    assertTrue(effects.preDrawRegistered)
    assertEquals(42, sm.liftRequestedSwitchId)

    effects.deckHasNonZeroBounds = true
    sm.onPreDrawOrLayout()
    assertFalse(effects.coverVisible)
    assertFalse(effects.preDrawRegistered)
  }
}
