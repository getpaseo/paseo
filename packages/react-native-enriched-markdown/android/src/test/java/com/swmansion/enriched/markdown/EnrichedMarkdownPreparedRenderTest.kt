package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Paint
import android.os.Looper
import android.text.Spanned
import com.facebook.react.bridge.JavaOnlyArray
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.facebook.yoga.YogaMeasureMode
import com.swmansion.enriched.markdown.math.LatexErrorReporter
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.parser.MarkdownASTNode.NodeType
import com.swmansion.enriched.markdown.parser.Md4cFlags
import com.swmansion.enriched.markdown.parser.Parser
import com.swmansion.enriched.markdown.spans.LinkSpan
import com.swmansion.enriched.markdown.spans.MathInlinePlaceholderSpan
import com.swmansion.enriched.markdown.spans.MathInlineSpan
import com.swmansion.enriched.markdown.test.TestAstFactory
import com.swmansion.enriched.markdown.utils.common.LinkRegexConfig
import com.swmansion.enriched.markdown.utils.text.ImageCache
import org.junit.After
import org.junit.Assert.assertEquals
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
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class EnrichedMarkdownPreparedRenderTest {
  private val manager = EnrichedMarkdownManager()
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

  @Before
  fun setUp() {
    val context = RuntimeEnvironment.getApplication()
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(context)
    context.resources.configuration.fontScale = 1.0f
  }

  @After
  fun tearDown() {
    MeasurementStore.parser = Parser.shared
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

  private fun styleMap(): JavaOnlyMap {
    val style = JavaOnlyMap()
    val textElement = {
      JavaOnlyMap.of(
        "fontFamily",
        "",
        "fontWeight",
        "normal",
        "fontSize",
        16.0,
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
        "fontScale",
        0.8,
        "baselineOffsetScale",
        0.5,
      )
    }
    listOf("paragraph", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "strikethrough", "underline", "code", "superscript", "subscript", "highlight")
      .forEach { style.putMap(it, textElement()) }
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
    style.putMap("inlineImage", JavaOnlyMap.of("size", 20.0))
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

  private fun measureProps(
    markdown: String,
    style: JavaOnlyMap = styleMap(),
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
    viewTag: Int,
    props: JavaOnlyMap,
    widthPx: Float = 360f,
  ) {
    trackedViewIds.add(viewTag)
    val localData = JavaOnlyMap.of("viewTag", viewTag)
    manager.measure(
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
    viewTag: Int,
    parser: Parser,
    markdown: String,
    style: JavaOnlyMap = styleMap(),
    allowFontScaling: Boolean = true,
    maxFontSizeMultiplier: Float = 0f,
  ): EnrichedMarkdown {
    trackedViewIds.add(viewTag)
    return EnrichedMarkdown(RuntimeEnvironment.getApplication()).apply {
      id = viewTag
      this.parser = parser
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
    val parser = CountingParser { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    MeasurementStore.parser = parser
    val style = styleMap()
    val markdown = "Hello prepared handoff"

    measureView(101, measureProps(markdown, style), widthPx = 360f)
    assertEquals("Measure should parse markdown once", 1, parser.parseCount.get())

    val view = createView(101, parser, markdown, style)
    view.commitProps()

    // Must be populated synchronously inside commitProps() — zero async blank frame.
    assertEquals(1, view.childCount)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    assertEquals(markdown, textView.text.toString())
    assertEquals("First mount should reuse layout-thread parse without re-parsing", 1, parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun firstMountOnMeasurementSizeCacheHitPopulatesSynchronously() {
    val parser = CountingParser { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    MeasurementStore.parser = parser
    val style = styleMap()
    val markdown = "Cached size scroll-back row"

    // First tag populates MeasurementSizeCache.
    measureView(201, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, parser.parseCount.get())

    // Second tag with identical content/style/width hits MeasurementSizeCache and skips measureAndCacheSplit.
    measureView(202, measureProps(markdown, style), widthPx = 360f)
    assertEquals("Size cache hit should skip measure-time parse", 1, parser.parseCount.get())

    val view = createView(202, parser, markdown, style)
    view.commitProps()

    // Even with no prepared entry, first mount must populate synchronously (0 blank frame).
    assertEquals(1, view.childCount)
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    assertEquals(markdown, textView.text.toString())
    assertEquals("Inline fallback parses once for the cache-hit view", 2, parser.parseCount.get())
    view.cleanup()
  }

  @Test
  fun mismatchedPropsWidthOrFontScaleDoesNotReuseStalePreparedSegments() {
    val parser = CountingParser { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    MeasurementStore.parser = parser
    val style = styleMap()

    // 1. Mismatched markdown prop
    measureView(301, measureProps("Old markdown", style), widthPx = 360f)
    val viewMismatchMarkdown = createView(301, parser, "New markdown", style)
    viewMismatchMarkdown.commitProps()
    assertEquals(1, viewMismatchMarkdown.childCount)
    assertEquals("New markdown", (viewMismatchMarkdown.getChildAt(0) as EnrichedMarkdownInternalText).text.toString())
    assertEquals(2, parser.parseCount.get())
    viewMismatchMarkdown.cleanup()

    // 2. Mismatched layout width (view laid out at a different width before commitProps)
    measureView(302, measureProps("Width check", style), widthPx = 360f)
    val viewMismatchWidth = createView(302, parser, "Width check", style)
    viewMismatchWidth.layout(0, 0, 500, 100)
    viewMismatchWidth.commitProps()
    assertEquals(1, viewMismatchWidth.childCount)
    assertEquals("Width check", (viewMismatchWidth.getChildAt(0) as EnrichedMarkdownInternalText).text.toString())
    assertEquals(4, parser.parseCount.get())
    viewMismatchWidth.cleanup()

    // 3. Mismatched font scale
    measureView(303, measureProps("Font scale check", style, allowFontScaling = true), widthPx = 360f)
    RuntimeEnvironment.getApplication().resources.configuration.fontScale = 1.5f
    val viewMismatchFontScale = createView(303, parser, "Font scale check", style, allowFontScaling = true)
    viewMismatchFontScale.commitProps()
    assertEquals(1, viewMismatchFontScale.childCount)
    assertEquals("Font scale check", (viewMismatchFontScale.getChildAt(0) as EnrichedMarkdownInternalText).text.toString())
    assertEquals(6, parser.parseCount.get())
    viewMismatchFontScale.cleanup()
  }

  @Test
  fun onDropViewInstanceEvictsPreparedAndMountedState() {
    val parser = CountingParser { md -> document(TestAstFactory.paragraph(TestAstFactory.text(md))) }
    MeasurementStore.parser = parser
    val style = styleMap()
    val markdown = "Evicted before mount"

    measureView(401, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, parser.parseCount.get())

    val droppedView = EnrichedMarkdown(RuntimeEnvironment.getApplication()).apply {
      id = 401
      this.parser = parser
    }
    manager.onDropViewInstance(droppedView)

    // Mounting a fresh view with the same tag after drop must not consume the evicted prepared entry.
    val remounted = createView(401, parser, markdown, style)
    remounted.commitProps()
    assertEquals(1, remounted.childCount)
    assertEquals("Evicted prepared entry should not be reused after drop", 2, parser.parseCount.get())
    remounted.cleanup()
  }

  @Test
  fun handedOffLinksInvokePressAndLongPressCallbacksWithoutDoubleFiring() {
    val parser =
      CountingParser {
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
    MeasurementStore.parser = parser
    val style = styleMap()
    val markdown = "[Paseo](https://paseo.sh)"

    measureView(501, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, parser.parseCount.get())

    val pressed = mutableListOf<Pair<String, String>>()
    val longPressed = mutableListOf<String>()
    val view =
      createView(501, parser, markdown, style).apply {
        setOnLinkPressCallback { url, sourceType -> pressed.add(url to sourceType) }
        setOnLinkLongPressCallback { url -> longPressed.add(url) }
      }
    view.commitProps()

    assertEquals("Should reuse prepared link segment without re-parsing", 1, parser.parseCount.get())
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
    val parser =
      CountingParser {
        document(
          TestAstFactory.paragraph(
            TestAstFactory.text("Value: "),
            TestAstFactory.latexMathInline("\\invalidmacro{1}"),
          ),
        )
      }
    MeasurementStore.parser = parser
    val style = styleMap()
    val markdown = "Value: \$\\invalidmacro{1}\$"

    measureView(601, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, parser.parseCount.get())

    val reportedErrors = mutableListOf<Triple<String, String?, Boolean>>()
    val view =
      createView(601, parser, markdown, style).apply {
        setOnLatexErrorCallback(
          LatexErrorReporter { source, message, displayMode ->
            reportedErrors.add(Triple(source, message, displayMode))
          },
        )
      }
    view.commitProps()

    assertEquals("Should reuse prepared inline math segment without re-parsing", 1, parser.parseCount.get())
    val textView = view.getChildAt(0) as EnrichedMarkdownInternalText
    val spanned = textView.text as Spanned

    // Measurement must not mutate handed-off MathInlineSpan into MathInlinePlaceholderSpan.
    val placeholderSpans = spanned.getSpans(0, spanned.length, MathInlinePlaceholderSpan::class.java)
    assertEquals(0, placeholderSpans.size)
    val mathSpans = spanned.getSpans(0, spanned.length, MathInlineSpan::class.java)
    assertEquals(1, mathSpans.size)

    // Triggering getSize on the attached MathInlineSpan should invoke the bound error reporter when RaTeX fails in JVM/bad LaTeX.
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
    val parser =
      CountingParser {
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
    MeasurementStore.parser = parser
    val style = styleMap()
    val markdown = "![Alt]($uri)"

    measureView(701, measureProps(markdown, style), widthPx = 360f)
    assertEquals(1, parser.parseCount.get())
    assertNull("Measure must not decode image bitmap into ImageCache", ImageCache.getOriginal(uri))

    val view = createView(701, parser, markdown, style)
    view.commitProps()
    assertEquals("Should reuse prepared image segment without re-parsing", 1, parser.parseCount.get())
    assertEquals(1, view.childCount)

    // Wait for async local image decode triggered on attach via registerTextView.
    val deadline = System.currentTimeMillis() + 5_000
    while (ImageCache.getOriginal(uri) == null && System.currentTimeMillis() < deadline) {
      Shadows.shadowOf(Looper.getMainLooper()).idle()
      Thread.sleep(10)
    }
    assertNotNull("Attached handed-off ImageSpan must trigger image loading", ImageCache.getOriginal(uri))
    view.cleanup()
  }
}
