package sh.paseo.trace

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FrameCaptureTest {
  private var nowMs = 0L
  private val capture = FrameCapture { nowMs }
  private val fast = 8_000_000L

  @Test fun logsOnlySlowOrLostFramesOutsideASwitch() {
    assertFalse(capture.includes(fast, reportsDropped = 0))
    assertTrue(capture.includes(12_000_000L, reportsDropped = 0))
    assertTrue(capture.includes(fast, reportsDropped = 1))
  }

  @Test fun logsEveryFrameFromThePressUntilShortlyAfterTheSwitchFinishes() {
    capture.milestone("workspace.switch.press")
    nowMs = 60_000
    assertTrue(capture.includes(fast, reportsDropped = 0))
    capture.milestone("workspace.switch.finished")
    nowMs = 60_500
    assertTrue(capture.includes(fast, reportsDropped = 0))
    nowMs = 60_501
    assertFalse(capture.includes(fast, reportsDropped = 0))
  }
}
