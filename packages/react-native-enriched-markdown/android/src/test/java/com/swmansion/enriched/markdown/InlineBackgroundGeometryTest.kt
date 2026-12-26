package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.text.Layout
import android.text.SpannableString
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.LineBackgroundSpan
import android.view.View.MeasureSpec
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.spans.CodeBackgroundSpan
import com.swmansion.enriched.markdown.spans.InlineBackgroundGeometry
import com.swmansion.enriched.markdown.test.MarkdownRenderTestSupport
import com.swmansion.enriched.markdown.test.TestAstFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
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

  private class ChipRecordingCanvas(
    bitmap: Bitmap,
  ) : Canvas(bitmap) {
    val pathBounds = mutableListOf<RectF>()
    val fillRects = mutableListOf<RectF>()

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

  private fun buildStyle() =
    MarkdownRenderTestSupport.styleConfig().let {
      // Rebuild with visible code & highlight backgrounds so bitmap parity also verifies painted pixels.
      val context = RuntimeEnvironment.getApplication()
      val styleMap = EnrichedMarkdownPreparedRenderTest.buildFullStyleMap()
      com.swmansion.enriched.markdown.styles.StyleConfig(styleMap, context, false, 0f)
    }

  private fun buildStaticLayout(
    text: CharSequence,
    paint: TextPaint,
    width: Int,
  ): StaticLayout = StaticLayout.Builder.obtain(text, 0, text.length, paint, width).build()

  @Test
  fun withLayoutReusesActiveLayoutAndMatchesFallbackOffsets() {
    val style = buildStyle()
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
    assertEquals("Expected active layout to be queried for every non-line-start chip bound", 4, counting.primaryHorizontalCalls)
    assertNull(InlineBackgroundGeometry.activeLayout)
  }

  @Test
  fun fallsBackWhenLayoutIsNullOrMismatchedOrAtLineBoundary() {
    val style = buildStyle()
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

    assertNull(InlineBackgroundGeometry.activeLayout)

    InlineBackgroundGeometry.withLayout(outer) {
      assertSame(outer, InlineBackgroundGeometry.activeLayout)
      InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 5, paint, 0)
      assertEquals(1, outer.primaryHorizontalCalls)

      InlineBackgroundGeometry.withLayout(inner) {
        assertSame(inner, InlineBackgroundGeometry.activeLayout)
        InlineBackgroundGeometry.horizontalOffset(innerText, 0, innerText.length, 5, paint, 0)
        assertEquals(1, inner.primaryHorizontalCalls)
        assertEquals(1, outer.primaryHorizontalCalls)
      }

      // Outer restored after inner returns.
      assertSame(outer, InlineBackgroundGeometry.activeLayout)
      InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 6, paint, 0)
      assertEquals(2, outer.primaryHorizontalCalls)

      // Exception inside nested withLayout still restores outer.
      val caughtInner =
        runCatching {
          InlineBackgroundGeometry.withLayout(inner) {
            assertSame(inner, InlineBackgroundGeometry.activeLayout)
            error("nested boom")
          }
        }
      assertTrue(caughtInner.isFailure)
      assertSame(outer, InlineBackgroundGeometry.activeLayout)
    }

    assertNull(InlineBackgroundGeometry.activeLayout)

    // Exception inside top-level withLayout clears activeLayout.
    val caughtOuter =
      runCatching {
        InlineBackgroundGeometry.withLayout(outer) {
          assertSame(outer, InlineBackgroundGeometry.activeLayout)
          error("outer boom")
        }
      }
    assertTrue(caughtOuter.isFailure)
    assertNull(InlineBackgroundGeometry.activeLayout)

    // Subsequent call does not touch outer.
    val callsBefore = outer.primaryHorizontalCalls
    InlineBackgroundGeometry.horizontalOffset(outerText, 0, outerText.length, 5, paint, 0)
    assertEquals(callsBefore, outer.primaryHorizontalCalls)
  }

  @Test
  fun internalTextAndMarkdownTextOnDrawReuseLayoutWithExactChipAndPixelParity() {
    val context = RuntimeEnvironment.getApplication()
    val style = buildStyle()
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
      view: com.swmansion.enriched.markdown.accessibility.AccessibleMarkdownTextView,
      applyText: (SpannableStringBuilder) -> Unit,
    ) {
      val observedLayouts = mutableListOf<Layout?>()
      val builder = SpannableStringBuilder(doc)
      val probe =
        object : LineBackgroundSpan {
          override fun drawBackground(
            canvas: Canvas,
            paint: Paint,
            left: Int,
            right: Int,
            top: Int,
            baseline: Int,
            bottom: Int,
            text: CharSequence,
            start: Int,
            end: Int,
            lineNumber: Int,
          ) {
            observedLayouts.add(InlineBackgroundGeometry.activeLayout)
          }
        }
      builder.setSpan(probe, 0, builder.length, Spanned.SPAN_INCLUSIVE_EXCLUSIVE)
      applyText(builder)

      val width = 220
      view.measure(
        MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
        MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
      )
      val height = view.measuredHeight.coerceAtLeast(1)
      view.layout(0, 0, width, height)

      val viewLayout = view.layout
      assertTrue("$name should wrap into multiple lines", viewLayout != null && viewLayout.lineCount >= 4)

      val reusedBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
      val reusedCanvas = ChipRecordingCanvas(reusedBitmap)
      view.draw(reusedCanvas)

      assertNull("$name must clear activeLayout after onDraw", InlineBackgroundGeometry.activeLayout)
      assertTrue("$name probe should observe draws", observedLayouts.isNotEmpty())
      assertTrue("$name onDraw must bind view.layout during draw", observedLayouts.all { it === viewLayout })

      // Draw the exact same layout outside onDraw so InlineBackgroundGeometry takes the fallback path.
      observedLayouts.clear()
      val fallbackBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
      val fallbackCanvas = ChipRecordingCanvas(fallbackBitmap)
      viewLayout!!.draw(fallbackCanvas)

      assertTrue("$name fallback draw should observe null activeLayout", observedLayouts.all { it == null })
      assertTrue("$name should have recorded code chip paths", reusedCanvas.pathBounds.isNotEmpty())
      assertEquals("$name chip path count must match fallback", fallbackCanvas.pathBounds.size, reusedCanvas.pathBounds.size)
      for (i in reusedCanvas.pathBounds.indices) {
        val expected = fallbackCanvas.pathBounds[i]
        val actual = reusedCanvas.pathBounds[i]
        assertEquals("$name chip[$i] left", expected.left, actual.left, 0f)
        assertEquals("$name chip[$i] top", expected.top, actual.top, 0f)
        assertEquals("$name chip[$i] right", expected.right, actual.right, 0f)
        assertEquals("$name chip[$i] bottom", expected.bottom, actual.bottom, 0f)
      }
      assertEquals("$name highlight rect count must match fallback", fallbackCanvas.fillRects.size, reusedCanvas.fillRects.size)
      for (i in reusedCanvas.fillRects.indices) {
        val expected = fallbackCanvas.fillRects[i]
        val actual = reusedCanvas.fillRects[i]
        assertEquals("$name rect[$i] left", expected.left, actual.left, 0f)
        assertEquals("$name rect[$i] top", expected.top, actual.top, 0f)
        assertEquals("$name rect[$i] right", expected.right, actual.right, 0f)
        assertEquals("$name rect[$i] bottom", expected.bottom, actual.bottom, 0f)
      }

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

    val internalText = EnrichedMarkdownInternalText(context).apply {
      setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
    }
    verifyView("EnrichedMarkdownInternalText", internalText) { internalText.applyStyledText(it) }

    val markdownText = EnrichedMarkdownText(context).apply {
      setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
    }
    verifyView("EnrichedMarkdownText", markdownText) { markdownText.text = it }
    markdownText.cleanup()
  }
}
