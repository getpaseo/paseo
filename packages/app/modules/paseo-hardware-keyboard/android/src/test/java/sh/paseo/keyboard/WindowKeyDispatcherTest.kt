package sh.paseo.keyboard

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WindowKeyDispatcherTest {
  @Test fun observesOnePressAcrossNestedWindows() {
    val dispatcher = WindowKeyDispatcher<Any>()
    val event = Any()
    var observations = 0
    var deliveries = 0
    dispatcher.dispatch(event, { observations++; false }, {
      dispatcher.dispatch(event, { observations++; false }, { deliveries++; false })
    })
    assertEquals(1, observations)
    assertEquals(1, deliveries)
    dispatcher.dispatch(event, { observations++; false }, { false })
    assertEquals(2, observations)
  }
  @Test fun consumedOverlayKeyDoesNotReachTheView() {
    val dispatcher = WindowKeyDispatcher<Any>()
    var deliveries = 0
    assertTrue(dispatcher.dispatch(Any(), { true }, { deliveries++; false }))
    assertEquals(0, deliveries)
  }
  @Test fun heldAcceptanceKeyStaysClaimedThroughReleaseThenPassesFreshPressThrough() {
    val consumed = ConsumedKeyPresses()
    val enterKeyCode = 66

    // Initial Enter press accepted the suggestion and closed the overlay.
    assertTrue(consumed.onDown(enterKeyCode, isRepeat = false, claim = true))
    // Holding the key repeats after overlayKeys cleared; repeats must not reach the editor.
    assertTrue(consumed.onDown(enterKeyCode, isRepeat = true, claim = false))
    assertTrue(consumed.onDown(enterKeyCode, isRepeat = true, claim = false))
    // Release consumes the matching key-up and clears the claim.
    assertTrue(consumed.onUp(enterKeyCode))
    assertFalse(consumed.onUp(enterKeyCode))
    // A fresh press after release passes through to the editor.
    assertFalse(consumed.onDown(enterKeyCode, isRepeat = false, claim = false))

    // If a key-up was lost, a subsequent fresh press clears stale tracking instead of swallowing it.
    assertTrue(consumed.onDown(enterKeyCode, isRepeat = false, claim = true))
    assertFalse(consumed.onDown(enterKeyCode, isRepeat = false, claim = false))
    assertFalse(consumed.onDown(enterKeyCode, isRepeat = true, claim = false))
  }
}
