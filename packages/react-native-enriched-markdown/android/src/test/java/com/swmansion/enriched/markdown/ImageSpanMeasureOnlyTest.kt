package com.swmansion.enriched.markdown

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Paint
import android.text.SpannableString
import com.facebook.react.bridge.JavaOnlyMap
import com.facebook.react.uimanager.DisplayMetricsHolder
import com.swmansion.enriched.markdown.spans.ImageSpan
import com.swmansion.enriched.markdown.styles.StyleConfig
import com.swmansion.enriched.markdown.utils.text.ImageCache
import com.swmansion.enriched.markdown.utils.text.LocalImageLoader
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ImageSpanMeasureOnlyTest {
  private fun writeTempPng(
    name: String,
    width: Int,
    height: Int,
  ): File {
    val context = RuntimeEnvironment.getApplication()
    val file = File(context.cacheDir, name)
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(Color.RED)
    FileOutputStream(file).use { out ->
      bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
    }
    bitmap.recycle()
    return file
  }

  private fun imageStyleConfig(heightDp: Double = 320.0): StyleConfig {
    val context = RuntimeEnvironment.getApplication()
    DisplayMetricsHolder.initDisplayMetricsIfNotInitialized(context)
    val style = JavaOnlyMap()
    style.putMap(
      "image",
      JavaOnlyMap.of(
        "height",
        heightDp,
        "maxHeight",
        0.0,
        "aspectRatio",
        0.0,
        "borderRadius",
        8.0,
        "marginTop",
        0.0,
        "marginBottom",
        12.0,
        "resizeMode",
        "contain",
      ),
    )
    style.putMap("inlineImage", JavaOnlyMap.of("size", 20.0))
    return StyleConfig(style, context, false, 0f)
  }

  @Test
  fun measureOnlyImageSpanSkipsBitmapDecodeAndPreservesBoxHeight() {
    val context = RuntimeEnvironment.getApplication()
    val file = writeTempPng("measure-only-fixed.png", 120, 80)
    val uri = "file://${file.absolutePath}"
    val style = imageStyleConfig(320.0)

    val span =
      ImageSpan(
        context = context,
        imageUrl = uri,
        styleConfig = style,
        isInline = false,
        altText = "Scene",
        measureOnly = true,
      )

    // Measure-only spans must not decode pixels into ImageCache on the ShadowNode measure thread.
    assertNull(ImageCache.getOriginal(uri))

    val fm = Paint.FontMetricsInt()
    span.chooseHeight(SpannableString("\uFFFC"), 0, 1, 0, 0, fm)
    assertEquals(style.imageStyle.height.toInt(), fm.descent - fm.ascent)
  }

  @Test
  fun decodeBoundsReadsDimensionsWithoutDecodingBitmapIntoCache() {
    val context = RuntimeEnvironment.getApplication()
    val file = writeTempPng("bounds-only.png", 160, 90)
    val uri = "file://${file.absolutePath}"

    val bounds = LocalImageLoader.decodeBounds(context, uri)
    assertEquals(160 to 90, bounds)
    assertNull(ImageCache.getOriginal(uri))
  }

  private fun awaitAsyncLocalImage(
    uri: String,
    maxDimension: Int? = null,
    timeoutMs: Long = 5_000,
  ): Bitmap? {
    val context = RuntimeEnvironment.getApplication()
    val latch = CountDownLatch(1)
    var decoded: Bitmap? = null

    LocalImageLoader.loadAsync(context, uri, maxDimension) { bitmap ->
      decoded = bitmap
      latch.countDown()
    }

    val deadline = System.currentTimeMillis() + timeoutMs
    while (latch.count > 0 && System.currentTimeMillis() < deadline) {
      Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
      latch.await(10, TimeUnit.MILLISECONDS)
    }
    assertTrue("Timed out waiting for async local image decode", latch.await(0, TimeUnit.MILLISECONDS))
    return decoded
  }

  @Test
  fun loadAsyncDecodesLocalImageOffThreadAndCachesOriginal() {
    val file = writeTempPng("async-decode.png", 64, 48)
    val uri = "file://${file.absolutePath}"

    val decoded = awaitAsyncLocalImage(uri)
    assertNotNull(decoded)
    assertEquals(64, decoded!!.width)
    assertEquals(48, decoded.height)
    assertNotNull(ImageCache.getOriginal(uri))
  }

  @Test
  fun loadAsyncWithMaxDimensionDoesNotPolluteOriginalImageCache() {
    val file = writeTempPng("async-inline-downscaled.png", 128, 128)
    val uri = "file://${file.absolutePath}"

    val decoded = awaitAsyncLocalImage(uri, maxDimension = 16)
    assertNotNull(decoded)
    assertTrue("Expected inline decode to be downsampled", decoded!!.width < 128)
    assertNull(
      "Downsampled inline bitmap must not be cached under the full-size original key",
      ImageCache.getOriginal(uri),
    )
  }
}
