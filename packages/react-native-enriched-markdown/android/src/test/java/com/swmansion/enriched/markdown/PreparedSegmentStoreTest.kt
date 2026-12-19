package com.swmansion.enriched.markdown

import android.text.SpannableString
import android.view.View
import com.swmansion.enriched.markdown.parser.Md4cFlags
import com.swmansion.enriched.markdown.segments.RenderedSegment
import com.swmansion.enriched.markdown.styles.LinkPillContent
import com.swmansion.enriched.markdown.utils.common.LinkRegexConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class PreparedSegmentStoreTest {
  private fun key(
    markdown: String = "hello",
    styleValues: Map<String, Any?> = mapOf("paragraph" to mapOf("fontSize" to 16.0)),
    md4cFlags: Md4cFlags = Md4cFlags.DEFAULT,
    isGFM: Boolean = true,
    linkRegex: LinkRegexConfig? = null,
    inlineCodeLinkRegex: LinkRegexConfig? = null,
    imageRequestHeaders: Map<String, String> = emptyMap(),
    linkPillContent: Map<String, LinkPillContent> = emptyMap(),
    allowFontScaling: Boolean = true,
    maxFontSizeMultiplier: Float = 0f,
    effectiveFontScale: Float = 1f,
    layoutDirection: Int = View.LAYOUT_DIRECTION_LTR,
  ) = PreparedSegmentStore.Key(
    markdown = markdown,
    styleValues = styleValues,
    md4cFlags = md4cFlags,
    isGFM = isGFM,
    linkRegex = linkRegex,
    inlineCodeLinkRegex = inlineCodeLinkRegex,
    imageRequestHeaders = imageRequestHeaders,
    linkPillContent = linkPillContent,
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
    assertEquals(1, store.pendingSize())
    assertFalse(store.isMounted(10))

    // Within 1px rounding tolerance should hit.
    val taken = store.take(10, k, 360.5f)
    assertSame(segs, taken)
    assertEquals(0, store.pendingSize())
    assertTrue(store.isMounted(10))

    // Second take must return null (single-use handoff).
    assertNull(store.take(10, k, 360f))

    // Subsequent put for an already-mounted tag is ignored (no retention).
    store.put(10, k, 360f, segments("re-measured"))
    assertEquals(0, store.pendingSize())
  }

  @Test
  fun mismatchedKeyOrWidthReturnsNullAndDropsPendingEntry() {
    val store = PreparedSegmentStore(maxEntries = 8)
    val base = key()

    // Mismatched markdown
    store.put(1, base, 360f, segments("a"))
    assertNull(store.take(1, base.copy(markdown = "other"), 360f))
    assertEquals(0, store.pendingSize())

    // Mismatched style
    store.put(2, base, 360f, segments("b"))
    assertNull(store.take(2, base.copy(styleValues = mapOf("paragraph" to mapOf("fontSize" to 18.0))), 360f))
    assertEquals(0, store.pendingSize())

    // Mismatched font scale
    store.put(3, base, 360f, segments("c"))
    assertNull(store.take(3, base.copy(effectiveFontScale = 1.25f), 360f))
    assertEquals(0, store.pendingSize())

    // Mismatched layout direction
    store.put(4, base, 360f, segments("d"))
    assertNull(store.take(4, base.copy(layoutDirection = View.LAYOUT_DIRECTION_RTL), 360f))
    assertEquals(0, store.pendingSize())

    // Mismatched width (> 1px)
    store.put(5, base, 360f, segments("e"))
    assertNull(store.take(5, base, 362f))
    assertEquals(0, store.pendingSize())

    // Non-positive expected width
    store.put(6, base, 360f, segments("f"))
    assertNull(store.take(6, base, 0f))
    assertEquals(0, store.pendingSize())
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

    assertEquals(2, store.pendingSize())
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
    assertEquals(0, store.pendingSize())
    assertTrue(store.isMounted(20))

    store.put(30, k, 360f, segments("30"))
    store.clearPending()
    assertEquals(0, store.pendingSize())
    assertTrue(store.isMounted(20))
  }
}
