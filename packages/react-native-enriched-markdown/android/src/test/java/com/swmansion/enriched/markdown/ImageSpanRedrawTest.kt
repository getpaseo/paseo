package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.ColorDrawable
import android.os.Looper
import android.text.SpanWatcher
import android.text.Spannable
import android.text.Spanned
import android.view.View.MeasureSpec
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.parser.Md4cFlags
import com.swmansion.enriched.markdown.parser.Parser
import com.swmansion.enriched.markdown.spans.ImageSpan
import com.swmansion.enriched.markdown.test.TestAstFactory
import com.swmansion.enriched.markdown.utils.common.LinkRegexConfig
import com.swmansion.enriched.markdown.utils.text.ImageCache
import com.swmansion.enriched.markdown.utils.text.LocalImageAsyncLoader
import com.swmansion.enriched.markdown.utils.text.LocalImageLoader
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ImageSpanRedrawTest {
  private val trackedViewIds = mutableListOf<Int>()

  private class StubParser(
    private val buildAst: (String) -> MarkdownASTNode,
  ) : Parser() {
    override fun parseMarkdown(
      markdown: String,
      flags: Md4cFlags,
      isGFM: Boolean,
      linkRegex: LinkRegexConfig?,
      inlineCodeLinkRegex: LinkRegexConfig?,
    ): MarkdownASTNode? = if (markdown.isBlank()) null else buildAst(markdown)
  }

  private class ImageSpanChangeCounter : SpanWatcher {
    val changes = AtomicInteger(0)

    override fun onSpanAdded(
      text: Spannable?,
      what: Any?,
      start: Int,
      end: Int,
    ) {}

    override fun onSpanRemoved(
      text: Spannable?,
      what: Any?,
      start: Int,
      end: Int,
    ) {}

    override fun onSpanChanged(
      text: Spannable?,
      what: Any?,
      ostart: Int,
      oend: Int,
      nstart: Int,
      nend: Int,
    ) {
      if (what is ImageSpan) {
        changes.incrementAndGet()
      }
    }
  }

  @Before
  fun setUp() {
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(RuntimeEnvironment.getApplication())
  }

  @After
  fun tearDown() {
    trackedViewIds.forEach { id ->
      MeasurementStore.release(id)
      MeasurementStore.invalidate(id)
    }
    trackedViewIds.clear()
  }

  private fun writeTempPng(
    name: String,
    width: Int,
    height: Int,
    color: Int = Color.BLUE,
  ): File {
    val file = File(RuntimeEnvironment.getApplication().cacheDir, name)
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(color)
    FileOutputStream(file).use { out ->
      bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
    }
    bitmap.recycle()
    return file
  }

  private fun buildStyle(
    heightDp: Double = 120.0,
    maxHeightDp: Double = 0.0,
    aspectRatio: Double = 0.0,
    resizeMode: String = "contain",
    borderRadiusDp: Double = 8.0,
    inlineSizeDp: Double = 20.0,
  ): JavaOnlyMap =
    EnrichedMarkdownPreparedRenderTest.buildFullStyleMap().apply {
      putMap(
        "image",
        JavaOnlyMap.of(
          "height",
          heightDp,
          "maxHeight",
          maxHeightDp,
          "aspectRatio",
          aspectRatio,
          "borderRadius",
          borderRadiusDp,
          "marginTop",
          0.0,
          "marginBottom",
          0.0,
          "resizeMode",
          resizeMode,
        ),
      )
      putMap("inlineImage", JavaOnlyMap.of("size", inlineSizeDp))
    }

  private fun blockImageAst(uri: String): MarkdownASTNode =
    MarkdownASTNode(
      NodeType.Document,
      children =
        listOf(
          TestAstFactory.paragraph(
            MarkdownASTNode(NodeType.Image, attributes = mapOf("url" to uri, "alt" to "Shot")),
          ),
        ),
    )

  private fun inlineImageAst(uri: String): MarkdownASTNode =
    MarkdownASTNode(
      NodeType.Document,
      children =
        listOf(
          TestAstFactory.paragraph(
            TestAstFactory.text("Before "),
            MarkdownASTNode(NodeType.Image, attributes = mapOf("url" to uri, "alt" to "Icon")),
            TestAstFactory.text(" after"),
          ),
        ),
    )

  private fun createEnrichedMarkdown(
    viewTag: Int,
    markdown: String,
    ast: MarkdownASTNode,
    style: JavaOnlyMap = buildStyle(),
    localImageLoader: LocalImageAsyncLoader = LocalImageLoader.defaultAsyncLoader,
  ): EnrichedMarkdown {
    trackedViewIds.add(viewTag)
    val manager = EnrichedMarkdownManager(StubParser { ast }, PreparedSegmentStore(), localImageLoader)
    return manager.createViewForTest(RuntimeEnvironment.getApplication()).apply {
      id = viewTag
      setMarkdownContent(markdown)
      setMarkdownStyle(style)
      commitProps()
    }
  }

  private fun layoutAndDraw(
    view: EnrichedMarkdown,
    widthPx: Int,
    heightPx: Int = 600,
  ) {
    view.measure(
      MeasureSpec.makeMeasureSpec(widthPx, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(heightPx, MeasureSpec.EXACTLY),
    )
    view.layout(0, 0, widthPx, heightPx)
    val bitmap = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888)
    view.draw(Canvas(bitmap))
    bitmap.recycle()
  }

  @Test
  fun warmBlockImageRevisitDrawsFullWidthOnFirstFrameWithZeroPostMountReflows() {
    val uri = "file:///synthetic/warm-block-revisit.png"
    val bitmap = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }
    ImageCache.putOriginal(uri, bitmap)

    val view = createEnrichedMarkdown(901, "![Shot]($uri)", blockImageAst(uri))
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spannable = textView.text as Spannable
    val counter = ImageSpanChangeCounter()
    spannable.setSpan(counter, 0, spannable.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)

    layoutAndDraw(view, widthPx = 360)

    val span = spannable.getSpans(0, spannable.length, ImageSpan::class.java).single()
    assertFalse("Frame 1 must draw loaded image, not transparent placeholder", span.drawable is ColorDrawable)
    assertEquals("Frame 1 image must already be sized to container width", 360, span.drawable.bounds.width())
    assertEquals(0, counter.changes.get())

    // Drain any posted runnables (e.g. legacy view.post reflows) — must trigger zero redraws.
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals("Warm block image revisit must trigger zero post-mount reflows", 0, counter.changes.get())
    view.cleanup()
  }

  @Test
  fun warmBlockImageWithProcessedCacheOnlyDrawsOnFirstFrameWithoutRedrawWhenOriginalReloads() {
    val file = writeTempPng("processed-cache-only.png", 120, 80, Color.GREEN)
    val uri = "file://${file.absolutePath}"
    val density = RuntimeEnvironment.getApplication().resources.displayMetrics.density
    val boxHeightPx = (120f * density).toInt()
    val borderRadiusPx = (8f * density).toInt()
    val processed = Bitmap.createBitmap(360, boxHeightPx, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.GREEN) }
    ImageCache.putProcessed(uri, 360, boxHeightPx, borderRadiusPx, "contain", processed)

    val queuedDecodes = ArrayDeque<Runnable>()
    val controlledLoader = LocalImageAsyncLoader(Executor { task -> queuedDecodes.addLast(task) })
    val view = createEnrichedMarkdown(902, "![Shot]($uri)", blockImageAst(uri), localImageLoader = controlledLoader)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spannable = textView.text as Spannable
    val counter = ImageSpanChangeCounter()
    spannable.setSpan(counter, 0, spannable.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)

    layoutAndDraw(view, widthPx = 360)

    val span = spannable.getSpans(0, spannable.length, ImageSpan::class.java).single()
    val frame1Drawable = span.drawable as? BitmapDrawable
    assertNotNull("Frame 1 must reuse processed bitmap cache", frame1Drawable)
    assertSame(processed, frame1Drawable!!.bitmap)
    assertEquals(360, frame1Drawable.bounds.width())
    assertEquals(0, counter.changes.get())

    // Verify background original decode was queued, actually runs, populates originalCache,
    // and still triggers zero span reflows because the exact same processed bitmap is painted.
    assertEquals("Expected one queued original decode on originalCache miss", 1, queuedDecodes.size)
    queuedDecodes.removeFirst().run()
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertNotNull("Late original decode must populate ImageCache.getOriginal", ImageCache.getOriginal(uri))
    assertEquals("Processed-cache hit must not trigger a duplicate reflow after original reloads", 0, counter.changes.get())
    view.cleanup()
  }

  @Test
  fun warmInlineImageUsesProcessedCacheSynchronouslyWithZeroPostMountReflows() {
    val file = writeTempPng("warm-inline-image.png", 64, 64, Color.CYAN)
    val uri = "file://${file.absolutePath}"
    val density = RuntimeEnvironment.getApplication().resources.displayMetrics.density
    val inlineSizePx = (20f * density).toInt()
    val borderRadiusPx = (8f * density).toInt()
    val processed = Bitmap.createBitmap(inlineSizePx, inlineSizePx, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.CYAN) }
    ImageCache.putProcessed(uri, inlineSizePx, inlineSizePx, borderRadiusPx, "", processed)

    val queuedDecodes = ArrayDeque<Runnable>()
    val controlledLoader = LocalImageAsyncLoader(Executor { task -> queuedDecodes.addLast(task) })
    val view = createEnrichedMarkdown(903, "Before ![Icon]($uri) after", inlineImageAst(uri), localImageLoader = controlledLoader)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spannable = textView.text as Spannable
    val counter = ImageSpanChangeCounter()
    spannable.setSpan(counter, 0, spannable.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)

    assertTrue("Warm inline image must not queue a redundant background decode", queuedDecodes.isEmpty())
    layoutAndDraw(view, widthPx = 360)

    val span = spannable.getSpans(0, spannable.length, ImageSpan::class.java).single()
    val drawable = span.drawable as? BitmapDrawable
    assertNotNull("Warm inline image must paint cached bitmap on frame 1", drawable)
    assertSame(processed, drawable!!.bitmap)

    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals(0, counter.changes.get())
    view.cleanup()
  }

  @Test
  fun coldBlockImageSkipsPreDecodeReflowAndReflowsOnceWhenDecodeCompletes() {
    val file = writeTempPng("cold-block-image.png", 120, 80, Color.MAGENTA)
    val uri = "file://${file.absolutePath}"
    val queuedDecodes = ArrayDeque<Runnable>()
    val controlledLoader = LocalImageAsyncLoader(Executor { task -> queuedDecodes.addLast(task) })

    val view = createEnrichedMarkdown(904, "![Shot]($uri)", blockImageAst(uri), localImageLoader = controlledLoader)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spannable = textView.text as Spannable
    val counter = ImageSpanChangeCounter()
    spannable.setSpan(counter, 0, spannable.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)

    layoutAndDraw(view, widthPx = 360)
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    val span = spannable.getSpans(0, spannable.length, ImageSpan::class.java).single()
    assertEquals("Before decode completes, view must not trigger a spurious view.post reflow", 0, counter.changes.get())
    assertEquals("Placeholder box must already be sized to container width on frame 1", 360, span.drawable.bounds.width())
    assertEquals(1, queuedDecodes.size)

    queuedDecodes.removeFirst().run()
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    assertFalse("Decoded image must replace transparent placeholder", span.drawable is ColorDrawable)
    assertEquals(360, span.drawable.bounds.width())
    assertEquals("Cold image decode completion must trigger exactly one reflow", 1, counter.changes.get())
    view.cleanup()
  }

  @Test
  fun widthResizeUpdatesBlockImageSynchronouslyDuringMeasureWithoutPostReflow() {
    val uri = "file:///synthetic/resize-block.png"
    val bitmap = Bitmap.createBitmap(800, 400, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.YELLOW) }
    ImageCache.putOriginal(uri, bitmap)

    val view = createEnrichedMarkdown(905, "![Shot]($uri)", blockImageAst(uri))
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spannable = textView.text as Spannable
    val counter = ImageSpanChangeCounter()
    spannable.setSpan(counter, 0, spannable.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)

    layoutAndDraw(view, widthPx = 360)
    val span = spannable.getSpans(0, spannable.length, ImageSpan::class.java).single()
    assertEquals(360, span.drawable.bounds.width())

    layoutAndDraw(view, widthPx = 500)
    assertEquals("Width change must update image drawable synchronously during onMeasure", 500, span.drawable.bounds.width())

    Shadows.shadowOf(Looper.getMainLooper()).idle()
    assertEquals("Width resize must not queue a redundant post-measure reflow", 0, counter.changes.get())
    view.cleanup()
  }

  @Test
  fun dynamicBoxHeightReflowsAndUpdatesHeightWhenColdImageDecodes() {
    val file = writeTempPng("dynamic-height-cold.png", 360, 90, Color.DKGRAY)
    val uri = "file://${file.absolutePath}"
    val queuedDecodes = ArrayDeque<Runnable>()
    val controlledLoader = LocalImageAsyncLoader(Executor { task -> queuedDecodes.addLast(task) })
    val style = buildStyle(heightDp = 120.0, maxHeightDp = 240.0, resizeMode = "contain")

    val view = createEnrichedMarkdown(906, "![Shot]($uri)", blockImageAst(uri), style = style, localImageLoader = controlledLoader)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spannable = textView.text as Spannable
    val counter = ImageSpanChangeCounter()
    spannable.setSpan(counter, 0, spannable.length, Spanned.SPAN_INCLUSIVE_INCLUSIVE)

    layoutAndDraw(view, widthPx = 360)
    val span = spannable.getSpans(0, spannable.length, ImageSpan::class.java).single()
    val preDecodeHeight = span.drawable.bounds.height()
    assertTrue("Before decode, dynamic box height starts at maxHeight", preDecodeHeight > 90)

    queuedDecodes.removeFirst().run()
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    assertEquals("Decoded 360x90 image at width 360 must fit to 90px height", 90, span.drawable.bounds.height())
    assertEquals(1, counter.changes.get())
    view.cleanup()
  }
}
