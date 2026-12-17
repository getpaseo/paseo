import Foundation
import XCTest
#if canImport(PaseoCompression)
@testable import PaseoCompression
#endif

final class DeflateRawCodecTests: XCTestCase {
  func testRoundTripsUtf8AndMultiChunkPayloads() throws {
    let text = String(repeating: "Paseo cross-runtime deflate-raw vector 🌍 ", count: 50)
    let raw = Data(text.utf8)
    let compressed = try DeflateRawCodec.deflate(raw)
    XCTAssertLessThan(compressed.count, raw.count / 4)

    let restored = try DeflateRawCodec.inflate(compressed, maxOutputBytes: raw.count)
    XCTAssertEqual(restored, raw)

    // Multi-chunk (> 16 KiB chunkSize) binary payload
    var large = Data(count: 64 * 1024)
    large.withUnsafeMutableBytes { buf in
      let bytes = buf.bindMemory(to: UInt8.self)
      for i in 0..<bytes.count {
        bytes[i] = UInt8((i * 31) % 64)
      }
    }
    let largeCompressed = try DeflateRawCodec.deflate(large)
    let largeRestored = try DeflateRawCodec.inflate(largeCompressed, maxOutputBytes: large.count)
    XCTAssertEqual(largeRestored, large)
  }

  func testDecodesNodeZlibDeflateRawVector() throws {
    let expected = Data(
      String(repeating: "Paseo cross-runtime deflate-raw vector 🌍 ", count: 50).utf8
    )
    let nodeCompressed = try XCTUnwrap(
      Data(
        base64Encoded:
          "C0gsTs1XSC7KLy7WLSrNK8nMTVVISU3LSSxJ1S1KLFcoS00uyS9S+DC/p1chYFTtqNpRtaNqR9WOqh1VO6qWhmoB"
      )
    )
    let decoded = try DeflateRawCodec.inflate(nodeCompressed, maxOutputBytes: expected.count)
    XCTAssertEqual(decoded, expected)
  }

  func testEnforcesExactMaxOutputBytesAndBlocksDecompressionBombs() throws {
    // 10 MiB zero buffer compresses to ~10 KiB
    let bombRaw = Data(count: 10 * 1024 * 1024)
    let bombCompressed = try DeflateRawCodec.deflate(bombRaw)
    XCTAssertLessThan(bombCompressed.count, 20 * 1024)

    let limit = 64 * 1024
    XCTAssertThrowsError(try DeflateRawCodec.inflate(bombCompressed, maxOutputBytes: limit)) { error in
      guard case PaseoCompressionError.outputLimitExceeded(let reportedLimit) = error else {
        return XCTFail("Expected outputLimitExceeded, got \(error)")
      }
      XCTAssertEqual(reportedLimit, limit)
    }

    // Exact chunk-boundary (16 KiB) succeeds while limit - 1 fails
    let exactChunk = Data(repeating: 0x41, count: 16 * 1024)
    let exactChunkCompressed = try DeflateRawCodec.deflate(exactChunk)
    XCTAssertEqual(
      try DeflateRawCodec.inflate(exactChunkCompressed, maxOutputBytes: exactChunk.count),
      exactChunk
    )
    XCTAssertThrowsError(
      try DeflateRawCodec.inflate(exactChunkCompressed, maxOutputBytes: exactChunk.count - 1)
    ) { error in
      guard case PaseoCompressionError.outputLimitExceeded = error else {
        return XCTFail("Expected outputLimitExceeded, got \(error)")
      }
    }
  }

  func testRejectsEmptyCorruptAndTruncatedPayloads() throws {
    XCTAssertThrowsError(try DeflateRawCodec.inflate(Data(), maxOutputBytes: 64 * 1024)) { error in
      guard case PaseoCompressionError.emptyInput = error else {
        return XCTFail("Expected emptyInput, got \(error)")
      }
    }

    let corrupt = Data([0xff, 0xff, 0xff, 0xff])
    XCTAssertThrowsError(try DeflateRawCodec.inflate(corrupt, maxOutputBytes: 64 * 1024))

    let valid = try DeflateRawCodec.deflate(Data(String(repeating: "hello world ", count: 100).utf8))
    let truncated = valid.prefix(10)
    XCTAssertThrowsError(try DeflateRawCodec.inflate(truncated, maxOutputBytes: 64 * 1024))
  }
}
