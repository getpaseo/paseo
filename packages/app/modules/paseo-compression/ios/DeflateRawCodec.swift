import Compression
import Foundation

enum PaseoCompressionError: LocalizedError {
  case emptyInput
  case invalidLimit
  case initFailed
  case invalidStream
  case outputLimitExceeded(Int)

  var errorDescription: String? {
    switch self {
    case .emptyInput:
      return "Empty deflate-raw payload"
    case .invalidLimit:
      return "Invalid maxOutputBytes limit"
    case .initFailed:
      return "Failed to initialize Compression stream"
    case .invalidStream:
      return "Invalid or truncated deflate-raw payload"
    case .outputLimitExceeded(let limit):
      return "Decompressed frame exceeded limit (\(limit) bytes)"
    }
  }
}

/// Stateless RFC 1951 deflate-raw codec backed by Apple's OS Compression.framework (COMPRESSION_ZLIB).
enum DeflateRawCodec {
  private static let chunkSize = 16 * 1024

  static func deflate(_ input: Data) throws -> Data {
    let streamPtr = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
    defer { streamPtr.deallocate() }

    guard compression_stream_init(streamPtr, COMPRESSION_STREAM_ENCODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
      throw PaseoCompressionError.initFailed
    }
    defer { compression_stream_destroy(streamPtr) }

    let dstBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { dstBuffer.deallocate() }

    var output = Data()
    output.reserveCapacity(max(64, input.count / 2))

    try input.withUnsafeBytes { rawInput in
      var emptyByte: UInt8 = 0
      let srcBase = rawInput.bindMemory(to: UInt8.self).baseAddress
      if let srcBase {
        streamPtr.pointee.src_ptr = srcBase
      } else {
        streamPtr.pointee.src_ptr = withUnsafePointer(to: &emptyByte) { $0 }
      }
      streamPtr.pointee.src_size = input.count

      while true {
        streamPtr.pointee.dst_ptr = dstBuffer
        streamPtr.pointee.dst_size = chunkSize
        let status = compression_stream_process(streamPtr, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
        let produced = chunkSize - streamPtr.pointee.dst_size
        if produced > 0 {
          output.append(dstBuffer, count: produced)
        }
        switch status {
        case COMPRESSION_STATUS_OK:
          continue
        case COMPRESSION_STATUS_END:
          return
        default:
          throw PaseoCompressionError.invalidStream
        }
      }
    }

    return output
  }

  static func inflate(_ input: Data, maxOutputBytes: Int) throws -> Data {
    guard !input.isEmpty else {
      throw PaseoCompressionError.emptyInput
    }
    guard maxOutputBytes >= 0 else {
      throw PaseoCompressionError.invalidLimit
    }

    let streamPtr = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
    defer { streamPtr.deallocate() }

    guard compression_stream_init(streamPtr, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
      throw PaseoCompressionError.initFailed
    }
    defer { compression_stream_destroy(streamPtr) }

    let dstBuffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
    defer { dstBuffer.deallocate() }

    var output = Data()
    output.reserveCapacity(min(maxOutputBytes, max(1024, input.count * 2)))

    try input.withUnsafeBytes { rawInput in
      guard let srcBase = rawInput.bindMemory(to: UInt8.self).baseAddress else {
        throw PaseoCompressionError.emptyInput
      }
      streamPtr.pointee.src_ptr = srcBase
      streamPtr.pointee.src_size = input.count

      while true {
        let remaining = maxOutputBytes - output.count
        // Always probe at least 1 byte past remaining == 0 to distinguish exact-fit END from overflow.
        let stepLimit = remaining >= chunkSize ? chunkSize : remaining + 1
        streamPtr.pointee.dst_ptr = dstBuffer
        streamPtr.pointee.dst_size = stepLimit

        let status = compression_stream_process(streamPtr, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
        let produced = stepLimit - streamPtr.pointee.dst_size

        if produced > 0 {
          if output.count + produced > maxOutputBytes {
            throw PaseoCompressionError.outputLimitExceeded(maxOutputBytes)
          }
          output.append(dstBuffer, count: produced)
        }

        switch status {
        case COMPRESSION_STATUS_OK:
          if produced == 0 && streamPtr.pointee.src_size == 0 {
            throw PaseoCompressionError.invalidStream
          }
        case COMPRESSION_STATUS_END:
          return
        default:
          throw PaseoCompressionError.invalidStream
        }
      }
    }

    return output
  }
}
