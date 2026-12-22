package com.swmansion.enriched.markdown

import com.facebook.fbreact.specs.NativeCodeHighlighterSpec
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.WritableArray
import com.swmansion.enriched.markdown.utils.common.CodeBlockHighlighter
import java.util.concurrent.Executors

/** The NativeCodeHighlighter TurboModule (src/NativeCodeHighlighter.ts). */
class CodeHighlighterModule(
  context: ReactApplicationContext,
) : NativeCodeHighlighterSpec(context) {
  private val sourceExecutor = Executors.newSingleThreadExecutor()

  override fun highlightCode(
    code: String,
    language: String,
  ): WritableArray? = triplets(code, language)

  override fun highlightSource(
    code: String,
    language: String,
    promise: Promise,
  ) {
    sourceExecutor.execute { promise.resolve(triplets(code, language)) }
  }

  override fun isLanguageSupported(language: String): Boolean = CodeBlockHighlighter.isLanguageSupported(language)

  override fun invalidate() {
    sourceExecutor.shutdown()
    super.invalidate()
  }

  private fun triplets(
    code: String,
    language: String,
  ): WritableArray? = CodeBlockHighlighter.sourceTokens(code, language)?.let { Arguments.fromArray(it) }
}
