// Web-platform globals that Paseo's shared code reads (pairing links, relay
// endpoints) and the GPUI V8 runtime lacks or stubs. Hermes apps get the same
// URL from Expo's winter runtime, which GPUI does not load; take its
// self-contained modules directly rather than its fetch and native-module
// installers. Needs the globals from ./text-encoding installed first.
import { Buffer } from "buffer";
import { DOMException } from "expo/src/winter/DOMException";
import { URL, URLSearchParams } from "expo/src/winter/url";

const ASCII_WHITESPACE = /[\t\n\f\r ]/g;
const BASE64_ALPHABET = /^[A-Za-z0-9+/]*$/;

// WHATWG forgiving-base64 decode: whitespace is ignored, padding is optional,
// and the result is a binary string with one character per byte.
function atob(data) {
  const input = String(data).replace(ASCII_WHITESPACE, "");
  const unpadded = input.length % 4 === 0 ? input.replace(/==?$/, "") : input;
  if (unpadded.length % 4 === 1 || !BASE64_ALPHABET.test(unpadded)) {
    throw new DOMException(
      "The string to be decoded is not correctly encoded.",
      "InvalidCharacterError",
    );
  }
  return Buffer.from(unpadded, "base64").toString("latin1");
}

function btoa(data) {
  const input = String(data);
  for (let index = 0; index < input.length; index++) {
    if (input.charCodeAt(index) > 0xff) {
      throw new DOMException(
        "The string to be encoded contains characters outside of Latin1.",
        "InvalidCharacterError",
      );
    }
  }
  return Buffer.from(input, "latin1").toString("base64");
}

// GPUI V8 has no streams. The highlight engine's tokenizer class extends
// TransformStream as soon as it is imported, but Paseo only drives it
// synchronously, so a base class is enough. Using it as a stream fails loudly.
class UnavailableTransformStream {
  get readable() {
    throw new Error("GPUI has no TransformStream");
  }

  get writable() {
    throw new Error("GPUI has no TransformStream");
  }
}

function installIfMissing(name, value) {
  if (typeof globalThis[name] === "undefined") globalThis[name] = value;
}

installIfMissing("DOMException", DOMException);
installIfMissing("atob", atob);
installIfMissing("btoa", btoa);
installIfMissing("TransformStream", UnavailableTransformStream);
// React Native's own URL is a stub (empty `hostname`, unimplemented
// `searchParams`), so it is replaced rather than kept.
globalThis.URL = URL;
globalThis.URLSearchParams = URLSearchParams;
