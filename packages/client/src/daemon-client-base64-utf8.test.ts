import { afterEach, describe, expect, test, vi } from "vitest";
import { assertTransportFrameFits, decodeBase64ToBytes } from "./daemon-client-core.js";

function referenceDecodeBase64(base64: string): Uint8Array {
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function makeBinaryPayload(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    bytes[i] = (i * 31 + 17) & 0xff;
  }
  return bytes;
}

function expectBytesEqual(actual: Uint8Array, expected: Uint8Array): void {
  expect(actual.byteLength).toBe(expected.byteLength);
  for (let i = 0; i < actual.byteLength; i += 1) {
    if (actual[i] !== expected[i]) {
      expect(actual[i], `mismatch at byte ${i}`).toBe(expected[i]);
    }
  }
}

describe("decodeBase64ToBytes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("matches atob baseline across empty, small, padded, unpadded, whitespace, and large payloads", () => {
    const cases: string[] = [
      "",
      "YQ==",
      "YQ",
      "YWI=",
      "YWI",
      "YWJj",
      "aGVsbG8=",
      "aGVs\nbG8=\r\n",
      "  aGVs bG8=  ",
      Buffer.from(makeBinaryPayload(64 * 1024)).toString("base64"),
      Buffer.from(makeBinaryPayload(64 * 1024 + 1)).toString("base64"),
      Buffer.from(makeBinaryPayload(1024 * 1024)).toString("base64"),
    ];

    for (const sample of cases) {
      const expected = referenceDecodeBase64(sample);
      const actual = decodeBase64ToBytes(sample);
      expect(actual).toBeInstanceOf(Uint8Array);
      expect(actual.byteOffset).toBe(0);
      expect(actual.buffer.byteLength).toBe(actual.byteLength);
      expectBytesEqual(actual, expected);
    }
  });

  test("returns a fresh owned Uint8Array whose mutations do not leak", () => {
    const first = decodeBase64ToBytes("aGVsbG8=");
    first[0] = 0x00;
    const second = decodeBase64ToBytes("aGVsbG8=");
    expect(second[0]).toBe(0x68);
    expect(second.byteOffset).toBe(0);
    expect(second.buffer.byteLength).toBe(second.byteLength);
  });

  test("matches baseline when Buffer is unavailable (browser fallback)", () => {
    const payload64k = Buffer.from(makeBinaryPayload(64 * 1024)).toString("base64");
    const cases = ["", "YQ==", "aGVsbG8=", "aGVs\nbG8=\r\n", payload64k];
    const expectedList = cases.map((sample) => referenceDecodeBase64(sample));

    vi.stubGlobal("Buffer", undefined);

    for (let i = 0; i < cases.length; i += 1) {
      const actual = decodeBase64ToBytes(cases[i]!);
      expect(actual).toBeInstanceOf(Uint8Array);
      expectBytesEqual(actual, expectedList[i]!);
    }
  });
});

describe("assertTransportFrameFits", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const UTF8_SAMPLES = [
    "",
    "hello world",
    "a".repeat(256),
    "café naïve résumé — über",
    "日本語テスト 中文测试 한국어",
    "emoji 🚀🎉👨‍👩‍👧‍👦 and math ∑∫√π",
    `lone surrogates \uD800 mid \uDC00 end \uD800`,
    "mixed ASCII + café + 日本語 + 🚀\n".repeat(40),
  ];

  test("matches TextEncoder byte-length boundary checks with Buffer available", () => {
    const encoder = new TextEncoder();
    for (const sample of UTF8_SAMPLES) {
      const exactBytes = encoder.encode(sample).byteLength;
      expect(() => assertTransportFrameFits(sample, exactBytes)).not.toThrow();
      if (exactBytes > 0) {
        expect(() => assertTransportFrameFits(sample, exactBytes - 1)).toThrow(
          /Message is too large to send/,
        );
      }
    }
  });

  test("matches TextEncoder byte-length boundary checks when Buffer is unavailable (fallback)", () => {
    const encoder = new TextEncoder();
    const expectedSizes = UTF8_SAMPLES.map((sample) => encoder.encode(sample).byteLength);

    vi.stubGlobal("Buffer", undefined);

    for (let i = 0; i < UTF8_SAMPLES.length; i += 1) {
      const sample = UTF8_SAMPLES[i]!;
      const exactBytes = expectedSizes[i]!;
      expect(() => assertTransportFrameFits(sample, exactBytes)).not.toThrow();
      if (exactBytes > 0) {
        expect(() => assertTransportFrameFits(sample, exactBytes - 1)).toThrow(
          /Message is too large to send/,
        );
      }
    }
  });

  test("checks Uint8Array and ArrayBuffer frames against maxBytes", () => {
    const bytes = new Uint8Array(128);
    expect(() => assertTransportFrameFits(bytes, 128)).not.toThrow();
    expect(() => assertTransportFrameFits(bytes, 127)).toThrow(/Message is too large to send/);
    expect(() => assertTransportFrameFits(bytes.buffer, 128)).not.toThrow();
    expect(() => assertTransportFrameFits(bytes.buffer, 127)).toThrow(
      /Message is too large to send/,
    );
  });
});
