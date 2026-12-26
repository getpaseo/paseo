package com.swmansion.enriched.markdown.utils.text.extensions

import android.content.Context
import android.text.Spannable
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.util.Log
import com.swmansion.enriched.markdown.math.LatexErrorReporter
import com.swmansion.enriched.markdown.spans.MathMeasureRequest
import com.swmansion.enriched.markdown.spans.MathMetrics
import com.swmansion.enriched.markdown.utils.common.FeatureFlags
import java.lang.reflect.Method

private val cachedMathInlineSpanClass: Class<*>? by lazy {
  try {
    Class.forName("com.swmansion.enriched.markdown.spans.MathInlineSpan")
  } catch (_: ClassNotFoundException) {
    null
  }
}

private val cachedSetOnLatexErrorMethod: Method? by lazy {
  try {
    cachedMathInlineSpanClass?.getMethod("setOnLatexError", LatexErrorReporter::class.java)
  } catch (_: Throwable) {
    null
  }
}

fun SpannableStringBuilder.isInlineImage(): Boolean {
  if (isEmpty()) return false
  val lastChar = last()
  return lastChar != '\n' && lastChar != '\u200B'
}

/**
 * Returns a copy with [MathInlineSpan]s swapped for measurement-safe placeholders
 * when inline math is present, leaving the original [Spannable] intact for display
 * handoff. Returns `this` with zero allocation when no inline math spans exist.
 */
fun Spannable.withMathSpansReplacedForMeasurement(context: Context): Spannable {
  if (!FeatureFlags.IS_MATH_ENABLED) return this
  val spanClass = cachedMathInlineSpanClass ?: return this
  if (getSpans(0, length, spanClass).isNullOrEmpty()) return this
  return SpannableStringBuilder(this).also { it.replaceMathSpansWithPlaceholders(context) }
}

/** Binds [reporter] onto any [MathInlineSpan]s prepared without a view-owned callback. */
fun CharSequence.bindInlineMathErrorReporter(reporter: LatexErrorReporter?) {
  if (!FeatureFlags.IS_MATH_ENABLED || reporter == null || this !is Spanned) return
  val spanClass = cachedMathInlineSpanClass ?: return
  val setter = cachedSetOnLatexErrorMethod ?: return
  val mathSpans = getSpans(0, length, spanClass)
  if (mathSpans.isNullOrEmpty()) return
  for (span in mathSpans) {
    try {
      setter.invoke(span, reporter)
    } catch (e: Throwable) {
      Log.e("MathSpan", "Failed to bind inline math error reporter", e)
    }
  }
}

/** Swaps MathInlineSpans for MathInlinePlaceholderSpans safe for background-thread measurement. */
fun Spannable.replaceMathSpansWithPlaceholders(context: Context) {
  if (!FeatureFlags.IS_MATH_ENABLED) return

  try {
    val spanClass = cachedMathInlineSpanClass ?: return
    val placeholderClass = Class.forName("com.swmansion.enriched.markdown.spans.MathInlinePlaceholderSpan")

    val mathSpans = getSpans(0, length, spanClass)
    if (mathSpans.isNullOrEmpty()) return

    val fontSizeField = spanClass.getDeclaredField("fontSize").apply { isAccessible = true }
    val latexField = spanClass.getDeclaredField("latex").apply { isAccessible = true }

    val requests =
      mathSpans.map { span ->
        MathMeasureRequest(
          fontSize = fontSizeField.getFloat(span),
          latex = latexField.get(span) as String,
        )
      }

    val mathMeasureHelperClass = Class.forName("com.swmansion.enriched.markdown.spans.MathMeasureHelper")
    val measureMethod = mathMeasureHelperClass.getMethod("measure", Context::class.java, List::class.java)

    @Suppress("UNCHECKED_CAST")
    val results = measureMethod.invoke(null, context, requests) as? List<MathMetrics> ?: return

    val placeholderCtor = placeholderClass.getConstructor(MathMetrics::class.java)

    mathSpans.forEachIndexed { i, oldSpan ->
      val metrics = results.getOrNull(i) ?: return@forEachIndexed

      val start = getSpanStart(oldSpan)
      val end = getSpanEnd(oldSpan)
      val flags = getSpanFlags(oldSpan)

      if (start != -1 && end != -1) {
        removeSpan(oldSpan)
        val newSpan = placeholderCtor.newInstance(metrics)
        setSpan(newSpan, start, end, flags)
      }
    }
  } catch (_: ClassNotFoundException) {
    // Expected if the module isn't linked; silent return
  } catch (e: Throwable) {
    Log.e("MathSpan", "Failed to replace math spans", e)
  }
}
