package sh.paseo.compression

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PaseoCompressionModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PaseoCompression")

    AsyncFunction("deflateRaw") { input: ByteArray, level: Int? ->
      DeflateRawCodec.deflate(input, level ?: DeflateRawCodec.DEFAULT_LEVEL)
    }

    AsyncFunction("inflateRaw") { input: ByteArray, maxOutputBytes: Int ->
      DeflateRawCodec.inflate(input, maxOutputBytes)
    }
  }
}
