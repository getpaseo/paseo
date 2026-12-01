package sh.paseo.liveupdates

import org.junit.Assert.*
import org.junit.Test

class FollowTaskTest {
  @Test fun stopReleasesOnlyTheMatchingTaskOnce() {
    val released = mutableListOf<String>()
    val task = FollowTask { id -> { released.add(id); Unit } }
    task.start("one")
    task.stop("old")
    assertTrue(released.isEmpty())
    task.stop("one")
    task.stop("one")
    assertEquals(listOf("one"), released)
  }

  @Test fun replacementReleasesTheOldTaskAndIgnoresItsLateStop() {
    val released = mutableListOf<String>()
    val task = FollowTask { id -> { released.add(id); Unit } }
    task.start("one")
    task.start("two")
    task.stop("one")
    assertEquals(listOf("one"), released)
    task.clear()
    task.clear()
    assertEquals(listOf("one", "two"), released)
  }

  @Test fun cancellationBeforeServiceDeliveryReleasesTheTask() {
    var active = 0
    val task = FollowTask { _ -> active++; { active--; Unit } }
    task.start("queued")
    assertEquals(1, active)
    task.stop("queued")
    assertEquals(0, active)
  }

  @Test fun failedAcquisitionDoesNotLeaveThePreviousTaskRunning() {
    val released = mutableListOf<String>()
    val task = FollowTask { id ->
      check(id != "failed")
      val release: () -> Unit = { released.add(id); Unit }
      release
    }
    task.start("one")
    assertThrows(IllegalStateException::class.java) { task.start("failed") }
    task.clear()
    assertEquals(listOf("one"), released)
  }
}
