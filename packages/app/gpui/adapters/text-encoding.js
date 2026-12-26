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

  // `read` counts UTF-16 units and `written` counts bytes. A destination that is
  // too small gets whole code points only.
  encodeInto(source, destination) {
    const text = String(source);
    const bytes = this.encode(text);
    if (bytes.length <= destination.length) {
      destination.set(bytes);
      return { read: text.length, written: bytes.length };
    }
    let written = destination.length;
    while (written > 0 && (bytes[written] & 0xc0) === 0x80) written--;
    destination.set(bytes.subarray(0, written));
    return { read: Buffer.from(bytes.subarray(0, written)).toString("utf8").length, written };
  }
}

if (typeof globalThis.TextEncoder === "undefined") globalThis.TextEncoder = Utf8TextEncoder;
// `fatal: true` must throw on malformed UTF-8; Buffer-based decoding cannot.
if (typeof globalThis.TextDecoder === "undefined") globalThis.TextDecoder = TextDecoder;
