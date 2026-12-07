import ExpoModulesCore
import Foundation

public final class PaseoCompressionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PaseoCompression")

    AsyncFunction("deflateRaw") { (input: Data, _: Int?) throws -> Data in
      try DeflateRawCodec.deflate(input)
    }

    AsyncFunction("inflateRaw") { (input: Data, maxOutputBytes: Int) throws -> Data in
      try DeflateRawCodec.inflate(input, maxOutputBytes: maxOutputBytes)
    }
  }
}
