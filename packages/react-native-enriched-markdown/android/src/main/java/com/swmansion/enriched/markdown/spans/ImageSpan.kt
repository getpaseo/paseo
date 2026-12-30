package com.swmansion.enriched.markdown.spans

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.net.Uri
import android.os.Build
import android.text.Spannable
import android.text.Spanned
import android.text.style.LeadingMarginSpan
import android.util.Log
import android.widget.TextView
import androidx.core.graphics.createBitmap
import androidx.core.graphics.drawable.toDrawable
import androidx.core.graphics.withClip
import androidx.core.graphics.withSave
import com.swmansion.enriched.markdown.EnrichedMarkdownText
import com.swmansion.enriched.markdown.accessibility.AccessibleMarkdownTextView
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.utils.common.findEnrichedMarkdownAncestor
import com.swmansion.enriched.markdown.utils.text.ImageCache
import com.swmansion.enriched.markdown.utils.text.ImageDownloader
import com.swmansion.enriched.markdown.utils.text.LocalImageAsyncLoader
import com.swmansion.enriched.markdown.utils.text.LocalImageLoader
import java.lang.ref.WeakReference
import java.util.concurrent.Executors
import android.text.style.ImageSpan as AndroidImageSpan
import android.text.style.LineHeightSpan as AndroidLineHeightSpan

