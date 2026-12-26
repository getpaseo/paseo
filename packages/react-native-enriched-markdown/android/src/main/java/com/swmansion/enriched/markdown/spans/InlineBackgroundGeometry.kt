package com.swmansion.enriched.markdown.spans

import android.graphics.Paint
import android.text.Layout
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.LeadingMarginSpan

internal object InlineBackgroundGeometry {
  // The layout a text view is drawing, set only for the duration of its draw (main thread).
  private var drawingLayout: Layout? = null

  /**
   * Runs [draw] with [layout] as the layout whose line backgrounds are being drawn, so they take
   * their positions from it instead of laying the line out again.
   */
  inline fun drawing(
    layout: Layout?,
    draw: () -> Unit,
  ) {
    val previous = swapDrawingLayout(layout)
    try {
      draw()
    } finally {
      swapDrawingLayout(previous)
    }
  }

  @PublishedApi
  internal fun swapDrawingLayout(layout: Layout?): Layout? {
    val previous = drawingLayout
    drawingLayout = layout
    return previous
  }

  /**
   * Returns the x position of [index] relative to the line's left edge. The measuring layout keeps
   * the line's spans, so a LeadingMarginSpan is already folded into getPrimaryHorizontal — only the
   * early return, which builds no layout, adds [leadingMargin] itself.
   *
   * While a text view draws [text], the position comes from that view's layout. A second layout of
   * the line alone does not place glyphs where the view does: on Android 17 the two disagreed by up
   * to 40 px after CJK text, so inline code and highlight boxes drifted off their text.
   */
  fun horizontalOffset(
    text: CharSequence,
    lineStart: Int,
    lineEnd: Int,
    index: Int,
    paint: Paint,
    leadingMargin: Int,
  ): Float {
    val drawn = drawingLayout
    if (drawn != null && drawn.text === text) return drawnOffset(drawn, lineStart, lineEnd, index)
    if (index <= lineStart) return leadingMargin.toFloat()
    val lineText = text.subSequence(lineStart, lineEnd)
    val textPaint = paint as? TextPaint ?: TextPaint(paint)
    val layout = StaticLayout.Builder.obtain(lineText, 0, lineText.length, textPaint, 10000).build()
    return layout.getPrimaryHorizontal(index - lineStart)
  }

  // getPrimaryHorizontal at a wrapped line's end answers for the next line, so the line's own end
  // is where its text stops.
  private fun drawnOffset(
    layout: Layout,
    lineStart: Int,
    lineEnd: Int,
    index: Int,
  ): Float {
    if (lineStart >= lineEnd || index < lineEnd) return layout.getPrimaryHorizontal(maxOf(index, lineStart))
    val line = layout.getLineForOffset(lineStart)
    val start = layout.getPrimaryHorizontal(lineStart)
    val rightToLeft = layout.getParagraphDirection(line) == Layout.DIR_RIGHT_TO_LEFT
    val margin = if (rightToLeft) layout.width - layout.getParagraphRight(line) else layout.getParagraphLeft(line)
    val extent = layout.getLineMax(line) - margin
    return if (rightToLeft) start - extent else start + extent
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
