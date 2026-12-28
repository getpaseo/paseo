package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.text.GetChars
import android.text.Layout
import android.text.Spannable
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.AlignmentSpan
import android.util.TypedValue
import android.view.View.MeasureSpec
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.swmansion.enriched.markdown.accessibility.AccessibleMarkdownTextView
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.spans.CodeBackgroundSpan
import com.swmansion.enriched.markdown.spans.InlineBackgroundGeometry
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.test.MarkdownRenderTestSupport
import com.swmansion.enriched.markdown.test.TestAstFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(manifest = Config.NONE, sdk = [34])
class InlineBackgroundGeometryTest {
  private class ExpectedCleanupException(
    message: String,
  ) : RuntimeException(message)

  private class CountingLayout(
    private val delegate: Layout,
  ) : Layout(delegate.text, delegate.paint, delegate.width, delegate.alignment, delegate.spacingMultiplier, delegate.spacingAdd) {
    var primaryHorizontalCalls = 0
      private set

    override fun getPrimaryHorizontal(offset: Int): Float {
      primaryHorizontalCalls++
      return delegate.getPrimaryHorizontal(offset)
    }

    override fun getLineCount(): Int = delegate.lineCount

    override fun getLineTop(line: Int): Int = delegate.getLineTop(line)

    override fun getLineDescent(line: Int): Int = delegate.getLineDescent(line)

    override fun getLineStart(line: Int): Int = delegate.getLineStart(line)

    override fun getParagraphDirection(line: Int): Int = delegate.getParagraphDirection(line)

    override fun getLineContainsTab(line: Int): Boolean = delegate.getLineContainsTab(line)

    override fun getLineDirections(line: Int): Directions = delegate.getLineDirections(line)

    override fun getTopPadding(): Int = delegate.topPadding

    override fun getBottomPadding(): Int = delegate.bottomPadding

    override fun getEllipsisStart(line: Int): Int = delegate.getEllipsisStart(line)

    override fun getEllipsisCount(line: Int): Int = delegate.getEllipsisCount(line)
  }

  /**
   * Wraps a [Spannable] without being a [SpannableStringBuilder], counting `subSequence` calls so
   * view-draw tests can observe whether [InlineBackgroundGeometry] reused `view.layout` or fell
   * back to slicing a line for a measuring `StaticLayout`.
   */
  private class SubSequenceCountingSpannable(
    private val delegate: Spannable,
  ) : Spannable,
    GetChars {
    var subSequenceCalls = 0

    override val length: Int get() = delegate.length

    override fun get(index: Int): Char = delegate[index]

    override fun subSequence(
      startIndex: Int,
      endIndex: Int,
    ): CharSequence {
      subSequenceCalls++
      return delegate.subSequence(startIndex, endIndex)
    }

    override fun getChars(
      start: Int,
      end: Int,
      dest: CharArray,
      destoff: Int,
    ) = (delegate as GetChars).getChars(start, end, dest, destoff)

    override fun <T : Any?> getSpans(
      start: Int,
      end: Int,
      type: Class<T>,
    ): Array<T> = delegate.getSpans(start, end, type)

    override fun getSpanStart(tag: Any): Int = delegate.getSpanStart(tag)

    override fun getSpanEnd(tag: Any): Int = delegate.getSpanEnd(tag)

    override fun getSpanFlags(tag: Any): Int = delegate.getSpanFlags(tag)

    override fun nextSpanTransition(
      start: Int,
      limit: Int,
      type: Class<*>?,
    ): Int = delegate.nextSpanTransition(start, limit, type)

    override fun setSpan(
      what: Any,
      start: Int,
      end: Int,
      flags: Int,
    ) = delegate.setSpan(what, start, end, flags)

    override fun removeSpan(what: Any) = delegate.removeSpan(what)

    override fun toString(): String = delegate.toString()
  }

