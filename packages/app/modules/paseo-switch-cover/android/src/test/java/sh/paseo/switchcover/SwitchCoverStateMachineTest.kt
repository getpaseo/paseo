package sh.paseo.switchcover

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SwitchCoverStateMachineTest {
  private class FakeEffects : SwitchCoverEffects {
    var deckHasNonZeroBounds = true
    var coverVisible = false
    var spinnerVisible = false
    var spinnerScheduledCount = 0
    var spinnerCancelledCount = 0
    var lastScheduledDelayMs: Long? = null
    var preDrawRegistered = false
    var deckAccessibilityHidden = false
    val events = mutableListOf<String>()

    override fun showCover() {
      coverVisible = true
      deckAccessibilityHidden = true
      events.add("showCover")
    }

    override fun hideCover() {
      coverVisible = false
      spinnerVisible = false
      deckAccessibilityHidden = false
      events.add("hideCover")
    }

    override fun showSpinner() {
      spinnerVisible = true
      events.add("showSpinner")
    }

    override fun scheduleSpinner(delayMs: Long) {
      spinnerScheduledCount += 1
      lastScheduledDelayMs = delayMs
      events.add("scheduleSpinner:$delayMs")
    }

    override fun cancelSpinner() {
      spinnerCancelledCount += 1
      events.add("cancelSpinner")
    }

    override fun hasNonZeroDeckBounds(): Boolean = deckHasNonZeroBounds

    override fun registerPreDrawListener() {
      preDrawRegistered = true
      events.add("registerPreDraw")
    }

    override fun cancelPreDrawListener() {
      if (preDrawRegistered) {
        preDrawRegistered = false
        events.add("cancelPreDraw")
      }
    }
  }

  @Test
  fun beforeCfRequestUncoverHoldsUntilDestinationMountsAndDidMountItemsLifts() {
    val effects = FakeEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    assertTrue(effects.coverVisible)
    assertTrue(effects.deckAccessibilityHidden)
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

    // End of CF DISPATCH_UI before draw: lifts atomically, cancels spinner, restores a11y.
    sm.onDidMountItems()
    assertFalse(effects.coverVisible)
    assertFalse(effects.spinnerVisible)
    assertFalse(effects.deckAccessibilityHidden)
    assertEquals(1, effects.spinnerCancelledCount)
  }

  @Test
  fun didMountItemsLiftsDirectlyWhenLiftOnMountIsTrue() {
    val effects = FakeEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.noteMounted(42, liftOnMount = true)
    assertTrue(effects.coverVisible)

    sm.onDidMountItems()
    assertFalse(effects.coverVisible)
    assertFalse(effects.deckAccessibilityHidden)
    assertEquals(1, effects.spinnerCancelledCount)
  }

  @Test
  fun rapidDoubleTapIgnoresStaleMarkerAndUncoverWithoutRestartingSpinner() {
    val effects = FakeEffects()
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
    assertFalse(effects.deckAccessibilityHidden)
  }

  @Test
  fun forceUncoverLiftsImmediatelyForActiveOrOlderSwitchAndIgnoresStaleForce() {
    val effects = FakeEffects()
    val sm = SwitchCoverStateMachine(effects)

    sm.cover(42)
    sm.cover(43)

    // Stale force uncover for 42 must NOT lift active switch 43.
    sm.requestUncover(42, force = true)
    assertTrue(effects.coverVisible)

    // Force uncover for 43 lifts immediately even without SwitchMountMarker.
    sm.requestUncover(43, force = true)
    assertFalse(effects.coverVisible)
    assertFalse(effects.deckAccessibilityHidden)
    assertEquals(1, effects.spinnerCancelledCount)
  }

  @Test
  fun nonReadyDestinationStaysCoveredShowsSpinnerAt180msAndLiftsOnLaterUncover() {
    val effects = FakeEffects()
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
    assertFalse(effects.deckAccessibilityHidden)
  }

  @Test
  fun spinnerTimerFiredAfterLiftIsIgnored() {
    val effects = FakeEffects()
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
    val effects = FakeEffects()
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
    assertFalse(effects.deckAccessibilityHidden)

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
}
