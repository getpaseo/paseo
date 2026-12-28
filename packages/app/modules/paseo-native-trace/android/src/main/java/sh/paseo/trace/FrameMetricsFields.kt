package sh.paseo.trace

import android.view.FrameMetrics

/**
 * One frame's stages in milliseconds. `metric` reads it as `FrameMetrics.getMetric` does, and
 * `clockOffsetNs` moves its `System.nanoTime` timestamps onto the recorder's clock.
 */
internal fun frameMetricsFields(
  metric: (Int) -> Long,
  clockOffsetNs: Long,
  reportsDropped: Int,
): Map<String, String> {
  fun ms(id: Int, shiftNs: Long = 0): String {
    val ns = metric(id)
    return if (ns < 0) "-1" else ((ns + shiftNs) / 1e6).toString()
  }
  return mapOf(
    "clockOffsetMs" to (clockOffsetNs / 1e6).toString(),
    "intendedVsyncMs" to ms(FrameMetrics.INTENDED_VSYNC_TIMESTAMP, clockOffsetNs),
    "vsyncMs" to ms(FrameMetrics.VSYNC_TIMESTAMP, clockOffsetNs),
    "unknownDelayMs" to ms(FrameMetrics.UNKNOWN_DELAY_DURATION),
    "inputMs" to ms(FrameMetrics.INPUT_HANDLING_DURATION),
    "animationMs" to ms(FrameMetrics.ANIMATION_DURATION),
    "layoutMeasureMs" to ms(FrameMetrics.LAYOUT_MEASURE_DURATION),
    "drawMs" to ms(FrameMetrics.DRAW_DURATION),
    "syncMs" to ms(FrameMetrics.SYNC_DURATION),
    "commandIssueMs" to ms(FrameMetrics.COMMAND_ISSUE_DURATION),
    "swapBuffersMs" to ms(FrameMetrics.SWAP_BUFFERS_DURATION),
    "totalMs" to ms(FrameMetrics.TOTAL_DURATION),
    "firstDraw" to metric(FrameMetrics.FIRST_DRAW_FRAME).toString(),
    "reportsDropped" to reportsDropped.toString(),
  )
}