  private class ChipRecordingCanvas(
    bitmap: Bitmap,
  ) : Canvas(bitmap) {
    val pathBounds = mutableListOf<RectF>()
    val fillRects = mutableListOf<RectF>()

    override fun drawRoundRect(
      rect: RectF,
      rx: Float,
      ry: Float,
      paint: Paint,
    ) {
      if (paint.style == Paint.Style.FILL) {
        pathBounds.add(RectF(rect))
      }
      super.drawRoundRect(rect, rx, ry, paint)
    }

    override fun drawPath(
      path: Path,
      paint: Paint,
    ) {
      if (paint.style == Paint.Style.FILL) {
        val bounds = RectF()
        @Suppress("DEPRECATION")
        path.computeBounds(bounds, true)
        pathBounds.add(bounds)
      }
      super.drawPath(path, paint)
    }

    override fun drawRect(
      left: Float,
      top: Float,
      right: Float,
      bottom: Float,
      paint: Paint,
    ) {
      if (paint.style == Paint.Style.FILL) {
        fillRects.add(RectF(left, top, right, bottom))
      }
      super.drawRect(left, top, right, bottom, paint)
    }
  }

  private fun codeNode(content: String) = MarkdownASTNode(NodeType.Code, children = listOf(TestAstFactory.text(content)))

  private fun strongNode(vararg children: MarkdownASTNode) = MarkdownASTNode(NodeType.Strong, children = children.toList())

  private fun highlightNode(vararg children: MarkdownASTNode) = MarkdownASTNode(NodeType.Highlight, children = children.toList())

  private fun buildVisibleStyle(): StyleConfig {
    val context = RuntimeEnvironment.getApplication()
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(context)
    return StyleConfig(EnrichedMarkdownPreparedRenderTest.buildFullStyleMap(), context, false, 0f)
  }

  private fun buildStaticLayout(
    text: CharSequence,
    paint: TextPaint,
    width: Int,
  ): StaticLayout = StaticLayout.Builder.obtain(text, 0, text.length, paint, width).build()

  private fun assertRectsEqual(
    label: String,
    expected: List<RectF>,
    actual: List<RectF>,
  ) {
    assertEquals("$label count must match fallback", expected.size, actual.size)
    for (i in actual.indices) {
      assertEquals("$label[$i] left", expected[i].left, actual[i].left, 0f)
      assertEquals("$label[$i] top", expected[i].top, actual[i].top, 0f)
      assertEquals("$label[$i] right", expected[i].right, actual[i].right, 0f)
      assertEquals("$label[$i] bottom", expected[i].bottom, actual[i].bottom, 0f)
    }
  }

  @Test
  fun withLayoutReusesActiveLayoutAndMatchesFallbackOffsets() {
    val style = buildVisibleStyle()
    val spanned =
      MarkdownRenderTestSupport.render(
        style,
        TestAstFactory.paragraph(
          TestAstFactory.text("Prefix "),
          codeNode("alpha"),
          TestAstFactory.text(" middle "),
          codeNode("beta_token"),
        ),
      )
    val paint = TextPaint().apply { textSize = style.paragraphStyle.fontSize }
    val staticLayout = buildStaticLayout(spanned, paint, width = 600)
    val counting = CountingLayout(staticLayout)

    val spans = spanned.getSpans(0, spanned.length, CodeBackgroundSpan::class.java)
    assertEquals(2, spans.size)

    for (span in spans) {
      val start = spanned.getSpanStart(span)
      val end = spanned.getSpanEnd(span)
      val lineStart = staticLayout.getLineStart(0)
      val lineEnd = staticLayout.getLineEnd(0)

      val fallbackStart = InlineBackgroundGeometry.horizontalOffset(spanned, lineStart, lineEnd, start, paint, 0)
      val fallbackEnd = InlineBackgroundGeometry.horizontalOffset(spanned, lineStart, lineEnd, end, paint, 0)

      val reusedStart =
        InlineBackgroundGeometry.withLayout(counting) {
          InlineBackgroundGeometry.horizontalOffset(spanned, lineStart, lineEnd, start, paint, 0)
        }
      val reusedEnd =
        InlineBackgroundGeometry.withLayout(counting) {
          InlineBackgroundGeometry.horizontalOffset(spanned, lineStart, lineEnd, end, paint, 0)
        }

      assertEquals(fallbackStart, reusedStart, 0f)
      assertEquals(fallbackEnd, reusedEnd, 0f)
    }
    assertEquals("Expected active layout to be queried for every chip bound", 4, counting.primaryHorizontalCalls)

    // Confirm active layout was cleared after withLayout returned.
    InlineBackgroundGeometry.horizontalOffset(spanned, 0, staticLayout.getLineEnd(0), 3, paint, 0)
    assertEquals(4, counting.primaryHorizontalCalls)
  }

