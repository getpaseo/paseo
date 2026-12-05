import { describe, expect, it } from "vitest";
import { toNfc } from "./nfc.js";

describe("toNfc", () => {
  it("returns text that is already composed unchanged, with identity spans", () => {
    const text = "バージョン.ts";
    const nfc = toNfc(text);
    expect(nfc.value).toBe(text);
    expect(nfc.originalSpan(2, 4)).toEqual({ start: 2, end: 4 });
  });

  it("composes decomposed kana and Hangul and maps spans back to the decomposed text", () => {
    const text = "バージョン한글".normalize("NFD");
    const nfc = toNfc(text);
    expect(nfc.value).toBe("バージョン한글");

    // バ is two code units decomposed, so ー (NFC index 1) starts at original index 2.
    expect(nfc.originalSpan(1, 2)).toEqual({ start: 2, end: 3 });
    // 한 is three jamo, 글 is three jamo.
    const hangul = nfc.value.indexOf("한");
    const hangulStart = text.indexOf("ᄒ");
    expect(nfc.originalSpan(hangul, hangul + 2)).toEqual({
      start: hangulStart,
      end: hangulStart + 6,
    });
  });

  it("widens a span to whole characters when it ends inside a composed one", () => {
    const text = "가".normalize("NFD");
    expect(toNfc(text).originalSpan(0, 1)).toEqual({ start: 0, end: 2 });
  });

  it("composes a multi-mark sequence exactly as String.normalize does", () => {
    // Cedilla alone does not compose with `a`; only the cedilla-then-acute sequence is canonical.
    for (const text of [
      "a\u0327\u0301",
      "xa\u0327\u0301y",
      "e\u0301\u0323",
      "\u1100\u1161\u11A8a",
    ]) {
      const nfc = toNfc(text);
      expect(nfc.value).toBe(text.normalize("NFC"));
      expect(nfc.originalSpan(0, nfc.value.length)).toEqual({ start: 0, end: text.length });
    }
    const text = "xa\u0327\u0301y";
    const nfc = toNfc(text);
    expect(nfc.originalSpan(1, 2)).toEqual({ start: 1, end: 4 });
    expect(nfc.originalSpan(nfc.value.length - 1, nfc.value.length)).toEqual({ start: 4, end: 5 });
  });
});
