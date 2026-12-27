package com.swmansion.enriched.markdown.utils.text.span

import android.text.Spanned
import com.swmansion.enriched.markdown.spans.ImageSpan
import com.swmansion.enriched.markdown.spans.LinkPillSpan

/**
 * Primes every span whose size depends on the layout width (pills, images). Call it
 * before building any layout over [text].
 *
 * - During off-thread Yoga measurement (`includeImages = true`, `displayImages = false`),
 *   images only resolve dynamic box height without allocating drawables.
 * - On a display [android.widget.TextView] (`displayImages = true`), block images also
 *   synchronize their width and cached drawable synchronously before layout/draw.
 *
 * Returns true when any span's layout metrics or existing display drawable changed,
 * meaning an existing [android.text.Layout] is stale.
 */
fun prepareWidthAwareSpans(
  text: CharSequence?,
  widthPx: Int,
  includeImages: Boolean = true,
  displayImages: Boolean = false,
): Boolean {
  val spanned = text as? Spanned ?: return false
  // widthPx == 1 is the coerceAtLeast(1) fallback for a not-yet-measured view. Priming
  // with it would squeeze pills on screen to a sliver until the next real measure.
  if (widthPx <= 1) return false
  var changed = LinkPillSpan.prepareForMeasurement(spanned, widthPx)
  if (includeImages || displayImages) {
    spanned
      .getSpans(0, spanned.length, ImageSpan::class.java)
      .forEach { span ->
        if (displayImages) {
          if (span.prepareForDisplay(spanned, widthPx)) changed = true
        } else {
          span.prepareForMeasurement(spanned, widthPx)
        }
      }
  }
  return changed
}
