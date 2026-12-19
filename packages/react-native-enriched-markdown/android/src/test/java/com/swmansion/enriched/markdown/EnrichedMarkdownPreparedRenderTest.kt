package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.drawable.ColorDrawable
import android.os.Looper
import android.text.Spanned
import android.text.TextPaint
import android.view.View.MeasureSpec
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.yoga.YogaMeasureMode
import com.facebook.yoga.YogaMeasureOutput
import com.swmansion.enriched.markdown.math.LatexErrorReporter
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.parser.Md4cFlags
import com.swmansion.enriched.markdown.parser.Parser
import com.swmansion.enriched.markdown.spans.EmphasisSpan
import com.swmansion.enriched.markdown.spans.ImageSpan
import com.swmansion.enriched.markdown.spans.LinkSpan
import com.swmansion.enriched.markdown.spans.MathInlinePlaceholderSpan
import com.swmansion.enriched.markdown.spans.MathInlineSpan
import com.swmansion.enriched.markdown.spans.StrongSpan
import com.swmansion.enriched.markdown.test.TestAstFactory
import com.swmansion.enriched.markdown.utils.common.LinkRegexConfig
import com.swmansion.enriched.markdown.utils.text.ImageCache
import com.swmansion.enriched.markdown.utils.text.LocalImageAsyncLoader
import com.swmansion.enriched.markdown.utils.text.LocalImageLoader
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
class EnrichedMarkdownPreparedRenderTest {
  private val trackedViewIds = mutableListOf<Int>()
  private val originalFontScale = RuntimeEnvironment.getApplication().resources.configuration.fontScale

  private class CountingParser(
    private val buildAst: (String) -> MarkdownASTNode,
  ) : Parser() {
    val parseCount = AtomicInteger(0)

    override fun parseMarkdown(
      markdown: String,
      flags: Md4cFlags,
      isGFM: Boolean,
      linkRegex: LinkRegexConfig?,
      inlineCodeLinkRegex: LinkRegexConfig?,
    ): MarkdownASTNode? {
      if (markdown.isBlank()) return null
      parseCount.incrementAndGet()
      return buildAst(markdown)
    }
  }

  private data class Harness(
    val parser: CountingParser,
    val preparedStore: PreparedSegmentStore,
    val manager: EnrichedMarkdownManager,
  )

  private fun harness(
    localImageLoader: LocalImageAsyncLoader = LocalImageLoader.defaultAsyncLoader,
    buildAst: (String) -> MarkdownASTNode,
  ): Harness {
    val parser = CountingParser(buildAst)
    val preparedStore = PreparedSegmentStore()
    return Harness(parser, preparedStore, EnrichedMarkdownManager(parser, preparedStore, localImageLoader))
  }

  @Before
  fun setUp() {
    val context = RuntimeEnvironment.getApplication()
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(context)
    context.resources.configuration.fontScale = 1.0f
  }

  @After
  fun tearDown() {
    trackedViewIds.forEach { id ->
      MeasurementStore.release(id)
      MeasurementStore.invalidate(id)
      MeasurementStore.clearStreamingTableMode(id)
      MeasurementStore.clearStreamingCodeBlockMode(id)
      MeasurementStore.clearBreakStrategy(id)
      MeasurementStore.clearFontScalingSettings(id)
    }
    trackedViewIds.clear()
    RuntimeEnvironment.getApplication().resources.configuration.fontScale = originalFontScale
  }

  private fun measureProps(
    markdown: String,
    style: JavaOnlyMap = buildFullStyleMap(),
    allowFontScaling: Boolean = true,
    maxFontSizeMultiplier: Double = 0.0,
  ): JavaOnlyMap =
    JavaOnlyMap().apply {
      putString("markdown", markdown)
      putMap("markdownStyle", style)
      putBoolean("isGFM", true)
      putBoolean("allowFontScaling", allowFontScaling)
      putDouble("maxFontSizeMultiplier", maxFontSizeMultiplier)
    }

  private fun measureView(
    harness: Harness,
    viewTag: Int,
    props: JavaOnlyMap,
    widthPx: Float = 360f,
  ): Long {
    trackedViewIds.add(viewTag)
    val localData = JavaOnlyMap.of("viewTag", viewTag)
    return harness.manager.measure(
      RuntimeEnvironment.getApplication(),
      localData,
      props,
      null,
      widthPx,
      YogaMeasureMode.EXACTLY,
      0f,
      YogaMeasureMode.UNDEFINED,
      null,
    )
  }

