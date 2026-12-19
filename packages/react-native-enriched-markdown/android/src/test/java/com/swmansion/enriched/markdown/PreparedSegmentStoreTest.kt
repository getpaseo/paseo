package com.swmansion.enriched.markdown

import android.text.SpannableString
import android.view.View
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.swmansion.enriched.markdown.parser.Md4cFlags
import com.swmansion.enriched.markdown.segments.RenderedSegment
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.utils.common.LinkRegexConfig
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
class PreparedSegmentStoreTest {
  @Before
  fun setUp() {
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(RuntimeEnvironment.getApplication())
  }

  private fun styleConfig(
    paragraphFontSize: Double = 16.0,
    superscriptFontScale: Double = 0.65,
    videoAspectRatio: Double = 16.0 / 9.0,
    strongColorZero: Boolean = false,
  ): StyleConfig {
    val context = RuntimeEnvironment.getApplication()
    val map =
      EnrichedMarkdownPreparedRenderTest.buildFullStyleMap(
        paragraphFontSize = paragraphFontSize,
        superscriptFontScale = superscriptFontScale,
        videoAspectRatio = videoAspectRatio,
        codegenZeroOptionalColors = strongColorZero,
      )
    return StyleConfig(map, context, allowFontScaling = true, maxFontSizeMultiplier = 0f)
  }

  private fun key(
    markdown: String = "hello",
    style: StyleConfig = styleConfig(),
    md4cFlags: Md4cFlags = Md4cFlags.DEFAULT,
    isGFM: Boolean = true,
    linkRegex: LinkRegexConfig? = null,
    inlineCodeLinkRegex: LinkRegexConfig? = null,
    allowFontScaling: Boolean = true,
    maxFontSizeMultiplier: Float = 0f,
    effectiveFontScale: Float = 1f,
    layoutDirection: Int = View.LAYOUT_DIRECTION_LTR,
  ) = PreparedSegmentStore.Key(
    markdown = markdown,
    style = style,
    md4cFlags = md4cFlags,
    isGFM = isGFM,
    linkRegex = linkRegex,
    inlineCodeLinkRegex = inlineCodeLinkRegex,
    allowFontScaling = allowFontScaling,
    maxFontSizeMultiplier = maxFontSizeMultiplier,
    effectiveFontScale = effectiveFontScale,
    layoutDirection = layoutDirection,
  )

  private fun segments(text: String = "hello"): List<RenderedSegment> =
    listOf(
      RenderedSegment.Text(
        styledText = SpannableString(text),
        imageSpans = emptyList(),
        needsJustify = false,
        lastElementMarginBottom = 0f,
        signature = text.hashCode().toLong(),
      ),
    )

  @Test
  fun takeConsumesEntryOnceAndMarksTagMounted() {
    val store = PreparedSegmentStore(maxEntries = 8)
    val k = key()
    val segs = segments()

    store.put(10, k, 360f, segs)
    assertFalse(store.isMounted(10))

    // Within 1px rounding tolerance should hit.
    val taken = store.take(10, k, 360.5f)
    assertSame(segs, taken)
    assertTrue(store.isMounted(10))

    // Second take must return null (single-use handoff).
    assertNull(store.take(10, k, 360f))

    // Subsequent put for an already-mounted tag is ignored (no retention).
    store.put(10, k, 360f, segments("re-measured"))
    assertNull(store.take(10, k, 360f))
  }

  @Test
  fun takeMatchesCodegenFloatRoundedNumbersAndUndefinedOptionalColors() {
    val store = PreparedSegmentStore(maxEntries = 8)
    val codegenStyle =
      styleConfig(
        superscriptFontScale = 0.65f.toDouble(),
        videoAspectRatio = (16.0 / 9.0).toFloat().toDouble(),
        strongColorZero = true,
      )
    val rawJsStyle =
      styleConfig(
        superscriptFontScale = 0.65,
        videoAspectRatio = 16.0 / 9.0,
        strongColorZero = false,
      )
    val segs = segments("bold")

    store.put(11, key(style = codegenStyle), 360f, segs)
    assertSame(segs, store.take(11, key(style = rawJsStyle), 360f))
  }

  @Test
  fun mismatchedKeyOrWidthReturnsNullAndDropsPendingEntry() {
    val store = PreparedSegmentStore(maxEntries = 8)
    val base = key()

    // Mismatched markdown
    store.put(1, base, 360f, segments("a"))
    assertNull(store.take(1, base.copy(markdown = "other"), 360f))
    assertNull("Stale entry must be dropped after mismatch", store.take(1, base, 360f))

    // Mismatched style
    store.put(2, base, 360f, segments("b"))
    assertNull(store.take(2, base.copy(style = styleConfig(paragraphFontSize = 18.0)), 360f))
    assertNull(store.take(2, base, 360f))

    // Mismatched font scale
    store.put(3, base, 360f, segments("c"))
    assertNull(store.take(3, base.copy(effectiveFontScale = 1.25f), 360f))
    assertNull(store.take(3, base, 360f))

    // Mismatched layout direction
    store.put(4, base, 360f, segments("d"))
    assertNull(store.take(4, base.copy(layoutDirection = View.LAYOUT_DIRECTION_RTL), 360f))
    assertNull(store.take(4, base, 360f))

    // Mismatched width (> 1px)
    store.put(5, base, 360f, segments("e"))
    assertNull(store.take(5, base, 362f))
    assertNull(store.take(5, base, 360f))

    // Non-positive expected width
    store.put(6, base, 360f, segments("f"))
    assertNull(store.take(6, base, 0f))
    assertNull(store.take(6, base, 360f))
  }

  @Test
  fun boundedCapacityEvictsLeastRecentlyUsedEntries() {
    val store = PreparedSegmentStore(maxEntries = 2)
    val k1 = key("one")
    val k2 = key("two")
    val k3 = key("three")

    store.put(1, k1, 360f, segments("one"))
    store.put(2, k2, 360f, segments("two"))
    store.put(3, k3, 360f, segments("three"))

    assertNull("Eldest unconsumed entry should be evicted", store.take(1, k1, 360f))
    assertNotNull(store.take(2, k2, 360f))
    assertNotNull(store.take(3, k3, 360f))
  }

  @Test
  fun releaseClearsPendingAndMountedStateForReuse() {
    val store = PreparedSegmentStore(maxEntries = 8)
    val k = key()
    val segs = segments()

    store.put(42, k, 360f, segs)
    assertSame(segs, store.take(42, k, 360f))
    assertTrue(store.isMounted(42))

    store.release(42)
    assertFalse(store.isMounted(42))

    val next = segments("reused-tag")
    store.put(42, k, 360f, next)
    assertSame(next, store.take(42, k, 360f))
  }

  @Test
  fun invalidateAndClearPendingPreserveMountedFlags() {
    val store = PreparedSegmentStore(maxEntries = 8)
    val k = key()

    store.put(10, k, 360f, segments("10"))
    store.markMounted(20)
    store.invalidate(10)
    assertNull(store.take(10, k, 360f))
    assertTrue(store.isMounted(20))

    store.put(30, k, 360f, segments("30"))
    store.clearPending()
    assertNull(store.take(30, k, 360f))
    assertTrue(store.isMounted(20))
  }
}
