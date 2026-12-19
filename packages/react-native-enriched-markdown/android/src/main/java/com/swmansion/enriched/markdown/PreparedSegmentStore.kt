package com.swmansion.enriched.markdown

import android.content.Context
import com.swmansion.enriched.markdown.parser.Md4cFlags
import com.swmansion.enriched.markdown.segments.RenderedSegment
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.utils.common.LinkRegexConfig
import kotlin.math.abs

internal fun resolveEffectiveFontScale(
  context: Context,
  allowFontScaling: Boolean,
  maxFontSizeMultiplier: Float,
): Float {
  if (!allowFontScaling) return 1.0f
  val systemScale = context.resources.configuration.fontScale
  return if (maxFontSizeMultiplier >= 1.0f && systemScale > maxFontSizeMultiplier) {
    maxFontSizeMultiplier
  } else {
    systemScale
  }
}

/**
 * Bounded, single-use handoff store bridging Fabric's background Yoga measurement
 * thread (`MeasurementStore.measureAndCacheSplit`) and the UI thread's first mount
 * (`EnrichedMarkdown.commitProps`).
 *
 * Each entry is keyed by React `viewTag` and validated against the full prop/style/
 * font-scale/layout-direction/width signature before consumption. `take()` removes
 * the entry immediately and marks the tag as mounted so subsequent re-measures never
 * retain unconsumed `Spannable` graphs. `release()` clears both pending and mounted
 * state on view teardown.
 */
internal class PreparedSegmentStore(
  private val maxEntries: Int = DEFAULT_CAPACITY,
) {
  data class Key(
    val markdown: String,
    val style: StyleConfig,
    val md4cFlags: Md4cFlags,
    val isGFM: Boolean,
    val linkRegex: LinkRegexConfig?,
    val inlineCodeLinkRegex: LinkRegexConfig?,
    val allowFontScaling: Boolean,
    val maxFontSizeMultiplier: Float,
    val effectiveFontScale: Float,
    val layoutDirection: Int,
  )

  private data class Entry(
    val key: Key,
    val widthPx: Float,
    val segments: List<RenderedSegment>,
  )

  private val lock = Any()
  private val entries =
    object : LinkedHashMap<Int, Entry>(maxEntries, 0.75f, true) {
      override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Int, Entry>): Boolean = size > maxEntries
    }
  private val mountedIds = HashSet<Int>()

  fun isMounted(viewTag: Int): Boolean = synchronized(lock) { viewTag in mountedIds }

  fun put(
    viewTag: Int,
    key: Key,
    widthPx: Float,
    segments: List<RenderedSegment>,
  ) {
    if (widthPx <= 0f) return
    synchronized(lock) {
      if (viewTag in mountedIds) return
      entries[viewTag] = Entry(key, widthPx, segments)
    }
  }

  /**
   * Consumes the prepared segments for [viewTag] if the stored key and width match.
   * Always removes any pending entry for [viewTag] and marks [viewTag] as mounted.
   */
  fun take(
    viewTag: Int,
    key: Key,
    expectedWidthPx: Float,
  ): List<RenderedSegment>? =
    synchronized(lock) {
      mountedIds.add(viewTag)
      val entry = entries.remove(viewTag) ?: return null
      if (entry.key != key || !widthMatches(entry.widthPx, expectedWidthPx)) {
        return null
      }
      entry.segments
    }

  fun markMounted(viewTag: Int) {
    synchronized(lock) {
      mountedIds.add(viewTag)
      entries.remove(viewTag)
    }
  }

  fun invalidate(viewTag: Int) {
    synchronized(lock) {
      entries.remove(viewTag)
    }
  }

  fun release(viewTag: Int) {
    synchronized(lock) {
      entries.remove(viewTag)
      mountedIds.remove(viewTag)
    }
  }

  fun clearPending() {
    synchronized(lock) {
      entries.clear()
    }
  }

  private fun widthMatches(
    preparedWidthPx: Float,
    expectedWidthPx: Float,
  ): Boolean = preparedWidthPx > 0f && expectedWidthPx > 0f && abs(preparedWidthPx - expectedWidthPx) <= WIDTH_TOLERANCE_PX

  companion object {
    const val DEFAULT_CAPACITY = 64
    private const val WIDTH_TOLERANCE_PX = 1f

    val shared = PreparedSegmentStore()

    fun buildKey(
      context: Context,
      markdown: String,
      style: StyleConfig,
      md4cFlags: Md4cFlags,
      isGFM: Boolean,
      linkRegex: LinkRegexConfig?,
      inlineCodeLinkRegex: LinkRegexConfig?,
      allowFontScaling: Boolean,
      maxFontSizeMultiplier: Float,
    ): Key =
      Key(
        markdown = markdown,
        style = style,
        md4cFlags = md4cFlags,
        isGFM = isGFM,
        linkRegex = linkRegex,
        inlineCodeLinkRegex = inlineCodeLinkRegex,
        allowFontScaling = allowFontScaling,
        maxFontSizeMultiplier = maxFontSizeMultiplier,
        effectiveFontScale = resolveEffectiveFontScale(context, allowFontScaling, maxFontSizeMultiplier),
        layoutDirection = context.resources.configuration.layoutDirection,
      )
  }
}
