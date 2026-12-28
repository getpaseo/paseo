package sh.paseo.windowlayout

data class RectPx(
  val left: Int,
  val top: Int,
  val right: Int,
  val bottom: Int,
) {
  val width: Int get() = right - left
  val height: Int get() = bottom - top
}

data class InsetsPx(
  val top: Int,
  val right: Int,
  val bottom: Int,
  val left: Int,
)

data class RectDp(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
) {
  fun toEventMap(): Map<String, Double> = mapOf(
    "x" to x,
    "y" to y,
    "width" to width,
    "height" to height,
  )
}

data class InsetsDp(
  val top: Double,
  val right: Double,
  val bottom: Double,
  val left: Double,
) {
  fun toEventMap(): Map<String, Double> = mapOf(
    "top" to top,
    "right" to right,
    "bottom" to bottom,
    "left" to left,
  )
}

data class WindowGeometryPayload(
  val bounds: RectDp,
  val safeAreaInsets: InsetsDp,
  val divisions: List<RectDp>,
  val fontScale: Double,
) {
  fun toEventMap(): Map<String, Any?> = mapOf(
    "bounds" to bounds.toEventMap(),
    "safeAreaInsets" to safeAreaInsets.toEventMap(),
    "verticalBarEdge" to "none",
    "verticalBar" to null,
    "bottomClearance" to null,
    "topBar" to null,
    "occlusions" to emptyList<Map<String, Double>>(),
    "divisions" to divisions.map { it.toEventMap() },
    "fontScale" to fontScale,
  )
}

fun buildWindowGeometryPayload(
  windowBoundsPx: RectPx,
  insetsPx: InsetsPx,
  separatingFoldBoundsPx: List<RectPx>,
  density: Float,
  fontScale: Float,
): WindowGeometryPayload? {
  if (density <= 0f || windowBoundsPx.width <= 0 || windowBoundsPx.height <= 0) {
    return null
  }
  val scale = density.toDouble()
  val bounds = RectDp(
    x = 0.0,
    y = 0.0,
    width = windowBoundsPx.width / scale,
    height = windowBoundsPx.height / scale,
  )
  val safeAreaInsets = InsetsDp(
    top = insetsPx.top.coerceAtLeast(0) / scale,
    right = insetsPx.right.coerceAtLeast(0) / scale,
    bottom = insetsPx.bottom.coerceAtLeast(0) / scale,
    left = insetsPx.left.coerceAtLeast(0) / scale,
  )
  // androidx.window DisplayFeature.bounds are already in activity window-relative coordinates
  // (origin at 0,0 within the window), even for split-screen/freeform windows with non-zero
  // screen origin.
  val divisions = separatingFoldBoundsPx.mapNotNull { fold ->
    val fitsWindow =
      fold.left >= 0 &&
        fold.top >= 0 &&
        fold.right <= windowBoundsPx.width &&
        fold.bottom <= windowBoundsPx.height
    if (fold.width <= 0 || fold.height <= 0 || !fitsWindow) {
      null
    } else {
      RectDp(
        x = fold.left / scale,
        y = fold.top / scale,
        width = fold.width / scale,
        height = fold.height / scale,
      )
    }
  }
  val resolvedFontScale = if (fontScale > 0f) fontScale.toDouble() else 1.0
  return WindowGeometryPayload(
    bounds = bounds,
    safeAreaInsets = safeAreaInsets,
    divisions = divisions,
    fontScale = resolvedFontScale,
  )
}
