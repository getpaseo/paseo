import { describe, expect, it } from "vitest";
import { decodeUtf8 } from "./decode-utf8";

function decodesLikeTextDecoder(bytes: Uint8Array) {
  expect(decodeUtf8(bytes)).toBe(new TextDecoder().decode(bytes));
}

describe("decodeUtf8", () => {
  it("decodes ASCII, multibyte characters and emoji identically to new TextDecoder()", () => {
    const text = "const café = '中文 🙂 %20 100%';\n".repeat(400);
    const encoded = new TextEncoder().encode(text);
    decodesLikeTextDecoder(encoded);
    expect(decodeUtf8(encoded)).toBe(text);
  });

  it("drops a leading byte order mark across repeated calls", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
    expect(decodeUtf8(bytes)).toBe("hi");
    expect(decodeUtf8(bytes)).toBe("hi");
  });

  it("replaces malformed sequences and resets state cleanly between calls", () => {
    const malformed = new Uint8Array([0x61, 0xff, 0x62, 0xe4, 0xb8]);
    decodesLikeTextDecoder(malformed);
    expect(decodeUtf8(new TextEncoder().encode("clean after error"))).toBe("clean after error");
    decodesLikeTextDecoder(malformed);
  });

  it("decodes empty arrays and sliced subarrays with non-zero byteOffset", () => {
    expect(decodeUtf8(new Uint8Array())).toBe("");
    const full = new TextEncoder().encode("prefix-hello café 🚀-suffix");
    const slice = full.subarray(7, full.byteLength - 7);
    expect(decodeUtf8(slice)).toBe("hello café 🚀");
  });
});