  @Test
  fun alignedLineUsesLayoutOriginForBothLeadingStartAndEnd() {
    val style = buildVisibleStyle()
    for (alignment in listOf(Layout.Alignment.ALIGN_CENTER, Layout.Alignment.ALIGN_OPPOSITE)) {
      val spanned =
        SpannableStringBuilder(
          MarkdownRenderTestSupport.render(
            style,
            TestAstFactory.paragraph(codeNode("code")),
          ),
        ).apply {
          setSpan(AlignmentSpan.Standard(alignment), 0, length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
        }
      val paint = TextPaint().apply { textSize = style.paragraphStyle.fontSize }
      val layout = buildStaticLayout(spanned, paint, width = 400)
      val counting = CountingLayout(layout)

      val span = spanned.getSpans(0, spanned.length, CodeBackgroundSpan::class.java).single()
      val spanStart = spanned.getSpanStart(span)
      val spanEnd = spanned.getSpanEnd(span)
      val lineStart = layout.getLineStart(0)
      val lineEnd = layout.getLineEnd(0)
      assertEquals(lineStart, spanStart)

      val (startX, endX) =
        InlineBackgroundGeometry.withLayout(counting) {
          InlineBackgroundGeometry.horizontalOffset(spanned, lineStart, lineEnd, spanStart, paint, 0) to
            InlineBackgroundGeometry.horizontalOffset(spanned, lineStart, lineEnd, spanEnd, paint, 0)
        }

      assertEquals("Both leading start and end should query the aligned layout", 2, counting.primaryHorizontalCalls)
      assertEquals(layout.getPrimaryHorizontal(spanStart), startX, 0f)
      assertEquals(layout.getPrimaryHorizontal(spanEnd), endX, 0f)
      assertTrue("$alignment leading chip start must reflect aligned glyph origin (> 0)", startX > 0f)
      assertTrue("$alignment chip width must stay tight to glyphs, not cover leading whitespace", endX - startX < 200f)
    }
  }

  @Test
  fun fallsBackWhenLayoutIsNullOrMismatchedOrAtLineBoundary() {
    val style = buildVisibleStyle()
    val spanned =
      MarkdownRenderTestSupport.render(
        style,
        TestAstFactory.paragraph(
          TestAstFactory.text("One two "),
          codeNode("wrapped_inline_code_segment"),
          TestAstFactory.text(" tail"),
        ),
      )
    val paint = TextPaint().apply { textSize = style.paragraphStyle.fontSize }
    val narrow = buildStaticLayout(spanned, paint, width = 140)
    assertTrue("Expected multi-line wrap at width 140", narrow.lineCount >= 2)
    val wide = buildStaticLayout(spanned, paint, width = 800)

    val line0Start = narrow.getLineStart(0)
    val line0End = narrow.getLineEnd(0)
    val midIndex = (line0Start + line0End) / 2
    val expectedMid = InlineBackgroundGeometry.horizontalOffset(spanned, line0Start, line0End, midIndex, paint, 0)
    val expectedLine0End = InlineBackgroundGeometry.horizontalOffset(spanned, line0Start, line0End, line0End, paint, 0)

    // 1. Null layout inside withLayout falls back cleanly.
    val nullResult =
      InlineBackgroundGeometry.withLayout(null) {
        InlineBackgroundGeometry.horizontalOffset(spanned, line0Start, line0End, midIndex, paint, 0)
      }
    assertEquals(expectedMid, nullResult, 0f)

    // 2. Different CharSequence instance (layout.text !== text) falls back without querying layout.
    val copy = SpannableString(spanned)
    val copyCounting = CountingLayout(buildStaticLayout(copy, paint, width = 140))
    val copyResult =
      InlineBackgroundGeometry.withLayout(copyCounting) {
        InlineBackgroundGeometry.horizontalOffset(spanned, line0Start, line0End, midIndex, paint, 0)
      }
    assertEquals(0, copyCounting.primaryHorizontalCalls)
    assertEquals(expectedMid, copyResult, 0f)

    // 3. Mismatched line bounds (wide layout vs narrow line bounds) falls back without querying layout.
    val wideCounting = CountingLayout(wide)
    val boundsMismatchResult =
      InlineBackgroundGeometry.withLayout(wideCounting) {
        InlineBackgroundGeometry.horizontalOffset(spanned, line0Start, line0End, midIndex, paint, 0)
      }
    assertEquals(0, wideCounting.primaryHorizontalCalls)
    assertEquals(expectedMid, boundsMismatchResult, 0f)

    // 4. Soft-wrap boundary (index == lineEnd && index < text.length) must fall back so it never reads x=0 of line+1.
    val narrowCounting = CountingLayout(narrow)
    val boundaryResult =
      InlineBackgroundGeometry.withLayout(narrowCounting) {
        InlineBackgroundGeometry.horizontalOffset(spanned, line0Start, line0End, line0End, paint, 0)
      }
    assertEquals(0, narrowCounting.primaryHorizontalCalls)
    assertEquals(expectedLine0End, boundaryResult, 0f)
    assertTrue("Expected positive x at line end, not next line's 0", boundaryResult > 0f)

    // 5. Trailing newline at text.length: getLineForOffset(text.length) lands on the trailing empty line, so fallback applies.
    val trailingNewline = SpannableStringBuilder("hello\n")
    val nlLayout = CountingLayout(buildStaticLayout(trailingNewline, paint, width = 400))
    val nlFallback = InlineBackgroundGeometry.horizontalOffset(trailingNewline, 0, trailingNewline.length, trailingNewline.length, paint, 0)
    val nlResult =
      InlineBackgroundGeometry.withLayout(nlLayout) {
        InlineBackgroundGeometry.horizontalOffset(trailingNewline, 0, trailingNewline.length, trailingNewline.length, paint, 0)
      }
    assertEquals(0, nlLayout.primaryHorizontalCalls)
    assertEquals(nlFallback, nlResult, 0f)
  }

  @Test
  fun nestedWithLayoutAndExceptionCleanupRestorePreviousLayout() {
    val paint = TextPaint().apply { textSize = 16f }
    val outerText = SpannableStringBuilder("outer text here")
    val innerText = SpannableStringBuilder("inner text here")
    val outer = CountingLayout(buildStaticLayout(outerText, paint, width = 400))
    val inner = CountingLayout(buildStaticLayout(innerText, paint, width = 400))

    // Outside withLayout: neither layout is queried.
    InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 5, paint, 0)
    assertEquals(0, outer.primaryHorizontalCalls)

    InlineBackgroundGeometry.withLayout(outer) {
      InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 5, paint, 0)
      assertEquals(1, outer.primaryHorizontalCalls)

      InlineBackgroundGeometry.withLayout(inner) {
        InlineBackgroundGeometry.horizontalOffset(innerText, 0, innerText.length, 5, paint, 0)
        assertEquals(1, inner.primaryHorizontalCalls)
        assertEquals(1, outer.primaryHorizontalCalls)
      }

      // Outer restored after inner returns.
      InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 6, paint, 0)
      assertEquals(2, outer.primaryHorizontalCalls)

