package sh.paseo.windowlayout

/** A rectangle in pixels. Kept free of `android.graphics.Rect` so the mapping runs in JVM tests. */
internal data class PxRect(val left: Int, val top: Int, val right: Int, val bottom: Int) {
  val isEmpty: Boolean
    get() = right <= left || bottom <= top
}

/** One `FoldingFeature`, in window pixels. */
internal data class Fold(val bounds: PxRect, val vertical: Boolean, val separating: Boolean)

/**
 * The folds that split the window into two parts, as division rectangles in the probe view's
 * pixels. These match the iOS `division` regions the JS window layout already reads.
 *
 * A fold only divides the window while it separates content: half-opened, or a physical hinge.
 * A flexible display lying flat reports a fold that does not separate, and gets no division.
 *
 * A flexible display reports its crease as a zero-width line. The division is widened to
 * [minExtentPx] around the crease so no control or text lands on it. A hinge that is already
 * wider keeps its own bounds.
 */
internal fun resolveFoldDivisions(
  folds: List<Fold>,
  viewLeft: Int,
  viewTop: Int,
  viewWidth: Int,
  viewHeight: Int,
  minExtentPx: Int,
): List<PxRect> {
  if (viewWidth <= 0 || viewHeight <= 0) return emptyList()
  return folds.mapNotNull { fold ->
    if (!fold.separating) return@mapNotNull null
    val b = fold.bounds
    val widened =
      if (fold.vertical) {
        val (start, end) = widen(b.left, b.right, minExtentPx)
        PxRect(start, b.top, end, b.bottom)
      } else {
        val (start, end) = widen(b.top, b.bottom, minExtentPx)
        PxRect(b.left, start, b.right, end)
      }
    val local =
      PxRect(
        left = (widened.left - viewLeft).coerceIn(0, viewWidth),
        top = (widened.top - viewTop).coerceIn(0, viewHeight),
        right = (widened.right - viewLeft).coerceIn(0, viewWidth),
        bottom = (widened.bottom - viewTop).coerceIn(0, viewHeight),
      )
    local.takeUnless { it.isEmpty }
  }
}

private fun widen(start: Int, end: Int, minExtent: Int): Pair<Int, Int> {
  val extent = end - start
  if (extent >= minExtent) return start to end
  val center = (start + end) / 2.0
  val half = minExtent / 2.0
  return Math.round(center - half).toInt() to Math.round(center + half).toInt()
}
