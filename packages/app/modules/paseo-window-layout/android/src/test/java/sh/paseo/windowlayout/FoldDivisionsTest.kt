package sh.paseo.windowlayout

import org.junit.Assert.assertEquals
import org.junit.Test

class FoldDivisionsTest {
  private val window = PxRect(0, 0, 2268, 2440)

  private fun divisions(vararg folds: Fold, viewLeft: Int = 0, viewTop: Int = 0) =
    resolveFoldDivisions(
      folds = folds.toList(),
      viewLeft = viewLeft,
      viewTop = viewTop,
      viewWidth = window.right,
      viewHeight = window.bottom,
      minExtentPx = 78,
    )

  @Test
  fun flatFlexibleDisplayHasNoDivision() {
    val crease = Fold(PxRect(1134, 0, 1134, 2440), vertical = true, separating = false)
    assertEquals(emptyList<PxRect>(), divisions(crease))
  }

  @Test
  fun halfOpenedBookPostureWidensTheCreaseAroundItsCenter() {
    val crease = Fold(PxRect(1134, 0, 1134, 2440), vertical = true, separating = true)
    assertEquals(listOf(PxRect(1095, 0, 1173, 2440)), divisions(crease))
  }

  @Test
  fun halfOpenedTabletopPostureWidensAHorizontalCrease() {
    val crease = Fold(PxRect(0, 1220, 2268, 1220), vertical = false, separating = true)
    assertEquals(listOf(PxRect(0, 1181, 2268, 1259)), divisions(crease))
  }

  @Test
  fun wideHingeKeepsItsOwnBounds() {
    val hinge = Fold(PxRect(1100, 0, 1200, 2440), vertical = true, separating = true)
    assertEquals(listOf(PxRect(1100, 0, 1200, 2440)), divisions(hinge))
  }

  @Test
  fun divisionIsReportedInTheProbeViewsOwnCoordinates() {
    val crease = Fold(PxRect(1134, 0, 1134, 2440), vertical = true, separating = true)
    assertEquals(listOf(PxRect(1095, 0, 1173, 2340)), divisions(crease, viewTop = 100))
  }

  @Test
  fun foldOutsideTheViewIsDropped() {
    val crease = Fold(PxRect(3000, 0, 3000, 2440), vertical = true, separating = true)
    assertEquals(emptyList<PxRect>(), divisions(crease))
  }
}
