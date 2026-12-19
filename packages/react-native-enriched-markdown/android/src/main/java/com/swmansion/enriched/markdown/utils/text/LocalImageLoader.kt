package com.swmansion.enriched.markdown.utils.text

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import java.io.FileNotFoundException
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Loads markdown images from non-network sources (issue #377).
 *
 * React Native's asset system produces different URI shapes for the same
 * `require('./img.png')` depending on environment, and none of them are plain
 * file paths in a bundled app:
 * - Metro dev server: `http://host:8081/assets/...` (handled by [ImageDownloader])
 * - Release APK: a bare drawable resource name, e.g. `src_assets_logo`
 *   (RN's `AssetSourceResolver.resourceIdentifierWithoutScale`)
 * - Sideloaded JS bundle: `file:///.../drawable-xhdpi/src_assets_logo.png`
 * - expo-updates embedded assets: `file:///android_res/drawable/<name>.png`
 * - expo-asset downloads: percent-encoded `file://` paths in the cache dir
 *
 * Resolution mirrors RN core: `ImageSource.computeUri` treats a scheme-less
 * source as a resource name, and `ResourceDrawableIdHelper` normalizes names
 * by lowercasing, replacing `-` with `_`, and accepting numeric resource ids. The
 * `android_res`/`android_asset` and drawable/raw lookups follow expo-asset's
 * `ResourceAsset.kt`. `content://`, `asset://`, `res://` and `data:` URIs are
 * supported for parity with RN's Fresco pipeline. All decodes are downsampled
 * to screen width like the network path.
 */
object LocalImageLoader {
  private const val TAG = "LocalImageLoader"
  private const val ASSET_PATH_PREFIX = "/android_asset/"
  private const val RES_PATH_PREFIX = "/android_res/"
  private const val BASE64_MARKER = "base64,"

  private class InFlightRequest(
    val callbacks: MutableList<(Bitmap?) -> Unit>,
    val decoded: CountDownLatch = CountDownLatch(1),
  )

  private val mainHandler = Handler(Looper.getMainLooper())
  private val decodeExecutor = Executors.newFixedThreadPool(2)
  private val inFlight = HashMap<String, InFlightRequest>()

  internal fun awaitDecodeForTest(
    source: String,
    maxDimension: Int? = null,
    timeoutMs: Long = 5_000,
  ): Boolean {
    val requestKey = if (maxDimension == null) source else "$source#max=$maxDimension"
    val latch = synchronized(inFlight) { inFlight[requestKey]?.decoded } ?: return true
    return latch.await(timeoutMs, TimeUnit.MILLISECONDS)
  }

  /**
   * Decodes local image bounds only (`inJustDecodeBounds = true`) without allocating pixel memory.
   * Used during ShadowNode measurement for dynamic-height images (`maxHeight`).
   */
  fun decodeBounds(
    context: Context,
    source: String,
  ): Pair<Int, Int>? {
    return try {
      val uri = Uri.parse(source)
      val filePath =
        when (uri.scheme?.lowercase()) {
          null -> source.takeIf { it.startsWith('/') }
          "file" -> uri.path?.takeIf { !it.startsWith(ASSET_PATH_PREFIX) && !it.startsWith(RES_PATH_PREFIX) }
          else -> null
        } ?: return null
      val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(filePath, opts)
      if (opts.outWidth > 0 && opts.outHeight > 0) {
        opts.outWidth to opts.outHeight
      } else {
        null
      }
    } catch (e: Exception) {
      Log.w(TAG, "Failed to decode bounds for local image: $source", e)
      null
    }
  }

  /**
   * Loads a local image asynchronously on a bounded background pool, deduplicating concurrent
   * decodes for the same URI and posting the decoded bitmap back to the main thread.
   */
  fun loadAsync(
    context: Context,
    source: String,
    maxDimension: Int? = null,
    callback: (Bitmap?) -> Unit,
  ) {
    ImageCache.getOriginal(source)?.let { cached ->
      callback(cached)
      return
    }

    val requestKey = if (maxDimension == null) source else "$source#max=$maxDimension"
    val request =
      synchronized(inFlight) {
        val existing = inFlight[requestKey]
        if (existing != null) {
          existing.callbacks.add(callback)
          return
        }
        InFlightRequest(mutableListOf(callback)).also { inFlight[requestKey] = it }
      }

    val appContext = context.applicationContext ?: context
    decodeExecutor.execute {
      try {
        val bitmap = load(appContext, source, maxDimension)
        if (bitmap != null && maxDimension == null) {
          ImageCache.putOriginal(source, bitmap)
        }
        synchronized(inFlight) {
          val callbacks = inFlight.remove(requestKey)?.callbacks ?: return@execute
          mainHandler.post {
            callbacks.forEach { it(bitmap) }
          }
        }
      } finally {
        request.decoded.countDown()
      }
    }
  }

  fun load(
    context: Context,
    source: String,
    maxDimension: Int? = null,
  ): Bitmap? =
    try {
      val uri = Uri.parse(source)
      when (uri.scheme?.lowercase()) {
        null -> {
          if (source.startsWith('/')) {
            ImageDownloader.decodeFileDownsampled(context, source, maxDimension)
          } else {
            decodeResourceByName(context, source, maxDimension)
          }
        }

        "file" -> {
          loadFileUri(context, uri, maxDimension)
        }

        "asset" -> {
          decodeStream(context, maxDimension) { context.assets.open(schemelessPath(uri)) }
        }

        "content" -> {
          decodeStream(context, maxDimension) {
            context.contentResolver.openInputStream(uri) ?: throw FileNotFoundException(source)
          }
        }

        "res" -> {
          decodeResourceByName(context, schemelessPath(uri), maxDimension)
        }

        "data" -> {
          decodeDataUri(context, source, maxDimension)
        }

        else -> {
          Log.w(TAG, "Unsupported image URI scheme: $source")
          null
        }
      }
    } catch (_: OutOfMemoryError) {
      Log.e(TAG, "OOM loading local image: $source")
      null
    } catch (e: Exception) {
      Log.w(TAG, "Failed to load local image: $source", e)
      null
    }

  private fun loadFileUri(
    context: Context,
    uri: Uri,
    maxDimension: Int?,
  ): Bitmap? {
    val path = uri.path ?: return null
    return when {
      path.startsWith(ASSET_PATH_PREFIX) -> {
        decodeStream(context, maxDimension) { context.assets.open(path.removePrefix(ASSET_PATH_PREFIX)) }
      }

      path.startsWith(RES_PATH_PREFIX) -> {
        decodeAndroidRes(context, uri, maxDimension)
      }

      else -> {
        ImageDownloader.decodeFileDownsampled(context, path, maxDimension)
      }
    }
  }

  /**
   * Resolves `file:///android_res/<dir>[-qualifier]/<file>[.<ext>]` by stripping
   * density qualifiers and the file extension, then looking the resource up by name.
   */
  private fun decodeAndroidRes(
    context: Context,
    uri: Uri,
    maxDimension: Int?,
  ): Bitmap? {
    val segments = uri.pathSegments
    if (segments.size < 3) return null
    val directory = segments[1].substringBefore('-')
    val name = segments[2].substringBeforeLast('.')
    val resId = context.resources.getIdentifier(name, directory, context.packageName)
    if (resId == 0) {
      Log.w(TAG, "No $directory resource named: $name")
      return null
    }
    return decodeStream(context, maxDimension) { context.resources.openRawResource(resId) }
  }

  private fun decodeResourceByName(
    context: Context,
    name: String,
    maxDimension: Int?,
  ): Bitmap? {
    if (name.isEmpty()) return null
    val normalized = name.lowercase().replace('-', '_')
    val resId =
      normalized.toIntOrNull()
        ?: context.resources.getIdentifier(normalized, "drawable", context.packageName).takeIf { it != 0 }
        ?: context.resources.getIdentifier(normalized, "raw", context.packageName)
    if (resId == 0) {
      Log.w(TAG, "No drawable or raw resource named: $normalized")
      return null
    }
    return decodeStream(context, maxDimension) { context.resources.openRawResource(resId) }
  }

  private fun decodeDataUri(
    context: Context,
    source: String,
    maxDimension: Int?,
  ): Bitmap? {
    val marker = source.indexOf(BASE64_MARKER)
    if (marker == -1) return null
    val bytes = Base64.decode(source.substring(marker + BASE64_MARKER.length), Base64.DEFAULT)
    return ImageDownloader.decodeBytesDownsampled(context, bytes, maxDimension)
  }

  private inline fun decodeStream(
    context: Context,
    maxDimension: Int?,
    open: () -> InputStream,
  ): Bitmap? = open().use { ImageDownloader.decodeBytesDownsampled(context, it.readBytes(), maxDimension) }

  private fun schemelessPath(uri: Uri): String = (uri.host.orEmpty() + uri.path.orEmpty()).trimStart('/')
}