      // Exception inside nested withLayout still restores outer.
      val caughtInner =
        runCatching {
          InlineBackgroundGeometry.withLayout(inner) {
            InlineBackgroundGeometry.horizontalOffset(innerText, 0, innerText.length, 4, paint, 0)
            throw ExpectedCleanupException("nested boom")
          }
        }
      assertTrue(caughtInner.exceptionOrNull() is ExpectedCleanupException)
      assertEquals(2, inner.primaryHorizontalCalls)

      InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 7, paint, 0)
      assertEquals("Outer layout must be active again after nested exception", 3, outer.primaryHorizontalCalls)
    }

    // Exception inside top-level withLayout clears the active layout.
    val caughtOuter =
      runCatching {
        InlineBackgroundGeometry.withLayout(outer) {
          InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 4, paint, 0)
          throw ExpectedCleanupException("outer boom")
        }
      }
    assertTrue(caughtOuter.exceptionOrNull() is ExpectedCleanupException)
    assertEquals(4, outer.primaryHorizontalCalls)

    // Subsequent call must not touch outer.
    InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 5, paint, 0)
    assertEquals(4, outer.primaryHorizontalCalls)
  }

  @Test
  fun internalTextAndMarkdownTextOnDrawReuseLayoutWithExactChipAndPixelParity() {
    val context = RuntimeEnvironment.getApplication()
    val style = buildVisibleStyle()
    val doc =
      MarkdownRenderTestSupport.render(
        style,
        TestAstFactory.paragraph(
          codeNode("leading"),
          TestAstFactory.text(" mid "),
          codeNode("single_chip"),
          TestAstFactory.text(" "),
          strongNode(codeNode("bold_code")),
          TestAstFactory.text(" "),
          highlightNode(TestAstFactory.text("marked")),
        ),
        TestAstFactory.paragraph(
          TestAstFactory.text("Wrap test "),
          codeNode("very_long_inline_code_identifier_that_wraps_across_multiple_lines"),
          TestAstFactory.text(" and "),
          codeNode("end_chip"),
        ),
        TestAstFactory.unorderedList(
          TestAstFactory.listItem(
            TestAstFactory.paragraph(
              TestAstFactory.text("Item "),
              codeNode("list_code_chip_wrapping_on_narrow_width"),
              TestAstFactory.text(" done"),
            ),
          ),
        ),
      )

    fun verifyView(
      name: String,
      view: AccessibleMarkdownTextView,
      applyText: (Spannable) -> Unit,
    ) {
      val tracked = SubSequenceCountingSpannable(SpannableStringBuilder(doc))
      applyText(tracked)

      val width = 220
      view.measure(
        MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
        MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
      )
      val height = view.measuredHeight.coerceAtLeast(1)
      view.layout(0, 0, width, height)

      val viewLayout = view.layout
      assertTrue("$name should wrap into multiple lines", viewLayout != null && viewLayout.lineCount >= 4)

      // 1. Draw through the view's onDraw: must reuse view.layout without slicing lines for fallback StaticLayout.
      tracked.subSequenceCalls = 0
      val reusedBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
      val reusedCanvas = ChipRecordingCanvas(reusedBitmap)
      view.draw(reusedCanvas)
      val onDrawFallbacks = tracked.subSequenceCalls

      // 2. Draw the exact same layout outside onDraw so InlineBackgroundGeometry takes the fallback path.
      tracked.subSequenceCalls = 0
      val fallbackBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
      val fallbackCanvas = ChipRecordingCanvas(fallbackBitmap)
      viewLayout!!.draw(fallbackCanvas)
      val outsideOnDrawFallbacks = tracked.subSequenceCalls

      assertTrue(
        "$name fallback path outside onDraw must invoke measuring subSequence (got $outsideOnDrawFallbacks)",
        outsideOnDrawFallbacks >= 6,
      )
      assertTrue(
        "$name onDraw must avoid fallback StaticLayout measurements for interior chips (onDraw=$onDrawFallbacks, fallback=$outsideOnDrawFallbacks)",
        onDrawFallbacks < outsideOnDrawFallbacks,
      )

      assertTrue("$name should have recorded code chip paths", reusedCanvas.pathBounds.isNotEmpty())
      assertTrue("$name should have recorded highlight fill rects", reusedCanvas.fillRects.isNotEmpty())
      assertRectsEqual("$name code chip", fallbackCanvas.pathBounds, reusedCanvas.pathBounds)
      assertRectsEqual("$name highlight rect", fallbackCanvas.fillRects, reusedCanvas.fillRects)

      var diffPixels = 0
      for (y in 0 until height) {
        for (x in 0 until width) {
          if (reusedBitmap.getPixel(x, y) != fallbackBitmap.getPixel(x, y)) diffPixels++
        }
      }
      reusedBitmap.recycle()
      fallbackBitmap.recycle()
      assertEquals("$name reused-layout pixels must match fallback pixels identically", 0, diffPixels)
    }

    val internalText =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
      }
    verifyView("EnrichedMarkdownInternalText", internalText) { internalText.applyStyledText(it) }

    val markdownText =
      EnrichedMarkdownText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
      }
    verifyView("EnrichedMarkdownText", markdownText) { markdownText.text = it }
    markdownText.cleanup()
  }
}