class ImageSpan internal constructor(
  private val context: Context,
  val imageUrl: String,
  styleConfig: StyleConfig,
  val isInline: Boolean,
  val altText: String,
  val measureOnly: Boolean,
  private val localImageLoader: LocalImageAsyncLoader,
) : AndroidImageSpan(
    Color.TRANSPARENT.toDrawable(),
    imageUrl,
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ALIGN_CENTER else ALIGN_BASELINE,
  ),
  AndroidLineHeightSpan {
  constructor(
    context: Context,
    imageUrl: String,
    styleConfig: StyleConfig,
    isInline: Boolean = false,
    altText: String = "",
    measureOnly: Boolean = false,
  ) : this(context, imageUrl, styleConfig, isInline, altText, measureOnly, LocalImageLoader.defaultAsyncLoader)
  private var loadedDrawable: Drawable? = null
  private val height: Int = if (isInline) styleConfig.inlineImageStyle.size.toInt() else styleConfig.imageStyle.height.toInt()

  private val borderRadiusPx: Int = styleConfig.imageStyle.borderRadius.toInt()
  private val maxHeightPx: Int = if (isInline) 0 else styleConfig.imageStyle.maxHeight.toInt()
  private val aspectRatio: Float = if (isInline) 0f else styleConfig.imageStyle.aspectRatio
  private val resizeMode: String = if (isInline) "" else styleConfig.imageStyle.resizeMode

  // so legacy always implies a fixed height box.
  private val legacySizing: Boolean = resizeMode.isEmpty()

  private val dynamicBoxHeight: Boolean = !isInline && (maxHeightPx > 0 || aspectRatio > 0f)

  private var boxHeight: Int =
    when {
      isInline -> height
      maxHeightPx > 0 -> maxHeightPx
      else -> height
    }

  private val requestHeaders: Map<String, String> = styleConfig.imageRequestHeaders
  private val requestKey: String = ImageCache.requestKey(imageUrl, requestHeaders)

  private var cachedWidth: Int = 0
  private var viewRef: WeakReference<TextView>? = null
  private var sourceDrawable: Drawable? = null
  private var onBoxHeightChanged: (() -> Unit)? = null
  private var measuredIntrinsicSize: Pair<Int, Int>? = null
  private var loadStarted: Boolean = !measureOnly

  private fun intrinsicImageSize(): Pair<Int, Int> {
    sourceDrawable?.let { return it.intrinsicWidth to it.intrinsicHeight }
    val cached = ImageCache.getOriginal(requestKey) ?: ImageCache.getOriginal(imageUrl)
    if (cached != null) return cached.width to cached.height
    if (measureOnly) {
      measuredIntrinsicSize?.let { return it }
      val scheme = Uri.parse(imageUrl).scheme?.lowercase()
      if (scheme != "http" && scheme != "https") {
        val bounds = LocalImageLoader.decodeBounds(context, imageUrl)
        if (bounds != null) {
          measuredIntrinsicSize = bounds
          return bounds
        }
      }
    }
    return 0 to 0
  }

  // Sizing precedence: aspectRatio > maxHeight > height. Returns the legacy fixed
  // height when no new knob is set.
  private fun resolveBoxHeight(targetWidth: Int): Int {
    if (isInline) return height
    if (aspectRatio > 0f && targetWidth > 0) {
      return (targetWidth / aspectRatio).toInt().coerceAtLeast(1)
    }
    if (maxHeightPx > 0) {
      val (intrinsicWidth, intrinsicHeight) = intrinsicImageSize()
      if (targetWidth > 0 && intrinsicWidth > 0 && intrinsicHeight > 0) {
        val fitted = targetWidth.toFloat() * intrinsicHeight / intrinsicWidth
        return minOf(maxHeightPx.toFloat(), fitted).toInt().coerceAtLeast(1)
      }
      return maxHeightPx
    }
    return height
  }

  fun prepareForMeasurement(
    text: Spanned,
    widthPx: Int,
  ) {
    if (!dynamicBoxHeight || widthPx <= 0) return
    val available = availableWidthIn(text, widthPx)
    if (available > 0) boxHeight = resolveBoxHeight(available)
  }

  private data class ApplyWidthResult(
    val boundsChanged: Boolean,
    val boxHeightChanged: Boolean,
    val drawableChanged: Boolean,
  )

  private fun installProcessedBitmapIfChanged(
    bitmap: Bitmap,
    targetWidth: Int,
    targetHeight: Int,
  ): Boolean {
    val existing = loadedDrawable as? BitmapDrawable
    if (existing != null && existing.bitmap === bitmap && existing.bounds.width() == targetWidth && existing.bounds.height() == targetHeight) {
      return false
    }
    loadedDrawable =
      bitmap.toDrawable(context.resources).apply {
        setBounds(0, 0, targetWidth, targetHeight)
      }
    return true
  }

  /**
   * Single sizing and drawable-assignment operation shared by display preparation, view
   * registration, and async decode completion. Callers decide whether to request a reflow.
   */
  private fun applyTargetWidth(
    targetWidth: Int,
    sourceUpdated: Boolean = false,
  ): ApplyWidthResult {
    val widthChanged = !isInline && cachedWidth != targetWidth
    val previousHeight = boxHeight
    val nextHeight = resolveBoxHeight(targetWidth)
    val boxHeightChanged = nextHeight != previousHeight

    if (!sourceUpdated && !widthChanged && !boxHeightChanged && loadedDrawable != null) {
      return ApplyWidthResult(boundsChanged = false, boxHeightChanged = false, drawableChanged = false)
    }

    if (!isInline && targetWidth > 0) {
      cachedWidth = targetWidth
    }
    boxHeight = nextHeight

    val base = sourceDrawable
    if (base != null) {
      val cachedBitmap = ImageCache.getProcessed(requestKey, targetWidth, boxHeight, borderRadiusPx, resizeMode)
      val drawableChanged =
        if (cachedBitmap != null) {
          installProcessedBitmapIfChanged(cachedBitmap, targetWidth, boxHeight)
        } else {
          loadedDrawable =
            ScaledImageDrawable(
              imageDrawable = base,
              targetWidth = targetWidth,
              targetHeight = boxHeight,
              borderRadius = borderRadiusPx,
              isBlockImage = !isInline,
              resizeMode = resizeMode,
              legacySizing = legacySizing,
              cacheKey = CacheKey(requestKey, targetWidth, boxHeight, borderRadiusPx, resizeMode),
            )
          true
        }
      return ApplyWidthResult(widthChanged || boxHeightChanged, boxHeightChanged, drawableChanged)
    }

    if (!isInline && targetWidth > 0 && (!dynamicBoxHeight || aspectRatio > 0f)) {
      val cachedProcessed = ImageCache.getProcessed(requestKey, targetWidth, boxHeight, borderRadiusPx, resizeMode)
      if (cachedProcessed != null) {
        val drawableChanged = installProcessedBitmapIfChanged(cachedProcessed, targetWidth, boxHeight)
        return ApplyWidthResult(widthChanged || boxHeightChanged, boxHeightChanged, drawableChanged)
      }
    }

    var drawableChanged = false
    if (widthChanged && loadedDrawable != null) {
      // Processed bitmap from an earlier width no longer matches; drop it and reload original if needed.
      loadedDrawable = null
      drawableChanged = true
      if (!loadStarted) {
        loadStarted = true
        loadImage()
      }
    }

    return ApplyWidthResult(widthChanged || boxHeightChanged, boxHeightChanged, drawableChanged)
  }

  /**
   * Synchronizes a block image's width, box height, and cached drawable before a display
   * [TextView] builds its layout. Returns true when layout-affecting bounds or a previously
   * assigned drawable changed so the caller can drop a stale [android.text.Layout].
   */
  fun prepareForDisplay(
    text: Spanned,
    widthPx: Int,
  ): Boolean {
    if (isInline || widthPx <= 0) return false
    val available = availableWidthIn(text, widthPx)
    if (available <= 0) return false
    val result = applyTargetWidth(available)
    return result.boundsChanged || result.drawableChanged
  }

  init {
    if (!measureOnly) {
      loadImage()
    }
  }

  private fun loadImage() {
    if (isInline) {
      val cachedProcessed = ImageCache.getProcessed(requestKey, height, height, borderRadiusPx, resizeMode)
      if (cachedProcessed != null) {
        if (installProcessedBitmapIfChanged(cachedProcessed, height, height)) {
          requestReflow(boxHeightChanged = false)
        }
        return
      }
    }
    val scheme = Uri.parse(imageUrl).scheme?.lowercase()
    if (scheme == "http" || scheme == "https") {
      ImageDownloader.download(context, imageUrl, requestHeaders) { bitmap ->
        if (bitmap != null) {
          sourceDrawable = bitmap.toDrawable(context.resources)
          wrapAndAssignDrawable()
        }
      }
    } else {
      val cached = ImageCache.getOriginal(imageUrl)
      if (cached != null) {
        sourceDrawable = cached.toDrawable(context.resources)
        wrapAndAssignDrawable()
      } else {
        val maxDimension = if (isInline) height.coerceAtLeast(1) else null
        localImageLoader.loadAsync(context, imageUrl, maxDimension) { bitmap ->
          if (bitmap != null) {
            sourceDrawable = bitmap.toDrawable(context.resources)
            wrapAndAssignDrawable()
          }
        }
      }
    }
  }

  private fun wrapAndAssignDrawable() {
    if (sourceDrawable == null) return
    val targetWidth =
      if (isInline) {
        height
      } else {
        val available = viewRef?.get()?.let { getAvailableWidth(it) } ?: cachedWidth
        available.coerceAtLeast(0)
      }
    val result = applyTargetWidth(targetWidth, sourceUpdated = true)
    if (result.drawableChanged || result.boxHeightChanged) {
      requestReflow(result.boxHeightChanged)
    }
  }

  private fun requestReflow(boxHeightChanged: Boolean) {
    val view = viewRef?.get() ?: return
    if (view.layout != null || view.isLaidOut) {
      val text = view.text
      if (text is Spannable) {
        val start = text.getSpanStart(this)
        val end = text.getSpanEnd(this)
        if (start != -1 && end != -1) {
          text.setSpan(this, start, end, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
      } else {
        view.invalidate()
        view.requestLayout()
      }
    }
    if (boxHeightChanged) {
      notifyBoxHeightMayHaveChanged(view)
    }
  }

  // With maxHeight/aspectRatio the box height can change after the image loads
  // (maxHeight fitted, aspectRatio at a late width). The React container height
  // was measured with the pre-load value, so ask the owning component to
  // re-measure; it only propagates when the stored height actually changed.
  private fun notifyBoxHeightMayHaveChanged(view: TextView) {
    if (!dynamicBoxHeight) return
    // A self-measuring host (e.g. a table cell) sizes the image box itself and drives
    // its own re-layout, so bubbling up to the component would churn it and orphan this
    // freshly registered view. Let the host re-measure locally instead.
    onBoxHeightChanged?.let {
      it()
      return
    }
    if (view is EnrichedMarkdownText) {
      view.layoutManager.invalidateLayout()
      return
    }
    view.findEnrichedMarkdownAncestor()?.onImageLayoutChanged()
  }

  fun registerTextView(
    view: TextView,
    onBoxHeightChanged: (() -> Unit)? = null,
  ) {
    this.onBoxHeightChanged = onBoxHeightChanged
    viewRef = WeakReference(view)
    if (!isInline) {
      val availableWidth = getAvailableWidth(view)
      if (availableWidth > 0) {
        updateWidthAndRecreate(availableWidth)
      } else if (view !is AccessibleMarkdownTextView) {
        // AccessibleMarkdownTextView primes ImageSpans synchronously in setText/onMeasure before
        // Frame 1 draws; keep view.post only for plain TextView hosts.
        view.post {
          val postWidth = getAvailableWidth(view)
          if (postWidth != cachedWidth) updateWidthAndRecreate(postWidth)
        }
      }
    }
    if (!loadStarted) {
      loadStarted = true
      loadImage()
    }
  }

  private fun updateWidthAndRecreate(newWidth: Int) {
    if (newWidth <= 0 || cachedWidth == newWidth) return
    val result = applyTargetWidth(newWidth)
    if (result.drawableChanged || result.boxHeightChanged) {
      requestReflow(result.boxHeightChanged)
    }
  }

  private fun getAvailableWidth(view: TextView): Int {
    val contentWidth = (view.width - view.compoundPaddingLeft - view.compoundPaddingRight).coerceAtLeast(0)
    val baseWidth = (view.layout?.width ?: contentWidth).coerceAtLeast(0)
    val text = view.text as? Spanned ?: return baseWidth
    return availableWidthIn(text, baseWidth)
  }

  private fun availableWidthIn(
    text: Spanned,
    baseWidth: Int,
  ): Int {
    val start = text.getSpanStart(this).takeIf { it >= 0 } ?: return baseWidth
    val end = text.getSpanEnd(this).coerceAtLeast(start)
    // Subtract leading margins (list bullet/indent, blockquote bar) that consume
    // horizontal space on the image's line. first=true is correct because a block
    // image sits on its own line — the "first line" from the layout's perspective.
    val totalMargin =
      text
        .getSpans(start, end, LeadingMarginSpan::class.java)
        .sumOf { it.getLeadingMargin(true) }
    return (baseWidth - totalMargin).coerceAtLeast(0)
  }

  override fun getDrawable(): Drawable {
    val drawable = loadedDrawable ?: transparentDrawable
    if (drawable !is ScaledImageDrawable) {
      val drawableWidth = if (isInline) height else cachedWidth.takeIf { it > 0 } ?: drawable.intrinsicWidth
      drawable.setBounds(0, 0, drawableWidth.coerceAtLeast(0), boxHeight.coerceAtLeast(0))
    }
    return drawable
  }

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int = getDrawable().bounds.right

  override fun chooseHeight(
    text: CharSequence?,
    start: Int,
    end: Int,
    spanstartv: Int,
    lineHeight: Int,
    fm: Paint.FontMetricsInt?,
  ) {
    if (fm == null || isInline) return
    val currentLineHeight = fm.descent - fm.ascent
    if (boxHeight > currentLineHeight) {
      val extraHeight = boxHeight - currentLineHeight
      fm.descent += extraHeight
      fm.bottom += extraHeight
    }
  }

  override fun draw(
    canvas: Canvas,
    text: CharSequence?,
    start: Int,
    end: Int,
    x: Float,
    top: Int,
    y: Int,
    bottom: Int,
    paint: Paint,
  ) {
    val drawable = getDrawable()
    canvas.withSave {
      if (isInline) {
        val imageHeight = drawable.bounds.height()
        translate(x, (y - imageHeight + (imageHeight * 0.1f)))
      } else {
        translate(x, top.toFloat())
      }
      drawable.draw(this)
    }
  }

  private data class CacheKey(
    val url: String,
    val width: Int,
    val height: Int,
    val borderRadius: Int,
    val resizeMode: String,
  )

  private class ScaledImageDrawable(
    private val imageDrawable: Drawable,
    private val targetWidth: Int,
    private val targetHeight: Int,
    private val borderRadius: Int,
    isBlockImage: Boolean,
    private val resizeMode: String = "",
    private val legacySizing: Boolean = true,
    private val cacheKey: CacheKey? = null,
  ) : Drawable() {
    private val clipPath: Path?
    private var hasCached = false

    init {
      setBounds(0, 0, targetWidth, targetHeight)
      val intrinsicWidth = imageDrawable.intrinsicWidth
      val intrinsicHeight = imageDrawable.intrinsicHeight

      // New sizing needs a clip to the box so cropping
      // modes don't spill over neighbouring lines.
      val clipToBox = isBlockImage && !legacySizing

      val (scaledWidth, scaledHeight) =
        if (intrinsicWidth > 0 && intrinsicHeight > 0) {
          when {
            !isBlockImage -> {
              val scale = minOf(targetWidth.toFloat() / intrinsicWidth, targetHeight.toFloat() / intrinsicHeight)
              (intrinsicWidth * scale).toInt() to (intrinsicHeight * scale).toInt()
            }

            legacySizing -> {
              val scale = targetWidth.toFloat() / intrinsicWidth
              targetWidth to (intrinsicHeight * scale).toInt()
            }

            else -> {
              resizeModeSize(intrinsicWidth, intrinsicHeight)
            }
          }
        } else {
          targetWidth to targetHeight
        }

      val left = (targetWidth - scaledWidth) / 2
      val top = (targetHeight - scaledHeight) / 2
      imageDrawable.setBounds(left, top, left + scaledWidth, top + scaledHeight)

      val clipLeft = maxOf(0, left).toFloat()
      val clipTop = maxOf(0, top).toFloat()
      val clipRight = minOf(targetWidth, left + scaledWidth).toFloat()
      val clipBottom = minOf(targetHeight, top + scaledHeight).toFloat()
      clipPath =
        when {
          borderRadius > 0 -> {
            Path().apply {
              addRoundRect(
                clipLeft,
                clipTop,
                clipRight,
                clipBottom,
                borderRadius.toFloat(),
                borderRadius.toFloat(),
                Path.Direction.CW,
              )
            }
          }

          clipToBox -> {
            Path().apply {
              addRect(clipLeft, clipTop, clipRight, clipBottom, Path.Direction.CW)
            }
          }

          else -> {
            null
          }
        }
    }

    private fun resizeModeSize(
      intrinsicWidth: Int,
      intrinsicHeight: Int,
    ): Pair<Int, Int> {
      if (resizeMode == "stretch") return targetWidth to targetHeight
      val widthScale = targetWidth.toFloat() / intrinsicWidth
      val heightScale = targetHeight.toFloat() / intrinsicHeight
      val scale =
        when (resizeMode) {
          "contain" -> minOf(widthScale, heightScale)
          "center" -> minOf(1f, minOf(widthScale, heightScale))
          "none" -> 1f
          else -> maxOf(widthScale, heightScale) // cover (default)
        }
      return (intrinsicWidth * scale).toInt() to (intrinsicHeight * scale).toInt()
    }

    override fun draw(canvas: Canvas) {
      if (clipPath != null) {
        canvas.withSave {
          clipPath(clipPath)
          imageDrawable.draw(canvas)
        }
      } else {
        imageDrawable.draw(canvas)
      }
      scheduleCacheBitmap()
    }

    private fun scheduleCacheBitmap() {
      if (hasCached || cacheKey == null || targetWidth <= 0 || targetHeight <= 0) return
      hasCached = true
      val cachedKey = cacheKey
      val width = targetWidth
      val height = targetHeight
      val path = clipPath
      val source = imageDrawable
      cacheExecutor.execute {
        try {
          val bitmap = createBitmap(width, height)
          val offscreen = Canvas(bitmap)
          if (path != null) {
            offscreen.withClip(path) { source.draw(this) }
          } else {
            source.draw(offscreen)
          }
          ImageCache.putProcessed(
            cachedKey.url,
            cachedKey.width,
            cachedKey.height,
            cachedKey.borderRadius,
            cachedKey.resizeMode,
            bitmap,
          )
        } catch (_: OutOfMemoryError) {
          Log.e("ScaledImageDrawable", "OOM caching bitmap ${width}x$height")
        }
      }
    }

    override fun setAlpha(alpha: Int) {
      imageDrawable.alpha = alpha
    }

    override fun setColorFilter(colorFilter: android.graphics.ColorFilter?) {
      imageDrawable.colorFilter = colorFilter
    }

    @Suppress("DEPRECATION")
    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = imageDrawable.opacity

    override fun getIntrinsicWidth(): Int = targetWidth

    override fun getIntrinsicHeight(): Int = targetHeight
  }

  companion object {
    private val transparentDrawable by lazy { Color.TRANSPARENT.toDrawable() }
    private val cacheExecutor = Executors.newSingleThreadExecutor()
  }
}
