package sh.paseo.trace

import org.junit.Assert.assertEquals
import org.junit.Test

class GcDeltasTest {
  @Test fun samplesConsecutiveTotalsAndDoesNotInventMissingPauses() {
    val totals = mutableMapOf(
      "art.gc.blocking-gc-count" to "3", "art.gc.blocking-gc-time" to "80",
      "art.gc.gc-count" to "10", "art.gc.gc-time" to "100",
    )
    val gc = GcDeltas(totals::get)
    gc.sample()
    totals["art.gc.blocking-gc-count"] = "4"
    totals["art.gc.blocking-gc-time"] = "105"
    totals["art.gc.gc-count"] = "12"
    totals["art.gc.gc-time"] = "150"
    assertEquals(mapOf(
      "blockingGcCountDelta" to "1", "blockingGcTimeMsDelta" to "25",
      "gcCountDelta" to "2", "gcTimeMsDelta" to "50",
    ), gc.sample())
    totals.remove("art.gc.gc-time")
    assertEquals("-1", gc.sample()["gcTimeMsDelta"])
    totals["art.gc.gc-time"] = "160"
    assertEquals("-1", gc.sample()["gcTimeMsDelta"])
    assertEquals("0", gc.sample()["gcTimeMsDelta"])
  }
}
