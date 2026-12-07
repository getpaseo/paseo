// TextEncoder and a strict UTF-8 TextDecoder for the GPUI V8 runtime, which has
// neither. This module is imported before anything that reads them while it
// evaluates (the URL implementation does), so it must stay free of other
// web-global dependencies.
import { Buffer } from "buffer";
import { TextDecoder } from "expo/src/winter/TextDecoder";

class Utf8TextEncoder {
  get encoding() {
    return "utf-8";
  }

  encode(input = "") {
    // Buffer encodes lone surrogates as U+FFFD, as the Encoding Standard requires.
    return new Uint8Array(Buffer.from(String(input), "utf8"));
  }
}

if (typeof globalThis.TextEncoder === "undefined") globalThis.TextEncoder = Utf8TextEncoder;
// `fatal: true` must throw on malformed UTF-8; Buffer-based decoding cannot.
if (typeof globalThis.TextDecoder === "undefined") globalThis.TextDecoder = TextDecoder;