  private fun createView(
    harness: Harness,
    viewTag: Int,
    markdown: String,
    style: JavaOnlyMap = buildFullStyleMap(),
    allowFontScaling: Boolean = true,
    maxFontSizeMultiplier: Float = 0f,
  ): EnrichedMarkdown {
    trackedViewIds.add(viewTag)
    return harness.manager.createViewForTest(RuntimeEnvironment.getApplication()).apply {
      id = viewTag
      setMarkdownContent(markdown)
      setMarkdownStyle(style)
      setAllowFontScaling(allowFontScaling)
      setMaxFontSizeMultiplier(maxFontSizeMultiplier)
    }
  }

  private fun document(vararg blocks: MarkdownASTNode) = MarkdownASTNode(NodeType.Document, children = blocks.toList())

  private fun writeTempPng(
    name: String,
    width: Int,
    height: Int,
  ): File {
    val context = RuntimeEnvironment.getApplication()
    val file = File(context.cacheDir, name)
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(Color.BLUE)
    FileOutputStream(file).use { out -> bitmap.compress(Bitmap.CompressFormat.PNG, 100, out) }
    bitmap.recycle()
    return file
  }

  @Test
  fun firstMountAfterMeasureConsumesPreparedSegmentsSynchronouslyWithoutDoubleParse() {
    val h = harness { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    val style = buildFullStyleMap()
    val markdown = "Hello prepared handoff"

    measureView(h, 101, measureProps(markdown, style), widthPx = 360f)
    assertEquals("Measure should parse markdown once", 1, h.parser.parseCount.get())

    val view = createView(h, 101, markdown, style)
    view.commitProps()

    // Must be populated synchronously inside commitProps() — zero async blank frame.
    assertEquals(1, view.childCount)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    assertEquals(markdown, textView.text.toString())
    assertEquals("First mount should reuse layout-thread parse without re-parsing", 1, h.parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun firstMountMatchesCodegenFloatRoundedStyleAndUndefinedColorsAndPaintsOnFirstFrame() {
    val h =
      harness {
        document(
          TestAstFactory.paragraph(
            TestAstFactory.text("Plain "),
            MarkdownASTNode(NodeType.Strong, children = listOf(TestAstFactory.text("Bold"))),
            TestAstFactory.text(" "),
            MarkdownASTNode(NodeType.Emphasis, children = listOf(TestAstFactory.text("Italic"))),
          ),
        )
      }
    // Simulate Fabric's two serialization paths:
    // - measure() receives C++ Codegen Float widened to Double (0.6499999761581421) + SharedColor{} = 0.
    // - FabricMountingManager delivers raw JS Double (0.65) + omitted optional colors.
    val codegenStyle =
      buildFullStyleMap(
        superscriptFontScale = 0.65f.toDouble(),
        codeFontScale = (13.0 / 15.0).toFloat().toDouble(),
        videoAspectRatio = (16.0 / 9.0).toFloat().toDouble(),
        codegenZeroOptionalColors = true,
      )
    val rawJsStyle =
      buildFullStyleMap(
        superscriptFontScale = 0.65,
        codeFontScale = 13.0 / 15.0,
        videoAspectRatio = 16.0 / 9.0,
        codegenZeroOptionalColors = false,
      )
    val markdown = "Plain **Bold** *Italic*"

    val measuredSize = measureView(h, 151, measureProps(markdown, codegenStyle), widthPx = 360f)
    assertEquals(1, h.parser.parseCount.get())

    val view = createView(h, 151, markdown, rawJsStyle)
    view.commitProps()

    assertEquals("Prepared handoff must match despite Codegen float rounding and UndefinedColor(0)", 1, h.parser.parseCount.get())
    assertEquals(1, view.childCount)

    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spanned = textView.text as Spanned
    val strongSpans = spanned.getSpans(0, spanned.length, StrongSpan::class.java)
    val emphasisSpans = spanned.getSpans(0, spanned.length, EmphasisSpan::class.java)
    assertEquals(1, strongSpans.size)
    assertEquals(1, emphasisSpans.size)

    // Handed-off StrongSpan and EmphasisSpan must inherit paragraph color, never draw transparent (0).
    val strongPaint = TextPaint().apply { color = Color.BLACK }
    strongSpans[0].updateDrawState(strongPaint)
    assertEquals(Color.BLACK, strongPaint.color)

    val emphasisPaint = TextPaint().apply { color = Color.BLACK }
    emphasisSpans[0].updateDrawState(emphasisPaint)
    assertEquals(Color.BLACK, emphasisPaint.color)

    // Lay out at the measured dimensions and render the very first frame into a bitmap: glyphs must paint immediately.
    val measuredHeightPx = YogaMeasureOutput.getHeight(measuredSize).toInt().coerceAtLeast(32)
    view.measure(MeasureSpec.makeMeasureSpec(360, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(measuredHeightPx, MeasureSpec.EXACTLY))
    view.layout(0, 0, 360, measuredHeightPx)

    val frame = Bitmap.createBitmap(360, measuredHeightPx, Bitmap.Config.ARGB_8888)
    frame.eraseColor(Color.WHITE)
    view.draw(Canvas(frame))
    var inkedPixels = 0
    for (y in 0 until frame.height) {
      for (x in 0 until frame.width) {
        if (frame.getPixel(x, y) != Color.WHITE) inkedPixels++
      }
    }
    frame.recycle()
    assertTrue("Expected visible glyphs on the very first frame after commitProps()", inkedPixels > 0)
    view.cleanup()
  }

  @Test
  fun firstMountOnMeasurementSizeCacheHitPopulatesSynchronously() {
    val h = harness { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    val style = buildFullStyleMap()
    val markdown = "Cached size scroll-back row"

    // First tag populates MeasurementSizeCache.
    measureView(h, 201, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, h.parser.parseCount.get())

    // Second tag with identical content/style/width hits MeasurementSizeCache and skips measureAndCacheSplit.
    measureView(h, 202, measureProps(markdown, style), widthPx = 360f)
    assertEquals("Size cache hit should skip measure-time parse", 1, h.parser.parseCount.get())

    val view = createView(h, 202, markdown, style)
    view.commitProps()

    // Even with no prepared entry, first mount must populate synchronously (0 blank frame).
    assertEquals(1, view.childCount)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    assertEquals(markdown, textView.text.toString())
    assertEquals("Inline fallback parses once for the cache-hit view", 2, h.parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun mismatchedMarkdownDoesNotReusePreparedSegments() {
    val h = harness { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    val style = buildFullStyleMap()

    measureView(h, 301, measureProps("Old markdown", style), widthPx = 360f)
    val view = createView(h, 301, "New markdown", style)
    view.commitProps()
    assertEquals(1, view.childCount)
    assertEquals("New markdown", (view.getChildAt(0) as EnrichedMarkdownInternalText).text.toString())
    assertEquals(2, h.parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun mismatchedWidthDoesNotReusePreparedSegments() {
    val h = harness { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    val style = buildFullStyleMap()

    measureView(h, 302, measureProps("Width check", style), widthPx = 360f)
    val view = createView(h, 302, "Width check", style)
    view.layout(0, 0, 500, 100)
    view.commitProps()
    assertEquals(1, view.childCount)
    assertEquals("Width check", (view.getChildAt(0) as EnrichedMarkdownInternalText).text.toString())
    assertEquals(2, h.parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun mismatchedFontScaleDoesNotReusePreparedSegments() {
    val h = harness { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    val style = buildFullStyleMap()

    measureView(h, 303, measureProps("Font scale check", style, allowFontScaling = true), widthPx = 360f)
    RuntimeEnvironment.getApplication().resources.configuration.fontScale = 1.5f
    val view = createView(h, 303, "Font scale check", style, allowFontScaling = true)
    view.commitProps()
    assertEquals(1, view.childCount)
    assertEquals("Font scale check", (view.getChildAt(0) as EnrichedMarkdownInternalText).text.toString())
    assertEquals(2, h.parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun onDropViewInstanceEvictsPreparedAndMountedState() {
    val h = harness { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    val style = buildFullStyleMap()
    val markdown = "Evicted before mount"

    measureView(h, 401, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, h.parser.parseCount.get())

    val droppedView =
      h.manager.createViewForTest(RuntimeEnvironment.getApplication()).apply {
        id = 401
      }
    h.manager.onDropViewInstance(droppedView)

    // Mounting a fresh view with the same tag after drop must not consume the evicted prepared entry.
    val remounted = createView(h, 401, markdown, style)
    remounted.commitProps()
    assertEquals(1, remounted.childCount)
    assertEquals("Evicted prepared entry should not be reused after drop", 2, h.parser.parseCount.get())
    remounted.cleanup()
  }

  @Test
  fun handedOffLinksInvokePressAndLongPressCallbacksWithoutDoubleFiring() {
    val h =
      harness {
        document(
          TestAstFactory.paragraph(
            MarkdownASTNode(
              type = NodeType.Link,
              attributes = mapOf("url" to "https://paseo.sh"),
              children = listOf(TestAstFactory.text("Paseo")),
            ),
          ),
        )
      }
    val style = buildFullStyleMap()
    val markdown = "[Paseo](https://paseo.sh)"

    measureView(h, 501, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, h.parser.parseCount.get())

    val pressed = mutableListOf<Pair<String, String>>()
    val longPressed = mutableListOf<String>()
    val view =
      createView(h, 501, markdown, style).apply {
        setOnLinkPressCallback { url, sourceType -> pressed.add(url to sourceType) }
        setOnLinkLongPressCallback { url -> longPressed.add(url) }
      }
    view.commitProps()

    assertEquals("Should reuse prepared link segment without re-parsing", 1, h.parser.parseCount.get())
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spanned = textView.text as Spanned
    val linkSpans = spanned.getSpans(0, spanned.length, LinkSpan::class.java)
    assertEquals(1, linkSpans.size)

    linkSpans[0].onClick(textView)
    assertEquals(listOf("https://paseo.sh" to "markdown"), pressed)

    assertTrue(linkSpans[0].onLongClick(textView))
    assertEquals(listOf("https://paseo.sh"), longPressed)
    view.cleanup()
  }

  @Test
  fun handedOffInlineMathPreservesMathSpanAndReportsLatexErrors() {
    val h =
      harness {
        document(
          TestAstFactory.paragraph(
            TestAstFactory.text("Value: "),
            TestAstFactory.latexMathInline("\\invalidmacro{1}"),
          ),
        )
      }
    val style = buildFullStyleMap()
    val markdown = "Value: \$\\invalidmacro{1}\$"

    measureView(h, 601, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, h.parser.parseCount.get())

    val reportedErrors = mutableListOf<Triple<String, String?, Boolean>>()
    val view =
      createView(h, 601, markdown, style).apply {
        setOnLatexErrorCallback(
          LatexErrorReporter { source, message, displayMode ->
            reportedErrors.add(Triple(source, message, displayMode))
          },
        )
      }
    view.commitProps()

    assertEquals("Should reuse prepared inline math segment without re-parsing", 1, h.parser.parseCount.get())
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spanned = textView.text as Spanned

    // Measurement must not mutate handed-off MathInlineSpan into MathInlinePlaceholderSpan.
    val placeholderSpans = spanned.getSpans(0, spanned.length, MathInlinePlaceholderSpan::class.java)
    assertEquals(0, placeholderSpans.size)
    val mathSpans = spanned.getSpans(0, spanned.length, MathInlineSpan::class.java)
    assertEquals(1, mathSpans.size)

    // Triggering getSize on the attached MathInlineSpan should invoke the bound error reporter.
    mathSpans[0].getSize(Paint(), spanned, 0, 1, Paint.FontMetricsInt())
    assertEquals(1, reportedErrors.size)
    assertEquals("\\invalidmacro{1}", reportedErrors[0].first)
    assertEquals(false, reportedErrors[0].third)
    view.cleanup()
  }

  @Test
  fun handedOffImageSpanSkipsMeasureDecodeAndLoadsOnAttach() {
    val file = writeTempPng("prepared-handoff-image.png", 64, 48)
    val uri = "file://${file.absolutePath}"
    val queuedDecodes = ArrayDeque<Runnable>()
    val controlledLoader = LocalImageAsyncLoader(Executor { task -> queuedDecodes.addLast(task) })
    val h =
      harness(localImageLoader = controlledLoader) {
        document(
          TestAstFactory.paragraph(
            MarkdownASTNode(
              type = NodeType.Image,
              attributes = mapOf("url" to uri),
              children = listOf(TestAstFactory.text("Alt")),
            ),
          ),
        )
      }
    val style = buildFullStyleMap()
    val markdown = "![Alt]($uri)"

    measureView(h, 701, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, h.parser.parseCount.get())
    assertTrue("Measure must not queue any local image decode", queuedDecodes.isEmpty())
    assertNull("Measure must not decode image bitmap into ImageCache", ImageCache.getOriginal(uri))

    val view = createView(h, 701, markdown, style)
    view.commitProps()
    assertEquals("Should reuse prepared image segment without re-parsing", 1, h.parser.parseCount.get())
    assertEquals(1, view.childCount)
    assertEquals("Attaching handed-off ImageSpan must queue exactly one decode", 1, queuedDecodes.size)

    // Execute the queued decode deterministically on this test thread and deliver its main-handler callback.
    queuedDecodes.removeFirst().run()
    Shadows.shadowOf(Looper.getMainLooper()).idle()

    assertNotNull("Attached handed-off ImageSpan must decode and cache original bitmap", ImageCache.getOriginal(uri))
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spanned = textView.text as Spanned
    val imageSpans = spanned.getSpans(0, spanned.length, ImageSpan::class.java)
    assertEquals(1, imageSpans.size)
    assertFalse(
      "Attached ImageSpan must replace transparent placeholder drawable with loaded image drawable",
      imageSpans[0].drawable is ColorDrawable,
    )
    view.cleanup()
  }

  companion object {
    fun buildFullStyleMap(
      paragraphFontSize: Double = 16.0,
      superscriptFontScale: Double = 0.65,
      codeFontScale: Double = 1.0,
      videoAspectRatio: Double = 16.0 / 9.0,
      codegenZeroOptionalColors: Boolean = false,
    ): JavaOnlyMap {
      val style = JavaOnlyMap()
      fun textElement(fontSize: Double = paragraphFontSize): JavaOnlyMap =
        JavaOnlyMap.of(
          "fontFamily",
          "",
          "fontWeight",
          "normal",
          "fontSize",
          fontSize,
          "lineHeight",
          0.0,
          "marginTop",
          0.0,
          "marginBottom",
          0.0,
          "color",
          Color.BLACK,
          "backgroundColor",
          Color.TRANSPARENT,
          "borderColor",
          Color.TRANSPARENT,
          "underline",
          false,
          "textAlign",
          "left",
        )
      style.putMap("paragraph", textElement())
      listOf("h1", "h2", "h3", "h4", "h5", "h6").forEach { style.putMap(it, textElement()) }

      style.putMap(
        "strong",
        JavaOnlyMap().apply {
          putString("fontFamily", "")
          putString("fontWeight", "bold")
          if (codegenZeroOptionalColors) putInt("color", 0)
        },
      )
      style.putMap(
        "em",
        JavaOnlyMap().apply {
          putString("fontFamily", "")
          putString("fontStyle", "italic")
          if (codegenZeroOptionalColors) putInt("color", 0)
        },
      )
      style.putMap("strikethrough", JavaOnlyMap.of("color", Color.GRAY))
      style.putMap("underline", JavaOnlyMap.of("color", Color.BLACK))
      style.putMap(
        "code",
        JavaOnlyMap.of(
          "fontFamily",
          "",
          "fontSize",
          0.0,
          "fontScale",
          codeFontScale,
          "color",
          Color.RED,
          "backgroundColor",
          Color.LTGRAY,
          "borderColor",
          Color.GRAY,
        ),
      )
      style.putMap(
        "superscript",
        JavaOnlyMap.of("fontScale", superscriptFontScale, "baselineOffsetScale", 0.35),
      )
      style.putMap(
        "subscript",
        JavaOnlyMap.of("fontScale", superscriptFontScale, "baselineOffsetScale", 0.2),
      )
      style.putMap("highlight", JavaOnlyMap.of("color", Color.BLACK, "backgroundColor", Color.YELLOW))
      style.putMap(
        "math",
        JavaOnlyMap.of(
          "fontSize",
          16.0,
          "color",
          Color.BLACK,
          "backgroundColor",
          Color.TRANSPARENT,
          "padding",
          8.0,
          "marginTop",
          0.0,
          "marginBottom",
          0.0,
          "textAlign",
          "center",
        ),
      )
      style.putMap("inlineMath", JavaOnlyMap.of("color", Color.BLACK))
      style.putMap("link", textElement())
      style.putArray("linkVariants", JavaOnlyArray())
      style.putMap(
        "image",
        JavaOnlyMap.of(
          "height",
          120.0,
          "maxHeight",
          0.0,
          "aspectRatio",
          0.0,
          "borderRadius",
          0.0,
          "marginTop",
          0.0,
          "marginBottom",
          0.0,
          "resizeMode",
          "contain",
        ),
      )
      style.putMap(
        "video",
        JavaOnlyMap.of(
          "marginTop",
          0.0,
          "marginBottom",
          16.0,
          "borderRadius",
          8.0,
          "aspectRatio",
          videoAspectRatio,
          "backgroundColor",
          Color.BLACK,
        ),
      )
      style.putMap("inlineImage", JavaOnlyMap.of("size", 20.0))
      style.putMap(
        "blockquote",
        JavaOnlyMap().apply {
          putDouble("fontSize", 16.0)
          putString("fontFamily", "")
          putString("fontWeight", "normal")
          putInt("color", Color.BLACK)
          putDouble("marginTop", 0.0)
          putDouble("marginBottom", 16.0)
          putDouble("lineHeight", 0.0)
          putInt("borderColor", Color.GRAY)
          putDouble("borderWidth", 3.0)
          putDouble("gapWidth", 12.0)
          if (codegenZeroOptionalColors) putInt("backgroundColor", 0)
          putDouble("borderRadius", 0.0)
          putDouble("padding", 8.0)
        },
      )
      style.putMap(
        "codeBlock",
        JavaOnlyMap.of(
          "fontSize",
          14.0,
          "fontFamily",
          "",
          "fontWeight",
          "normal",
          "color",
          Color.WHITE,
          "marginTop",
          0.0,
          "marginBottom",
          16.0,
          "lineHeight",
          22.0,
          "backgroundColor",
          Color.DKGRAY,
          "borderColor",
          Color.GRAY,
          "borderRadius",
          8.0,
          "borderWidth",
          1.0,
          "padding",
          16.0,
        ),
      )
      style.putMap(
        "thematicBreak",
        JavaOnlyMap.of("color", Color.GRAY, "height", 1.0, "marginTop", 24.0, "marginBottom", 24.0),
      )
      style.putMap(
        "table",
        JavaOnlyMap.of(
          "fontSize",
          14.0,
          "fontFamily",
          "",
          "fontWeight",
          "normal",
          "color",
          Color.BLACK,
          "marginTop",
          0.0,
          "marginBottom",
          16.0,
          "lineHeight",
          22.0,
          "headerFontFamily",
          "",
          "headerBackgroundColor",
          Color.LTGRAY,
          "headerTextColor",
          Color.BLACK,
          "rowEvenBackgroundColor",
          Color.WHITE,
          "rowOddBackgroundColor",
          Color.LTGRAY,
          "borderColor",
          Color.GRAY,
          "borderWidth",
          1.0,
          "borderRadius",
          6.0,
          "cellPaddingHorizontal",
          12.0,
          "cellPaddingVertical",
          8.0,
          "horizontalOverflow",
          0.0,
          "align",
          "",
        ),
      )
      style.putMap(
        "spoiler",
        textElement().apply {
          putMap("particles", JavaOnlyMap.of("density", 0.5, "speed", 1.0))
          putMap("solid", JavaOnlyMap.of("borderRadius", 0.0))
        },
      )
      style.putMap(
        "taskList",
        JavaOnlyMap.of(
          "checkedColor",
          Color.BLACK,
          "borderColor",
          Color.BLACK,
          "checkmarkColor",
          Color.BLACK,
          "checkedTextColor",
          Color.BLACK,
          "checkboxSize",
          16.0,
          "checkboxBorderRadius",
          0.0,
          "checkedStrikethrough",
          false,
        ),
      )
      style.putMap(
        "list",
        textElement().apply {
          putInt("bulletColor", Color.BLACK)
          putInt("markerColor", Color.BLACK)
          putDouble("bulletSize", 6.0)
          putDouble("markerMinWidth", 0.0)
          putDouble("gapWidth", 8.0)
          putDouble("marginLeft", 24.0)
          putDouble("itemSpacing", 0.0)
        },
      )
      return style
    }
  }
}
