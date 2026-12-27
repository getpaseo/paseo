package com.swmansion.enriched.markdown

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.os.Looper
import android.text.Selection
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.LineBackgroundSpan
import android.util.TypedValue
import android.view.ContextThemeWrapper
import android.view.View
import android.view.View.MeasureSpec
import android.view.ViewTreeObserver
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.spans.ImageSpan
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.test.MarkdownRenderTestSupport
import com.swmansion.enriched.markdown.test.TestAstFactory
import com.swmansion.enriched.markdown.utils.text.ImageCache
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(manifest = Config.NONE, sdk = [34])
class ViewportDrawClipperTest {
  private lateinit var context: Context
  private lateinit var style: StyleConfig

  private class LineTrackingSpan : LineBackgroundSpan {
    val drawnLines = mutableListOf<Int>()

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
      drawnLines.add(lineNumber)
    }
  }

  private fun clearInvalidated(view: View) {
    shadowOf(view).clearWasInvalidated()
  }

  private fun wasInvalidated(view: View): Boolean = shadowOf(view).wasInvalidated()

  private fun dispatchScrollChanged(observer: ViewTreeObserver) {
    ReflectionHelpers.callInstanceMethod<Unit>(observer, "dispatchOnScrollChanged")
  }

  private fun observerListenerCount(
    observer: ViewTreeObserver,
    fieldName: String,
  ): Int {
    val list: Any = ReflectionHelpers.getField(observer, fieldName) ?: return 0
    return ReflectionHelpers.callInstanceMethod(list, "size")
  }

  @Before
  fun setUp() {
    context = ContextThemeWrapper(RuntimeEnvironment.getApplication(), androidx.appcompat.R.style.Theme_AppCompat)
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(context)
    style = StyleConfig(EnrichedMarkdownPreparedRenderTest.buildFullStyleMap(), context, false, 0f)
  }

  private fun buildLongMarkdownSpannable(paragraphCount: Int = 60): Pair<SpannableStringBuilder, LineTrackingSpan> {
    val blocks =
      (1..paragraphCount).map { i ->
        TestAstFactory.paragraph(
          TestAstFactory.text("Paragraph $i with "),
          MarkdownASTNode(NodeType.Code, children = listOf(TestAstFactory.text("chip_$i"))),
          TestAstFactory.text(" and enough prose to wrap across lines in a narrow viewport."),
        )
      }
    val rendered = SpannableStringBuilder(MarkdownRenderTestSupport.render(style, *blocks.toTypedArray()))
    val tracker = LineTrackingSpan()
    rendered.setSpan(tracker, 0, rendered.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)
    return rendered to tracker
  }

  private fun mountInScrollView(
    contentView: View,
    viewportWidth: Int = 360,
    viewportHeight: Int = 400,
    topSpacerHeight: Int = 0,
    bottomSpacerHeight: Int = 0,
  ): Pair<ScrollView, LinearLayout> {
    val scrollView = ScrollView(context)
    val column =
      LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
      }
    if (topSpacerHeight > 0) {
      column.addView(
        View(context),
        LinearLayout.LayoutParams(viewportWidth, topSpacerHeight),
      )
    }
    column.addView(contentView, LinearLayout.LayoutParams(viewportWidth, LinearLayout.LayoutParams.WRAP_CONTENT))
    if (bottomSpacerHeight > 0) {
      column.addView(
        View(context),
        LinearLayout.LayoutParams(viewportWidth, bottomSpacerHeight),
      )
    }
    scrollView.addView(column, FrameLayout.LayoutParams(viewportWidth, FrameLayout.LayoutParams.WRAP_CONTENT))

    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    activity.setContentView(scrollView, FrameLayout.LayoutParams(viewportWidth, viewportHeight))
    scrollView.measure(
      MeasureSpec.makeMeasureSpec(viewportWidth, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(viewportHeight, MeasureSpec.EXACTLY),
    )
    scrollView.layout(0, 0, viewportWidth, viewportHeight)
    shadowOf(Looper.getMainLooper()).idle()
    return scrollView to column
  }

  private fun drawHardware(
    view: EnrichedMarkdownInternalText,
    width: Int = view.width,
    height: Int = view.height,
  ): Bitmap {
    val prev = view.viewportDrawClipper.isHardwareCanvas
    view.viewportDrawClipper.isHardwareCanvas = { true }
    return try {
      val bitmap = Bitmap.createBitmap(width.coerceAtLeast(1), height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
      bitmap.eraseColor(Color.WHITE)
      view.draw(Canvas(bitmap))
      bitmap
    } finally {
      view.viewportDrawClipper.isHardwareCanvas = prev
    }
  }

  private fun drawSoftware(
    view: EnrichedMarkdownInternalText,
    width: Int = view.width,
    height: Int = view.height,
  ): Bitmap {
    val bitmap = Bitmap.createBitmap(width.coerceAtLeast(1), height.coerceAtLeast(1), Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(Color.WHITE)
    view.draw(Canvas(bitmap))
    return bitmap
  }

  private fun assertRegionPixelsEqual(
    expected: Bitmap,
    actual: Bitmap,
    top: Int,
    bottom: Int,
  ) {
    val y0 = top.coerceAtLeast(0)
    val y1 = bottom.coerceAtMost(minOf(expected.height, actual.height))
    var diffs = 0
    for (y in y0 until y1) {
      for (x in 0 until minOf(expected.width, actual.width)) {
        if (expected.getPixel(x, y) != actual.getPixel(x, y)) diffs++
      }
    }
    assertEquals("Expected 0 differing pixels in y=$y0..$y1", 0, diffs)
  }

  private fun countColorPixels(
    bitmap: Bitmap,
    color: Int,
    top: Int,
    bottom: Int,
  ): Int {
    val y0 = top.coerceAtLeast(0)
    val y1 = bottom.coerceAtMost(bitmap.height)
    var count = 0
    for (y in y0 until y1) {
      for (x in 0 until bitmap.width) {
        if (bitmap.getPixel(x, y) == color) count++
      }
    }
    return count
  }

  @Test
  fun tallMessageScrolledToBottomDrawsOnlyVisibleWindowWithExactPixelParity() {
    val (spanned, tracker) = buildLongMarkdownSpannable(paragraphCount = 60)
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    val (scrollView, _) = mountInScrollView(view, viewportWidth = 360, viewportHeight = 400)
    assertTrue("Message must be tall enough to span multiple screens", view.height > 1500)

    val bottomScrollY = (view.height - scrollView.height).coerceAtLeast(0)
    scrollView.scrollTo(0, bottomScrollY)

    // Draw clipped hardware frame FIRST (before any software reference draw)
    tracker.drawnLines.clear()
    val clipped = drawHardware(view)
    val totalLines = view.layout.lineCount
    assertTrue("Expected tall layout (>= 80 lines), got $totalLines", totalLines >= 80)
    assertTrue(
      "Clipped hardware draw must skip at least half the off-screen lines (drew ${tracker.drawnLines.size} of $totalLines)",
      tracker.drawnLines.size < totalLines / 2,
    )
    assertFalse("Line 0 far above the viewport must not be drawn on initial bottom frame", 0 in tracker.drawnLines)
    assertTrue("Last visible line must be drawn", (totalLines - 1) in tracker.drawnLines)
    assertTrue("Clipper should stay active while top portion is unrecorded", view.viewportDrawClipper.isClipped)

    // Reference full unclipped bitmap via software canvas (bypasses viewport clipper)
    val unclipped = drawSoftware(view)
    // Visible viewport region [bottomScrollY..view.height] must match unclipped pixels identically
    assertRegionPixelsEqual(unclipped, clipped, bottomScrollY, view.height)

    unclipped.recycle()
    clipped.recycle()
  }

  @Test
  fun scrollReserveOffsetShiftWithoutViewportChangeDoesNotInvalidate() {
    val (spanned, _) = buildLongMarkdownSpannable(paragraphCount = 60)
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    val (scrollView, column) = mountInScrollView(view, viewportWidth = 360, viewportHeight = 400, topSpacerHeight = 100)
    val bottomScrollY = (column.height - scrollView.height).coerceAtLeast(0)
    scrollView.scrollTo(0, bottomScrollY)

    drawHardware(view).recycle()
    assertTrue(view.viewportDrawClipper.isClipped)

    // Simulate LegendList inserting a 2000px scroll-reserve row above and shifting scrollY by +2000px simultaneously
    val spacer = column.getChildAt(0)
    spacer.layoutParams = LinearLayout.LayoutParams(360, 2100)
    scrollView.measure(
      MeasureSpec.makeMeasureSpec(360, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(400, MeasureSpec.EXACTLY),
    )
    scrollView.layout(0, 0, 360, 400)
    scrollView.scrollTo(0, bottomScrollY + 2000)

    clearInvalidated(view)
    dispatchScrollChanged(view.viewTreeObserver)
    view.viewTreeObserver.dispatchOnGlobalLayout()

    assertFalse(
      "Preserving local visible coordinates after scroll-reserve insert must not trigger spurious invalidation",
      wasInvalidated(view),
    )
  }

  @Test
  fun scrollingUpViaViewTreeObserverExpandsWindowAndRemovesListenersOnceFullyDrawn() {
    val (spanned, tracker) = buildLongMarkdownSpannable(paragraphCount = 50)
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    val (scrollView, _) = mountInScrollView(view, viewportWidth = 360, viewportHeight = 400)
    val observer = view.viewTreeObserver
    val scrollListenersBefore = observerListenerCount(observer, "mOnScrollChangedListeners")
    val layoutListenersBefore = observerListenerCount(observer, "mOnGlobalLayoutListeners")

    val bottomScrollY = (view.height - scrollView.height).coerceAtLeast(0)
    scrollView.scrollTo(0, bottomScrollY)

    drawHardware(view).recycle()
    assertTrue(view.viewportDrawClipper.isClipped)
    assertEquals(
      "Clipped state must register an OnScrollChangedListener",
      scrollListenersBefore + 1,
      observerListenerCount(observer, "mOnScrollChangedListeners"),
    )
    assertEquals(
      "Clipped state must register an OnGlobalLayoutListener",
      layoutListenersBefore + 1,
      observerListenerCount(observer, "mOnGlobalLayoutListeners"),
    )

    // Scroll all the way to the top and dispatch through the real ViewTreeObserver
    clearInvalidated(view)
    scrollView.scrollTo(0, 0)
    dispatchScrollChanged(observer)
    assertTrue("Scrolling up past clipped edge must invalidate via OnScrollChangedListener", wasInvalidated(view))

    tracker.drawnLines.clear()
    val afterScroll = drawHardware(view)
    assertTrue("Line 0 must be drawn after scrolling to top", 0 in tracker.drawnLines)
    assertFalse("Clipper must become unclipped once full height is covered", view.viewportDrawClipper.isClipped)
    assertEquals(
      "Unclipping must remove the OnScrollChangedListener from ViewTreeObserver",
      scrollListenersBefore,
      observerListenerCount(observer, "mOnScrollChangedListeners"),
    )
    assertEquals(
      "Unclipping must remove the OnGlobalLayoutListener from ViewTreeObserver",
      layoutListenersBefore,
      observerListenerCount(observer, "mOnGlobalLayoutListeners"),
    )

    val unclipped = drawSoftware(view)
    assertRegionPixelsEqual(unclipped, afterScroll, 0, scrollView.height)

    unclipped.recycle()
    afterScroll.recycle()
  }

  @Test
  fun completelyOffscreenScrollReserveViewSkipsDrawUntilApproachingViewport() {
    val (spanned, tracker) = buildLongMarkdownSpannable(paragraphCount = 25)
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    // Place 3000px of newer messages below so `view` sits completely above the viewport
    val (scrollView, column) =
      mountInScrollView(view, viewportWidth = 360, viewportHeight = 400, bottomSpacerHeight = 3000)

    scrollView.scrollTo(0, column.height - scrollView.height)
    tracker.drawnLines.clear()
    drawHardware(view).recycle()

    assertEquals("Completely off-screen scroll-reserve view must draw 0 lines", 0, tracker.drawnLines.size)
    assertTrue(view.viewportDrawClipper.isClipped)

    // Scroll up into view and dispatch through the real ViewTreeObserver
    clearInvalidated(view)
    scrollView.scrollTo(0, (view.height - 200).coerceAtLeast(0))
    dispatchScrollChanged(view.viewTreeObserver)
    assertTrue("Approaching viewport must invalidate off-screen view via OnScrollChangedListener", wasInvalidated(view))

    tracker.drawnLines.clear()
    val revealed = drawHardware(view)
    assertTrue("Revealed view must draw lines once scrolled near viewport", tracker.drawnLines.isNotEmpty())

    val unclipped = drawSoftware(view)
    assertRegionPixelsEqual(unclipped, revealed, (view.height - 200).coerceAtLeast(0), view.height)

    unclipped.recycle()
    revealed.recycle()
  }

  @Test
  fun siblingCollapseRevealsOffscreenViewViaGlobalLayoutListenerWithoutScroll() {
    val (spanned, tracker) = buildLongMarkdownSpannable(paragraphCount = 20)
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    val (scrollView, column) = mountInScrollView(view, viewportWidth = 360, viewportHeight = 400, topSpacerHeight = 2000)
    scrollView.scrollTo(0, 0)

    tracker.drawnLines.clear()
    drawHardware(view).recycle()
    assertEquals("View 2000px below viewport must skip initial draw", 0, tracker.drawnLines.size)

    // Collapse the 2000px sibling above `view` to 0px WITHOUT changing scrollView.scrollY
    column.getChildAt(0).layoutParams = LinearLayout.LayoutParams(360, 0)
    scrollView.measure(
      MeasureSpec.makeMeasureSpec(360, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(400, MeasureSpec.EXACTLY),
    )
    scrollView.layout(0, 0, 360, 400)
    clearInvalidated(view)
    view.viewTreeObserver.dispatchOnGlobalLayout()

    assertTrue("Collapsing sibling above must invalidate newly visible view via OnGlobalLayoutListener", wasInvalidated(view))
    tracker.drawnLines.clear()
    val revealed = drawHardware(view)
    assertTrue("Line 0 must draw immediately after sibling collapses", 0 in tracker.drawnLines)

    val unclipped = drawSoftware(view)
    assertRegionPixelsEqual(unclipped, revealed, 0, scrollView.height)
    unclipped.recycle()
    revealed.recycle()
  }

  @Test
  fun selectionAndShortMessagesStayUnclipped() {
    // 1. Short message fits in viewport -> never clips
    val (shortSpanned, shortTracker) = buildLongMarkdownSpannable(paragraphCount = 2)
    val shortView =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(shortSpanned)
      }
    mountInScrollView(shortView, viewportWidth = 360, viewportHeight = 400)
    drawHardware(shortView).recycle()
    assertFalse("Short message must stay unclipped", shortView.viewportDrawClipper.isClipped)
    assertEquals(shortView.layout.lineCount, shortTracker.drawnLines.size)

    // 2. Active text selection unclips a tall view
    val (longSpanned, longTracker) = buildLongMarkdownSpannable(paragraphCount = 60)
    val longView =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(longSpanned)
      }
    val (scrollView, _) = mountInScrollView(longView, viewportWidth = 360, viewportHeight = 400)
    scrollView.scrollTo(0, (longView.height - scrollView.height).coerceAtLeast(0))
    drawHardware(longView).recycle()
    assertTrue(longView.viewportDrawClipper.isClipped)

    Selection.setSelection(longView.text as Spannable, 0, 10)
    longTracker.drawnLines.clear()
    drawHardware(longView).recycle()
    assertFalse("Active text selection must unclip the view", longView.viewportDrawClipper.isClipped)
    assertTrue("Line 0 must draw when selection is active", 0 in longTracker.drawnLines)
  }

  @Test
  fun warmImageSpanAtBottomOfTallMessagePrimesSynchronouslyAndPaintsOnFirstClippedFrame() {
    val uri = "file:///synthetic/viewport-clip-warm-image.png"
    val seededBitmap = Bitmap.createBitmap(360, 120, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.MAGENTA) }
    ImageCache.putOriginal(uri, seededBitmap)

    val blocks =
      (1..45).map { i ->
        TestAstFactory.paragraph(TestAstFactory.text("Paragraph $i filler text above the image."))
      } +
        TestAstFactory.paragraph(
          MarkdownASTNode(
            type = NodeType.Image,
            attributes = mapOf("url" to uri),
            children = listOf(TestAstFactory.text("Bottom image")),
          ),
        )
    val rendered = MarkdownRenderTestSupport.render(style, *blocks.toTypedArray())
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(rendered)
      }
    val (scrollView, _) = mountInScrollView(view, viewportWidth = 360, viewportHeight = 400)
    val bottomScrollY = (view.height - scrollView.height).coerceAtLeast(0)
    scrollView.scrollTo(0, bottomScrollY)

    // Draw the clipped first frame BEFORE any software reference draw
    val clipped = drawHardware(view)
    assertTrue(view.viewportDrawClipper.isClipped)

    val imageSpan = (view.text as Spanned).getSpans(0, view.text.length, ImageSpan::class.java).single()
    assertEquals("Block ImageSpan must be primed to full content width on first frame", 360, imageSpan.drawable.bounds.width())
    val magentaPixels = countColorPixels(clipped, Color.MAGENTA, bottomScrollY, view.height)
    assertTrue("First clipped frame must paint the warm block image pixels (got $magentaPixels)", magentaPixels > 1000)

    val unclipped = drawSoftware(view)
    assertRegionPixelsEqual(unclipped, clipped, bottomScrollY, view.height)

    unclipped.recycle()
    clipped.recycle()
  }

  @Test
  fun singleLineCodeChipUsesDrawRoundRectFastPathMatchingPathRenderingPixels() {
    val spanned =
      MarkdownRenderTestSupport.render(
        style,
        TestAstFactory.paragraph(
          TestAstFactory.text("Single "),
          MarkdownASTNode(NodeType.Code, children = listOf(TestAstFactory.text("fast_chip"))),
          TestAstFactory.text(" and wrapped "),
          MarkdownASTNode(NodeType.Code, children = listOf(TestAstFactory.text("very_long_inline_code_token_that_wraps_across_two_lines"))),
        ),
      )

    var roundRectFills = 0
    var roundRectStrokes = 0
    var pathFills = 0
    val singleLineDraws = mutableListOf<Triple<RectF, Float, Paint>>()

    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    view.measure(
      MeasureSpec.makeMeasureSpec(220, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    view.layout(0, 0, 220, view.measuredHeight)

    val width = 220
    val height = view.measuredHeight.coerceAtLeast(1)
    val actualBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
    val recordingCanvas =
      object : Canvas(actualBitmap) {
        override fun drawRoundRect(
          rect: RectF,
          rx: Float,
          ry: Float,
          paint: Paint,
        ) {
          if (paint.style == Paint.Style.FILL) roundRectFills++
          if (paint.style == Paint.Style.STROKE) roundRectStrokes++
          singleLineDraws.add(Triple(RectF(rect), rx, Paint(paint)))
          super.drawRoundRect(rect, rx, ry, paint)
        }

        override fun drawPath(
          path: Path,
          paint: Paint,
        ) {
          if (paint.style == Paint.Style.FILL) pathFills++
          super.drawPath(path, paint)
        }
      }

    view.draw(recordingCanvas)
    assertTrue("Single-line inline code chip must use canvas.drawRoundRect fill", roundRectFills >= 1)
    assertTrue("Single-line inline code chip must use canvas.drawRoundRect stroke", roundRectStrokes >= 1)
    assertTrue("Multi-line wrapped inline code chip must still use drawPath fill", pathFills >= 2)

    // Compare isolated drawRoundRect output directly against Path.addRoundRect + drawPath reference
    val rrBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
    val pathBitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.WHITE) }
    val rrCanvas = Canvas(rrBitmap)
    val pathCanvas = Canvas(pathBitmap)
    val refPath = Path()
    for ((r, radius, paint) in singleLineDraws) {
      rrCanvas.drawRoundRect(r, radius, radius, paint)
      refPath.reset()
      refPath.addRoundRect(r, floatArrayOf(radius, radius, radius, radius, radius, radius, radius, radius), Path.Direction.CW)
      pathCanvas.drawPath(refPath, paint)
    }
    assertRegionPixelsEqual(pathBitmap, rrBitmap, 0, height)

    actualBitmap.recycle()
    rrBitmap.recycle()
    pathBitmap.recycle()
  }

  @Test
  fun touchExplorationAndNonScrollContainerBypassClippingAndDetachRemovesListeners() {
    val (spanned, tracker) = buildLongMarkdownSpannable(paragraphCount = 50)
    val view =
      EnrichedMarkdownInternalText(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_PX, style.paragraphStyle.fontSize)
        applyStyledText(spanned)
      }
    val (scrollView, column) = mountInScrollView(view, viewportWidth = 360, viewportHeight = 400)
    val windowObserver = scrollView.viewTreeObserver
    val scrollListenersBefore = observerListenerCount(windowObserver, "mOnScrollChangedListeners")
    val layoutListenersBefore = observerListenerCount(windowObserver, "mOnGlobalLayoutListeners")
    val bottomScrollY = (view.height - scrollView.height).coerceAtLeast(0)
    scrollView.scrollTo(0, bottomScrollY)

    // 1. Touch exploration bypasses clipping so TalkBack sees full document
    view.viewportDrawClipper.isTouchExplorationEnabledProvider = { true }
    tracker.drawnLines.clear()
    drawHardware(view).recycle()
    assertFalse("Touch exploration must keep view unclipped", view.viewportDrawClipper.isClipped)
    assertTrue("Line 0 must draw under touch exploration", 0 in tracker.drawnLines)

    // 2. Re-enable normal clipping, then detach from window: listeners must be removed from window observer
    view.viewportDrawClipper.isTouchExplorationEnabledProvider = { false }
    view.viewportDrawClipper.reset()
    drawHardware(view).recycle()
    assertTrue(view.viewportDrawClipper.isClipped)
    assertEquals(scrollListenersBefore + 1, observerListenerCount(windowObserver, "mOnScrollChangedListeners"))
    assertEquals(layoutListenersBefore + 1, observerListenerCount(windowObserver, "mOnGlobalLayoutListeners"))

    column.removeView(view)
    assertFalse("Detaching from window must clear clip state", view.viewportDrawClipper.isClipped)
    assertEquals(
      "Detaching from window must remove OnScrollChangedListener from the window ViewTreeObserver",
      scrollListenersBefore,
      observerListenerCount(windowObserver, "mOnScrollChangedListeners"),
    )
    assertEquals(
      "Detaching from window must remove OnGlobalLayoutListener from the window ViewTreeObserver",
      layoutListenersBefore,
      observerListenerCount(windowObserver, "mOnGlobalLayoutListeners"),
    )

    // 3. Plain FrameLayout (no vertical ScrollView ancestor) stays unclipped
    val plainHost = FrameLayout(context)
    plainHost.addView(view, FrameLayout.LayoutParams(360, FrameLayout.LayoutParams.WRAP_CONTENT))
    val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
    activity.setContentView(plainHost, FrameLayout.LayoutParams(360, FrameLayout.LayoutParams.WRAP_CONTENT))
    shadowOf(Looper.getMainLooper()).idle()
    plainHost.measure(
      MeasureSpec.makeMeasureSpec(360, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED),
    )
    plainHost.layout(0, 0, plainHost.measuredWidth, plainHost.measuredHeight)

    tracker.drawnLines.clear()
    drawHardware(view).recycle()
    assertFalse("View without vertical scroll ancestor must stay unclipped", view.viewportDrawClipper.isClipped)
    assertEquals(view.layout.lineCount, tracker.drawnLines.size)
  }
}
