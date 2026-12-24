package com.swmansion.enriched.markdown.utils.common

import android.text.Spannable
import android.text.style.ForegroundColorSpan
import android.util.Log
import com.swmansion.enriched.markdown.styles.CodeBlockStyle
import com.swmansion.enriched.markdown.utils.text.span.SPAN_FLAGS_EXCLUSIVE_EXCLUSIVE

/**
 * Platform adapter over the shared C++ syntax highlighting seam
 * (cpp/highlight/CodeBlockHighlighter.hpp).
 *
 * The native call returns semantic tokens as (start, end, role) int triplets
 * with UTF-16 offsets into the code string, or null when the code cannot be
 * highlighted (module compiled out, unknown language, over the limits, parse
 * failure). [highlight] applies role colors in place as ForegroundColorSpans
 * onto the plain styled code, so highlighting can never change text metrics and
 * the measured block height stays valid.
 */
object CodeBlockHighlighter {
  private val loaded =
    try {
      System.loadLibrary("react_codegen_EnrichedMarkdownTextSpec")
      true
    } catch (e: UnsatisfiedLinkError) {
      Log.e("CodeBlockHighlighter", "Failed to load native library", e)
      false
    }

  // The code crosses as UTF-8 bytes: JNI's own string encoding splits
  // characters outside the BMP into two invalid halves.
  private external fun nativeHighlightCode(
    code: ByteArray,
    language: String,
    sourceFile: Boolean,
  ): IntArray?

  private external fun nativeIsLanguageSupported(language: String): Boolean

  /** Tokens for a whole source file, which may be far longer than a code block. */
  fun sourceTokens(
    code: String,
    language: String,
  ): IntArray? = tokens(code, language, sourceFile = true)

  fun isLanguageSupported(language: String): Boolean = loaded && nativeIsLanguageSupported(language)

  private fun tokens(
    code: String,
    language: String,
    sourceFile: Boolean,
  ): IntArray? = if (loaded) nativeHighlightCode(code.toByteArray(Charsets.UTF_8), language, sourceFile) else null

  /**
   * Applies role colors onto [target]. Token offsets are relative to [code];
   * [offset] is where that code begins in [target] (0 for the github container
   * view which highlights the code string itself, contentStart for the
   * commonmark flavor which renders code inline). A no-op when highlighting is
   * unavailable, so the plain rendering is preserved.
   */
  fun highlight(
    target: Spannable,
    code: String,
    language: String?,
    style: CodeBlockStyle,
    offset: Int = 0,
  ) {
    val tokens = tokens(code, language.orEmpty(), sourceFile = false) ?: return

    var i = 0
    while (i + 2 < tokens.size) {
      val start = offset + tokens[i]
      val end = offset + tokens[i + 1]
      val color = style.syntaxColors.getOrNull(tokens[i + 2])
      if (color != null && tokens[i] >= 0 && end > start && end <= target.length) {
        target.setSpan(ForegroundColorSpan(color), start, end, SPAN_FLAGS_EXCLUSIVE_EXCLUSIVE)
      }
      i += 3
    }
  }
}
