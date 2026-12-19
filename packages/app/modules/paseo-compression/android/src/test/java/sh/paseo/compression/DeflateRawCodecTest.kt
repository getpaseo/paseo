package sh.paseo.compression

import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class DeflateRawCodecTest {
  @Test
  fun roundTripsUtf8AndBinaryPayloads() {
    val text = "Paseo cross-runtime deflate-raw vector 🌍 ".repeat(50)
    val raw = text.toByteArray(Charsets.UTF_8)
    val compressed = DeflateRawCodec.deflate(raw)
    assertTrue("Expected significant compression", compressed.size < raw.size / 4)

    val restored = DeflateRawCodec.inflate(compressed, raw.size)
    assertArrayEquals(raw, restored)
  }

  @Test
  fun decodesNodeZlibDeflateRawVector() {
    val expected = "Paseo cross-runtime deflate-raw vector 🌍 ".repeat(50).toByteArray(Charsets.UTF_8)
    val nodeCompressed = Base64.getDecoder().decode(
      "C0gsTs1XSC7KLy7WLSrNK8nMTVVISU3LSSxJ1S1KLFcoS00uyS9S+DC/p1chYFTtqNpRtaNqR9WOqh1VO6qWhmoB",
    )
    val decoded = DeflateRawCodec.inflate(nodeCompressed, expected.size)
    assertArrayEquals(expected, decoded)
  }

  @Test
  fun enforcesExactMaxOutputBytesAndBlocksDecompressionBombs() {
    // 10 MiB zero buffer compresses to ~10 KB
    val bombRaw = ByteArray(10 * 1024 * 1024)
    val bombCompressed = DeflateRawCodec.deflate(bombRaw, level = 9)
    assertTrue("Expected bomb to be tiny on wire", bombCompressed.size < 20 * 1024)

    val limit = 64 * 1024
    try {
      DeflateRawCodec.inflate(bombCompressed, limit)
      fail("Expected decompression bomb to be rejected")
    } catch (err: IllegalStateException) {
      assertEquals("Decompressed frame exceeded limit ($limit bytes)", err.message)
    }

    // Exact boundary must succeed while limit - 1 fails
    val exact = "exact-boundary-test-".repeat(100).toByteArray(Charsets.UTF_8)
    val exactCompressed = DeflateRawCodec.deflate(exact)
    assertArrayEquals(exact, DeflateRawCodec.inflate(exactCompressed, exact.size))
    try {
      DeflateRawCodec.inflate(exactCompressed, exact.size - 1)
      fail("Expected limit - 1 to fail")
    } catch (err: IllegalStateException) {
      assertTrue(err.message!!.contains("exceeded limit"))
    }
  }

  @Test
  fun rejectsEmptyCorruptAndTruncatedPayloads() {
    val cases = listOf(
      ByteArray(0),
      byteArrayOf(0xff.toByte(), 0xff.toByte(), 0xff.toByte(), 0xff.toByte()),
      DeflateRawCodec.deflate("hello world ".repeat(100).toByteArray()).copyOf(10),
    )
    for (bad in cases) {
      try {
        DeflateRawCodec.inflate(bad, 64 * 1024)
        fail("Expected malformed payload to throw")
      } catch (_: IllegalArgumentException) {
        // expected
      }
    }
  }
}
