package sh.paseo.trace

/** Which frames are worth logging: every frame around a workspace switch, otherwise slow or lost ones. */
internal class FrameCapture(private val nowMs: () -> Long) {
  @Volatile private var captureUntilMs = Long.MIN_VALUE

  fun milestone(name: String) {
    when (name) {
      "workspace.switch.press" -> captureUntilMs = Long.MAX_VALUE
      // Allow for queued reports and the last frames of the drawer animation.
      "workspace.switch.finished" -> captureUntilMs = nowMs() + 500
    }
  }

  fun includes(totalNs: Long, reportsDropped: Int): Boolean =
    totalNs >= 12_000_000L || reportsDropped > 0 || nowMs() <= captureUntilMs
}
