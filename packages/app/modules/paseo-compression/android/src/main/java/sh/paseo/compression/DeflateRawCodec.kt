package sh.paseo.compression

import java.io.ByteArrayOutputStream
import java.util.zip.DataFormatException
import java.util.zip.Deflater
import java.util.zip.Inflater

/**
 * Stateless RFC 1951 deflate-raw codec backed by Android's OS-bundled native libz
 * (`java.util.zip.Deflater`/`Inflater` with `nowrap = true`).
 */
object DeflateRawCodec {
  private const val CHUNK_SIZE = 16 * 1024
  const val DEFAULT_LEVEL = 4

  fun deflate(input: ByteArray, level: Int = DEFAULT_LEVEL): ByteArray {
    val clampedLevel = level.coerceIn(Deflater.BEST_SPEED, Deflater.BEST_COMPRESSION)
    val deflater = Deflater(clampedLevel, /* nowrap = */ true)
    try {
      deflater.setInput(input)
      deflater.finish()
      val out = ByteArrayOutputStream(maxOf(64, input.size / 2))
      val buffer = ByteArray(CHUNK_SIZE)
      while (!deflater.finished()) {
        val written = deflater.deflate(buffer)
        if (written > 0) {
          out.write(buffer, 0, written)
        } else if (deflater.needsInput()) {
          break
        }
      }
      return out.toByteArray()
    } finally {
      deflater.end()
    }
  }

  fun inflate(input: ByteArray, maxOutputBytes: Int): ByteArray {
    if (input.isEmpty()) {
      throw IllegalArgumentException("Empty deflate-raw payload")
    }
    if (maxOutputBytes < 0) {
      throw IllegalArgumentException("Invalid maxOutputBytes limit")
    }
    val inflater = Inflater(/* nowrap = */ true)
    try {
      // Java's Inflater(nowrap=true) Javadoc requires one trailing dummy byte for native libz.
      val padded = ByteArray(input.size + 1)
      input.copyInto(padded)
      inflater.setInput(padded)

      val out = ByteArrayOutputStream(minOf(maxOutputBytes, maxOf(1024, input.size * 2)))
      val buffer = ByteArray(CHUNK_SIZE)
      var total = 0

      while (!inflater.finished()) {
        val remaining = maxOutputBytes - total
        // Probe at least 1 byte when remaining == 0 to distinguish exact-fit end from overflow.
        val stepLimit = if (remaining >= buffer.size) buffer.size else remaining + 1
        val produced = try {
          inflater.inflate(buffer, 0, stepLimit)
        } catch (err: DataFormatException) {
          throw IllegalArgumentException("Invalid deflate-raw payload", err)
        }

        if (produced > 0) {
          if (total + produced > maxOutputBytes) {
            throw IllegalStateException("Decompressed frame exceeded limit ($maxOutputBytes bytes)")
          }
          out.write(buffer, 0, produced)
          total += produced
        } else if (!inflater.finished()) {
          if (inflater.needsDictionary() || inflater.needsInput()) {
            throw IllegalArgumentException("Truncated or invalid deflate-raw payload")
          }
        }
      }
      return out.toByteArray()
    } finally {
      inflater.end()
    }
  }
}
