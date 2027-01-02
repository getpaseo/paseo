package sh.paseo.windowlayout

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class WindowGeometryPayloadTest {
  @Test
  fun convertsWindowMetricsInsetsAndFoldingFeatureAtomicallyToDp() {
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2560, 1600),
      insetsPx = InsetsPx(top = 64, right = 0, bottom = 48, left = 0),
      separatingFoldBoundsPx = listOf(RectPx(1264, 0, 1296, 1600)),
      density = 2.0f,
      fontScale = 1.15f,
    )!!

    assertEquals(RectDp(0.0, 0.0, 1280.0, 800.0), payload.bounds)
    assertEquals(InsetsDp(32.0, 0.0, 24.0, 0.0), payload.safeAreaInsets)
    assertEquals(listOf(RectDp(632.0, 0.0, 16.0, 800.0)), payload.divisions)
    assertEquals(1.15, payload.fontScale, 0.0001)

    val eventMap = payload.toEventMap()
    assertEquals("none", eventMap["verticalBarEdge"])
    assertNull(eventMap["verticalBar"])
    assertNull(eventMap["bottomClearance"])
    assertNull(eventMap["topBar"])
    assertEquals(emptyList<Map<String, Double>>(), eventMap["occlusions"])
  }

  @Test
  fun returnsNullWhenBoundsOrDensityAreNonPositive() {
    assertNull(
      buildWindowGeometryPayload(
        windowBoundsPx = RectPx(0, 0, 0, 1600),
        insetsPx = InsetsPx(0, 0, 0, 0),
        separatingFoldBoundsPx = emptyList(),
        density = 2.0f,
        fontScale = 1.0f,
      ),
    )
    assertNull(
      buildWindowGeometryPayload(
        windowBoundsPx = RectPx(0, 0, 1080, 2400),
        insetsPx = InsetsPx(0, 0, 0, 0),
        separatingFoldBoundsPx = emptyList(),
        density = 0.0f,
        fontScale = 1.0f,
      ),
    )
  }

  @Test
  fun filtersZeroWidthCreasesAndPreservesWindowRelativeFoldsInNonZeroOriginWindow() {
    // Split-screen / freeform window at screen origin (100, 50) with size 1800x1600 px.
    // FoldingFeature.bounds from androidx.window are already window-relative (0..1800, 0..1600).
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(100, 50, 1900, 1650),
      insetsPx = InsetsPx(top = 48, right = 16, bottom = 32, left = 16),
      separatingFoldBoundsPx = listOf(
        RectPx(900, 0, 900, 1600),
        RectPx(880, 0, 920, 1600),
        RectPx(0, 0, 20, 1600),
      ),
      density = 2.0f,
      fontScale = 0.0f,
    )!!

    assertEquals(RectDp(0.0, 0.0, 900.0, 800.0), payload.bounds)
    assertEquals(
      listOf(
        RectDp(440.0, 0.0, 20.0, 800.0),
        RectDp(0.0, 0.0, 10.0, 800.0),
      ),
      payload.divisions,
    )
    assertEquals(1.0, payload.fontScale, 0.0001)
  }

  @Test
  fun supportsStructuralDeduplicationAcrossIdenticalPayloads() {
    val first = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 1600, 2560),
      insetsPx = InsetsPx(64, 0, 48, 0),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
    )
    val duplicate = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 1600, 2560),
      insetsPx = InsetsPx(64, 0, 48, 0),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
    )
    val rotated = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2560, 1600),
      insetsPx = InsetsPx(64, 0, 48, 0),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
    )

    assertEquals(first, duplicate)
    assertNotEquals(first, rotated)
  }

  @Test
  fun excludesStaleFoldBoundsOutsideRotatedWindowBounds() {
    // A fold rect captured in landscape (2560x1600) must not leak into a rotated portrait
    // window (1600x2560) before WindowInfoTracker emits updated bounds.
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 1600, 2560),
      insetsPx = InsetsPx(64, 0, 48, 0),
      separatingFoldBoundsPx = listOf(RectPx(1264, 0, 1650, 1600)),
      density = 2.0f,
      fontScale = 1.0f,
    )!!

    assertEquals(emptyList<RectDp>(), payload.divisions)
  }

  @Test
  fun clampsBoundsAndSafeAreaWhenRightNavBarMarginInsetsContentInLandscape() {
    // Android landscape with camera cutout on the left (130px) and 3-button nav bar on the
    // right (126px) where KeyboardProvider already sets rightMargin = 126px on android.R.id.content.
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2400, 1080),
      insetsPx = InsetsPx(top = 64, right = 126, bottom = 0, left = 130),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
      viewFrameInWindowPx = RectPx(0, 0, 2274, 1080),
    )!!

    assertEquals(RectDp(0.0, 0.0, 1137.0, 540.0), payload.bounds)
    assertEquals(InsetsDp(top = 32.0, right = 0.0, bottom = 0.0, left = 65.0), payload.safeAreaInsets)
  }

  @Test
  fun clampsBoundsAndSafeAreaInReverseLandscapeWithLeftNavBarAndRightCutout() {
    // Reverse landscape: 3-button nav bar on the left (126px, already applied as content leftMargin)
    // and camera cutout on the right (130px, still overlapping the view).
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2400, 1080),
      insetsPx = InsetsPx(top = 64, right = 130, bottom = 0, left = 126),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
      viewFrameInWindowPx = RectPx(126, 0, 2400, 1080),
    )!!

    assertEquals(RectDp(0.0, 0.0, 1137.0, 540.0), payload.bounds)
    assertEquals(InsetsDp(top = 32.0, right = 65.0, bottom = 0.0, left = 0.0), payload.safeAreaInsets)
  }

  @Test
  fun zeroesCutoutInsetWhenAncestorShiftsViewPastCameraCutout() {
    // OEM cutout letterboxing shifts the content view right by the cutout width (130px).
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2400, 1080),
      insetsPx = InsetsPx(top = 64, right = 0, bottom = 48, left = 130),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
      viewFrameInWindowPx = RectPx(130, 0, 2400, 1080),
    )!!

    assertEquals(RectDp(0.0, 0.0, 1135.0, 540.0), payload.bounds)
    assertEquals(InsetsDp(top = 32.0, right = 0.0, bottom = 24.0, left = 0.0), payload.safeAreaInsets)
  }

  @Test
  fun preservesRemainingInsetOverlapWhenViewIsOnlyPartiallyCleared() {
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2400, 1080),
      insetsPx = InsetsPx(top = 0, right = 100, bottom = 0, left = 100),
      separatingFoldBoundsPx = emptyList(),
      density = 2.0f,
      fontScale = 1.0f,
      viewFrameInWindowPx = RectPx(40, 0, 2360, 1080),
    )!!

    assertEquals(RectDp(0.0, 0.0, 1160.0, 540.0), payload.bounds)
    assertEquals(InsetsDp(top = 0.0, right = 30.0, bottom = 0.0, left = 30.0), payload.safeAreaInsets)
  }

  @Test
  fun translatesFoldDivisionIntoOffsetViewFrameAndClipsToView() {
    val payload = buildWindowGeometryPayload(
      windowBoundsPx = RectPx(0, 0, 2560, 1600),
      insetsPx = InsetsPx(top = 64, right = 0, bottom = 48, left = 120),
      separatingFoldBoundsPx = listOf(RectPx(1264, 0, 1296, 1600)),
      density = 2.0f,
      fontScale = 1.0f,
      viewFrameInWindowPx = RectPx(120, 0, 2560, 1552),
    )!!

    assertEquals(RectDp(0.0, 0.0, 1220.0, 776.0), payload.bounds)
    assertEquals(InsetsDp(top = 32.0, right = 0.0, bottom = 0.0, left = 0.0), payload.safeAreaInsets)
    assertEquals(listOf(RectDp(572.0, 0.0, 16.0, 776.0)), payload.divisions)
  }

  @Test
  fun returnsNullWhenViewFrameIsNonPositive() {
    assertNull(
      buildWindowGeometryPayload(
        windowBoundsPx = RectPx(0, 0, 2400, 1080),
        insetsPx = InsetsPx(0, 0, 0, 0),
        separatingFoldBoundsPx = emptyList(),
        density = 2.0f,
        fontScale = 1.0f,
        viewFrameInWindowPx = RectPx(0, 0, 0, 1080),
      ),
    )
  }
}
