package com.swmansion.enriched.markdown.utils.text.span

import android.text.Spanned
import com.swmansion.enriched.markdown.spans.ImageSpan
import com.swmansion.enriched.markdown.spans.LinkPillSpan

enum class ImageSpanWidthMode {
  /** Skip image spans (e.g. table column-width probing). */
  NONE,

  /** Resolve dynamic box height for off-thread Yoga measurement without allocating drawables. */
  MEASURE,

  /** Synchronize block-image width, height, and cached drawable for a display TextView. */
  DISPLAY,
}

/**
 * Primes every span whose size depends on the layout width (pills, images). Call it
 * before building any layout over [text].
 *
 * Returns true when any span's layout metrics or existing display drawable changed,
 * meaning an existing [android.text.Layout] is stale.
 */
fun prepareWidthAwareSpans(
  text: CharSequence?,
  widthPx: Int,
  imageMode: ImageSpanWidthMode = ImageSpanWidthMode.MEASURE,
): Boolean {
  val spanned = text as? Spanned ?: return false
  // widthPx == 1 is the coerceAtLeast(1) fallback for a not-yet-measured view. Priming
  // with it would squeeze pills on screen to a sliver until the next real measure.
  if (widthPx <= 1) return false
  var changed = LinkPillSpan.prepareForMeasurement(spanned, widthPx)
  if (imageMode != ImageSpanWidthMode.NONE) {
    spanned
      .getSpans(0, spanned.length, ImageSpan::class.java)
      .forEach { span ->
        when (imageMode) {
          ImageSpanWidthMode.DISPLAY -> if (span.prepareForDisplay(spanned, widthPx)) changed = true
          ImageSpanWidthMode.MEASURE -> span.prepareForMeasurement(spanned, widthPx)
          ImageSpanWidthMode.NONE -> Unit
        }
      }
  }
  return changed
}
