package sh.paseo.trace

import android.os.Debug

// ART totals are process-wide. Deltas span consecutive logged callbacks, including skipped frames.
internal class GcDeltas(private val read: (String) -> String? = Debug::getRuntimeStat) {
  private val previous = mutableMapOf<String, Long>()

  fun sample(): Map<String, String> = buildMap {
    fun delta(key: String, field: String) {
      val value = runCatching { read("art.gc.$key")?.toLongOrNull() }.getOrNull()
      val last = if (value == null) previous.remove(key) else previous.put(key, value)
      // A total that was missing, or went backwards, has no delta to report.
      put(field, if (value != null && last != null && value >= last) "${value - last}" else "-1")
    }
    delta("blocking-gc-count", "blockingGcCountDelta")
    delta("blocking-gc-time", "blockingGcTimeMsDelta")
    delta("gc-count", "gcCountDelta")
    delta("gc-time", "gcTimeMsDelta")
  }
}
