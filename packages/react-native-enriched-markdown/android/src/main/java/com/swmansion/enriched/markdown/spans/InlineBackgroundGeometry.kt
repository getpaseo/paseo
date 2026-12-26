package com.swmansion.enriched.markdown.spans

import android.graphics.Paint
import android.text.Layout
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.LeadingMarginSpan

internal object InlineBackgroundGeometry {
  private val drawingLayout = ThreadLocal<Layout?>()

  internal val activeLayout: Layout?
    get() = drawingLayout.get()

  internal fun pushLayout(layout: Layout?): Layout? {
    val previous = drawingLayout.get()
    drawingLayout.set(layout)
    return previous
  }

  internal fun popLayout(previous: Layout?) {
    if (previous == null) {
      drawingLayout.remove()
    } else {
      drawingLayout.set(previous)
    }
  }

  internal inline fun <T> withLayout(
    layout: Layout?,
    block: () -> T,
  ): T {
    val previous = pushLayout(layout)
    return try {
      block()
    } finally {
      popLayout(previous)
    }
  }

  /**
   * Returns the x position of [index] relative to the line's left edge. Reuses the active
   * [Layout] during `onDraw` when it owns [text] and its line bounds match `[lineStart, lineEnd]`,
   * falling back to a single-line measuring layout otherwise. Both paths include any
   * [LeadingMarginSpan], so only the early return adds [leadingMargin] itself.
   */
  fun horizontalOffset(
    text: CharSequence,
    lineStart: Int,
    lineEnd: Int,
    index: Int,
    paint: Paint,
    leadingMargin: Int,
  ): Float {
    if (index <= lineStart) return leadingMargin.toFloat()
    val layout = drawingLayout.get()
    if (layout != null && canReuseLayout(layout, text, lineStart, lineEnd, index)) {
      return layout.getPrimaryHorizontal(index)
    }
    return measureHorizontalOffset(text, lineStart, lineEnd, index, paint)
  }

  private fun canReuseLayout(
    layout: Layout,
    text: CharSequence,
    lineStart: Int,
    lineEnd: Int,
    index: Int,
  ): Boolean {
    if (layout.text !== text) return false
    val lineCount = layout.lineCount
    if (lineCount <= 0) return false
    if (lineStart < 0 || lineEnd <= lineStart || lineEnd > text.length) return false
    if (index !in (lineStart + 1)..lineEnd) return false
    val line = layout.getLineForOffset(index)
    if (line !in 0 until lineCount) return false
    return layout.getLineStart(line) == lineStart && layout.getLineEnd(line) == lineEnd
  }

  private fun measureHorizontalOffset(
    text: CharSequence,
    lineStart: Int,
    lineEnd: Int,
    index: Int,
    paint: Paint,
  ): Float {
    val lineText = text.subSequence(lineStart, lineEnd)
    val textPaint = paint as? TextPaint ?: TextPaint(paint)
    val layout = StaticLayout.Builder.obtain(lineText, 0, lineText.length, textPaint, 10000).build()
    return layout.getPrimaryHorizontal(index - lineStart)
  }

  fun leadingMarginAt(
    text: Spanned,
    lineStart: Int,
  ): Int {
    if (lineStart >= text.length) return 0
    val spans = text.getSpans(lineStart, lineStart + 1, LeadingMarginSpan::class.java)
    var margin = 0
    for (span in spans) {
      margin += span.getLeadingMargin(false)
    }
    return margin
  }
}
