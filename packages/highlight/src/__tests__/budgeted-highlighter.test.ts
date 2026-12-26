import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HIGHLIGHT_MAX_SOURCE_BYTES,
  exceedsSourceBudget,
  highlightCodeWithBudget,
  utf8ExceedsBudget,
} from "../budgeted-highlighter.js";

function referenceExceedsBudget(code: string, maxBytes: number): boolean {
  if (code.length > maxBytes) return true;
  let bytes = 0;
  for (const char of code) {
    const point = char.codePointAt(0)!;
    if (point < 0x80) bytes++;
    else if (point < 0x800) bytes += 2;
    else if (point < 0x10000) bytes += 3;
    else bytes += 4;
    if (bytes > maxBytes) return true;
  }
  return false;
}

describe("exceedsSourceBudget", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const boundaryCases: Array<{ name: string; code: string; expected: boolean }> = [
    { name: "empty string", code: "", expected: false },
    { name: "small ASCII below length*3 fast path", code: "a".repeat(50_000), expected: false },
    {
      name: "ASCII at exact length*3 fast-path boundary (256 KiB)",
      code: "a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3),
      expected: false,
    },
    {
      name: "ASCII in middle range (512 KiB)",
      code: "a".repeat(512 * 1024),
      expected: false,
    },
    {
      name: "ASCII at exact HIGHLIGHT_MAX_SOURCE_BYTES",
      code: "a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES),
      expected: false,
    },
    {
      name: "ASCII at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: "a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES + 1),
      expected: true,
    },
    {
      name: "2-byte BMP at exact HIGHLIGHT_MAX_SOURCE_BYTES",
      code: "é".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 2),
      expected: false,
    },
    {
      name: "2-byte BMP at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: `${"é".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 2)}a`,
      expected: true,
    },
    {
      name: "2-byte BMP at HIGHLIGHT_MAX_SOURCE_BYTES + 2",
      code: "é".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 2 + 1),
      expected: true,
    },
    {
      name: "3-byte BMP at exact HIGHLIGHT_MAX_SOURCE_BYTES (fast-path boundary)",
      code: "漢".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3),
      expected: false,
    },
    {
      name: "3-byte BMP at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: `${"漢".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3)}a`,
      expected: true,
    },
    {
      name: "3-byte BMP at HIGHLIGHT_MAX_SOURCE_BYTES + 3",
      code: "漢".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3 + 1),
      expected: true,
    },
    {
      name: "4-byte emoji surrogate pairs at exact HIGHLIGHT_MAX_SOURCE_BYTES",
      code: "😀".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 4),
      expected: false,
    },
    {
      name: "4-byte emoji surrogate pairs at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: `${"😀".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 4)}a`,
      expected: true,
    },
    {
      name: "4-byte emoji surrogate pairs at HIGHLIGHT_MAX_SOURCE_BYTES + 4",
      code: "😀".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 4 + 1),
      expected: true,
    },
    {
      name: "lone high surrogates at exact HIGHLIGHT_MAX_SOURCE_BYTES",
      code: "\uD800".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3),
      expected: false,
    },
    {
      name: "lone high surrogates at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: `${"\uD800".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3)}a`,
      expected: true,
    },
    {
      name: "lone low surrogates at exact HIGHLIGHT_MAX_SOURCE_BYTES",
      code: "\uDC00".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3),
      expected: false,
    },
    {
      name: "lone low surrogates at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: `${"\uDC00".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 3)}a`,
      expected: true,
    },
    {
      name: "separated reversed lone surrogates (8 bytes each) at exact HIGHLIGHT_MAX_SOURCE_BYTES",
      code: "\uDC00a\uD800b".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 8),
      expected: false,
    },
    {
      name: "separated reversed lone surrogates (8 bytes each) at HIGHLIGHT_MAX_SOURCE_BYTES + 1",
      code: `${"\uDC00a\uD800b".repeat(HIGHLIGHT_MAX_SOURCE_BYTES / 8)}a`,
      expected: true,
    },
    {
      name: "mixed ASCII + lone high surrogate + valid surrogate pair at exact boundary",
      // 393212 ASCII (393212 B) + 98304 * 4 (393216 B) = 786428 B, + "\uD800" (3 B) + "a" (1 B) = 786432 B
      code: `${"a".repeat(393_212)}${"😀".repeat(98_304)}\uD800a`,
      expected: false,
    },
    {
      name: "mixed ASCII + lone high surrogate + valid surrogate pair at boundary + 1",
      code: `${"a".repeat(393_212)}${"😀".repeat(98_304)}\uD800ab`,
      expected: true,
    },
  ];

  it.each(boundaryCases)("$name", ({ code, expected }) => {
    expect(Buffer.byteLength(code, "utf8") > HIGHLIGHT_MAX_SOURCE_BYTES).toBe(expected);
    expect(referenceExceedsBudget(code, HIGHLIGHT_MAX_SOURCE_BYTES)).toBe(expected);
    expect(exceedsSourceBudget(code)).toBe(expected);
    expect(utf8ExceedsBudget(code, HIGHLIGHT_MAX_SOURCE_BYTES)).toBe(expected);
  });

  it("matches reference across tricky surrogate and BMP boundary code points with custom limits", () => {
    const samples = [
      "",
      "\u0000\u007F", // 1-byte boundaries
      "\u0080\u07FF", // 2-byte boundaries
      "\u0800\uD7FF\uE000\uFFFF", // 3-byte BMP boundaries
      "\uD800\uDC00\uDBFF\uDFFF", // valid surrogate pair boundaries (U+10000, U+10FFFF)
      "\uD800", // lone high at end
      "\uDBFF", // lone high max at end
      "\uDC00", // lone low at end
      "\uDFFF", // lone low max at end
      "\uD800a", // lone high followed by ASCII
      "\uD800\uD800\uDC00", // lone high followed by valid surrogate pair (3 + 4 = 7 bytes)
      "\uDC00\uD800", // reversed surrogate pair (3 + 3 = 6 bytes)
      "aé漢😀\uD800\uDC00\uD800a\uDC00",
    ];

    for (const sample of samples) {
      const exactBytes = Buffer.byteLength(sample, "utf8");
      for (const limit of [0, Math.max(0, exactBytes - 1), exactBytes, exactBytes + 1]) {
        const expected = exactBytes > limit;
        expect(referenceExceedsBudget(sample, limit)).toBe(expected);
        expect(exceedsSourceBudget(sample, limit)).toBe(expected);
        expect(utf8ExceedsBudget(sample, limit)).toBe(expected);
      }
    }
  });

  it("uses the zero-allocation charCodeAt fallback when Buffer is unavailable", () => {
    vi.stubGlobal("Buffer", undefined);
    expect(typeof Buffer).toBe("undefined");

    const atLimit = `${"a".repeat(393_212)}${"😀".repeat(98_304)}\uD800a`;
    const overLimit = `${"a".repeat(393_212)}${"😀".repeat(98_304)}\uD800ab`;
    expect(exceedsSourceBudget(atLimit)).toBe(false);
    expect(exceedsSourceBudget(overLimit)).toBe(true);
    expect(exceedsSourceBudget("a".repeat(50_000))).toBe(false);
    expect(exceedsSourceBudget("a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES + 1))).toBe(true);
  });

  it("accepts exact HIGHLIGHT_MAX_SOURCE_BYTES and rejects +1 in highlightCodeWithBudget", async () => {
    const atLimit = "a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES);
    const overLimit = "a".repeat(HIGHLIGHT_MAX_SOURCE_BYTES + 1);

    const accepted = await highlightCodeWithBudget(atLimit, "plain.txt", {
      yieldToEventLoop: setImmediate,
    });
    expect(accepted).not.toBeNull();
    expect(accepted).toEqual([[{ text: atLimit, style: null }]]);

    const rejected = await highlightCodeWithBudget(overLimit, "plain.txt", {
      yieldToEventLoop: setImmediate,
    });
    expect(rejected).toBeNull();
  });
});
