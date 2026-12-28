package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.text.SpannableStringBuilder
import android.text.TextPaint
import android.view.View
import com.swmansion.enriched.markdown.parser.MarkdownASTNode
import com.swmansion.enriched.markdown.segments.MathContainerView
import com.swmansion.enriched.markdown.spans.MathInlinePlaceholderSpan
import com.swmansion.enriched.markdown.spans.MathInlineSpan
import com.swmansion.enriched.markdown.spans.MathMeasureHelper
import com.swmansion.enriched.markdown.spans.MathMeasureRequest
import com.swmansion.enriched.markdown.spans.MathRenderMode
import com.swmansion.enriched.markdown.test.MarkdownRenderTestSupport.render
import com.swmansion.enriched.markdown.test.MarkdownRenderTestSupport.styleConfig
import com.swmansion.enriched.markdown.test.TestAstFactory.latexMathDisplay
import com.swmansion.enriched.markdown.test.TestAstFactory.latexMathInline
import com.swmansion.enriched.markdown.test.TestAstFactory.paragraph
import com.swmansion.enriched.markdown.utils.text.extensions.replaceMathSpansWithPlaceholders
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
class MathRenderingFallbackTest {
  private val context get() = RuntimeEnvironment.getApplication()

  @Test fun inlineMathDegradesToRawLatexWhenNativeRatexIsUnavailable() {
    val style = styleConfig()
    val spannable = render(style, paragraph(latexMathInline("E = mc^2")))
    val spans = spannable.getSpans(0, spannable.length, MathInlineSpan::class.java)
    assertEquals(1, spans.size)

    val span = spans.single()
    val paint = TextPaint().apply { textSize = 16f }
    val fm = Paint.FontMetricsInt()
    val width = span.getSize(paint, spannable, 0, spannable.length, fm)
    assertTrue("Fallback inline math width should be positive", width > 0)
    assertTrue("Fallback inline math font metrics should span vertically", fm.descent - fm.ascent > 0)

    val bitmap = Bitmap.createBitmap(width.coerceAtLeast(1), 64, Bitmap.Config.ARGB_8888)
    span.draw(Canvas(bitmap), spannable, 0, spannable.length, 0f, 0, 32, 64, paint)
  }

  @Test fun displayMathContainerDegradesToRawLatexWhenNativeRatexIsUnavailable() {
    val style = styleConfig()
    val view = MathContainerView(context, style)
    view.applyLatex("\\frac{a}{b}")

    val widthSpec = View.MeasureSpec.makeMeasureSpec(300, View.MeasureSpec.AT_MOST)
    val heightSpec = View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
    view.measure(widthSpec, heightSpec)
    assertTrue("Fallback display math width should be positive", view.measuredWidth > 0)
    assertTrue("Fallback display math height should be positive", view.measuredHeight > 0)

    view.layout(0, 0, view.measuredWidth, view.measuredHeight)
    val bitmap = Bitmap.createBitmap(view.measuredWidth, view.measuredHeight, Bitmap.Config.ARGB_8888)
    view.draw(Canvas(bitmap))
  }

  @Test fun mathMeasureHelperAndPlaceholdersDegradeCleanlyWhenNativeRatexIsUnavailable() {
    val request = MathMeasureRequest(fontSize = 16f, latex = "\\sum_{i=1}^n i", mode = MathRenderMode.Display)
    val metrics = MathMeasureHelper.measure(context, listOf(request))
    assertEquals(1, metrics.size)
    assertTrue(metrics[0].width > 0)
    assertTrue(metrics[0].ascent > 0f)
    assertTrue(metrics[0].descent > 0f)

    val style = styleConfig()
    val height = MathContainerView.measureMathHeight("\\sum_{i=1}^n i", style.mathStyle, context)
    assertTrue(height > 0f)

    val rendered = render(style, paragraph(latexMathInline("x^2"), latexMathDisplay("y^2")))
    val builder = SpannableStringBuilder(rendered)
    builder.replaceMathSpansWithPlaceholders(context)
    val placeholders = builder.getSpans(0, builder.length, MathInlinePlaceholderSpan::class.java)
    assertEquals(2, placeholders.size)
  }
}
