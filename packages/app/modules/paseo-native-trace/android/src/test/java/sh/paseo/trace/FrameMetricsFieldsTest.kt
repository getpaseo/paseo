package sh.paseo.trace

import android.view.FrameMetrics
import org.junit.Assert.assertEquals
import org.junit.Test

class FrameMetricsFieldsTest {
  @Test fun serializesStagesInMillisecondsWithTimestampsOnTheRecorderClock() {
    val frame = mapOf(
      FrameMetrics.INTENDED_VSYNC_TIMESTAMP to 2_000_000_000L,
      FrameMetrics.VSYNC_TIMESTAMP to 2_000_500_000L,
      FrameMetrics.UNKNOWN_DELAY_DURATION to 100_000L,
      FrameMetrics.INPUT_HANDLING_DURATION to 200_000L,
      FrameMetrics.ANIMATION_DURATION to 300_000L,
      FrameMetrics.LAYOUT_MEASURE_DURATION to 4_000_000L,
      FrameMetrics.DRAW_DURATION to 5_000_000L,
      FrameMetrics.SYNC_DURATION to 600_000L,
      FrameMetrics.COMMAND_ISSUE_DURATION to 700_000L,
      // Unavailable metrics are negative and must not be shifted or scaled.
      FrameMetrics.SWAP_BUFFERS_DURATION to -1L,
      FrameMetrics.TOTAL_DURATION to 16_500_000L,
      FrameMetrics.FIRST_DRAW_FRAME to 1L,
    )

    assertEquals(
      mapOf(
        "clockOffsetMs" to "3000.0",
        "intendedVsyncMs" to "5000.0",
        "vsyncMs" to "5000.5",
        "unknownDelayMs" to "0.1",
        "inputMs" to "0.2",
        "animationMs" to "0.3",
        "layoutMeasureMs" to "4.0",
        "drawMs" to "5.0",
        "syncMs" to "0.6",
        "commandIssueMs" to "0.7",
        "swapBuffersMs" to "-1",
        "totalMs" to "16.5",
        "firstDraw" to "1",
        "reportsDropped" to "2",
      ),
      frameMetricsFields(frame::getValue, clockOffsetNs = 3_000_000_000L, reportsDropped = 2),
    )
  }
}
