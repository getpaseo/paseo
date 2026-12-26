import { afterEach, describe, expect, test, vi } from "vitest";
import { decodeMessageData, encodeUtf8String } from "./daemon-client-transport-utils.js";

const SAMPLE_STRINGS = [
  "",
  "hello world",
  JSON.stringify({
    type: "agent_stream",
    sessionId: "sess_123456",
    text: "ASCII payload with symbols !@#$%^&*()_+-=[]{}|;':\",./<>?",
    seq: 42,
  }),
  "café naïve résumé — über",
  "日本語テスト 中文测试 한국어",
  "emoji 🚀🎉👨‍👩‍👧‍👦 and math ∑∫√π",
  'mixed ASCII + café + 日本語 + 🚀\nline2\t"quoted"',
];

function makePaddedView(text: string, prefixBytes = 5, suffixBytes = 7) {
  const encoded = Buffer.from(text, "utf8");
  const backing = new Uint8Array(prefixBytes + encoded.byteLength + suffixBytes);
  // Fill surrounding bytes with non-UTF-8 / ASCII sentinels to catch byteOffset/byteLength bugs.
  backing.fill(0x58); // 'X'
  backing.set(encoded, prefixBytes);
  return {
    backing,
    byteOffset: prefixBytes,
    byteLength: encoded.byteLength,
    uint8Slice: backing.subarray(prefixBytes, prefixBytes + encoded.byteLength),
    bufferSlice: Buffer.from(backing.buffer).subarray(
      prefixBytes,
      prefixBytes + encoded.byteLength,
    ),
    dataViewSlice: new DataView(backing.buffer, prefixBytes, encoded.byteLength),
    arrayBuffer: backing.buffer.slice(prefixBytes, prefixBytes + encoded.byteLength),
  };
}

describe("daemon-client-transport-utils", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("decodeMessageData", () => {
    test("handles null, undefined, strings, and non-binary objects", () => {
      expect(decodeMessageData(null)).toBeNull();
      expect(decodeMessageData(undefined)).toBeNull();
      for (const sample of SAMPLE_STRINGS) {
        expect(decodeMessageData(sample)).toBe(sample);
      }
      expect(decodeMessageData(12345)).toBe("12345");
      expect(decodeMessageData({ toString: () => "custom-string" })).toBe("custom-string");
      expect(decodeMessageData(Object.create(null))).toBeNull();
    });

    test("decodes Buffer, Uint8Array, ArrayBuffer, DataView, and sliced views identically", () => {
      for (const sample of SAMPLE_STRINGS) {
        const padded = makePaddedView(sample, 5, 7);
        const fullBuffer = Buffer.from(sample, "utf8");
        const fullUint8 = new Uint8Array(
          fullBuffer.buffer.slice(
            fullBuffer.byteOffset,
            fullBuffer.byteOffset + fullBuffer.byteLength,
          ),
        );
        const fullDataView = new DataView(padded.arrayBuffer);

        expect(decodeMessageData(fullBuffer)).toBe(sample);
        expect(decodeMessageData(padded.bufferSlice)).toBe(sample);
        expect(decodeMessageData(fullUint8)).toBe(sample);
        expect(decodeMessageData(padded.uint8Slice)).toBe(sample);
        expect(decodeMessageData(padded.arrayBuffer)).toBe(sample);
        expect(decodeMessageData(fullDataView)).toBe(sample);
        expect(decodeMessageData(padded.dataViewSlice)).toBe(sample);
      }
    });

    test("decodes non-Uint8Array TypedArray views with non-zero byteOffset", () => {
      // Even byte length ASCII string so Uint16Array aligns cleanly on a 2-byte offset.
      const sample = "abcd1234";
      const padded = makePaddedView(sample, 4, 6);
      const u16View = new Uint16Array(
        padded.backing.buffer,
        padded.byteOffset,
        padded.byteLength / 2,
      );
      expect(decodeMessageData(u16View)).toBe(sample);
    });

    test("decodes identically in browser fallback when Buffer is undefined", () => {
      const prepared: Array<{
        sample: string;
        padded: ReturnType<typeof makePaddedView>;
        fullUint8: Uint8Array;
      }> = [];
      for (const sample of SAMPLE_STRINGS) {
        prepared.push({
          sample,
          padded: makePaddedView(sample, 5, 7),
          fullUint8: new TextEncoder().encode(sample),
        });
      }
      const u16Sample = "abcd1234";
      const u16Padded = makePaddedView(u16Sample, 4, 6);
      const u16View = new Uint16Array(
        u16Padded.backing.buffer,
        u16Padded.byteOffset,
        u16Padded.byteLength / 2,
      );

      vi.stubGlobal("Buffer", undefined);

      for (const { sample, padded, fullUint8 } of prepared) {
        expect(decodeMessageData(fullUint8)).toBe(sample);
        expect(decodeMessageData(padded.uint8Slice)).toBe(sample);
        expect(decodeMessageData(padded.arrayBuffer)).toBe(sample);
        expect(decodeMessageData(padded.dataViewSlice)).toBe(sample);
      }
      expect(decodeMessageData(u16View)).toBe(u16Sample);
    });

    test("reused TextDecoder resets state cleanly across repeated BOM-prefixed inputs", () => {
      const bomPayload = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]); // BOM + "hi"
      const expected = new TextDecoder().decode(bomPayload);

      vi.stubGlobal("Buffer", undefined);

      expect(decodeMessageData(bomPayload)).toBe(expected);
      expect(decodeMessageData(bomPayload)).toBe(expected);
      expect(decodeMessageData(bomPayload.buffer)).toBe(expected);
    });

    test("falls back to toString when both Buffer and TextDecoder are undefined", () => {
      const bytes = new Uint8Array([65, 66, 67]);
      vi.stubGlobal("Buffer", undefined);
      vi.stubGlobal("TextDecoder", undefined);

      expect(decodeMessageData(bytes)).toBe("65,66,67");
    });
  });

  describe("encodeUtf8String", () => {
    test("encodes ASCII and multi-byte UTF-8 identically to TextEncoder and Buffer", () => {
      const referenceEncoder = new TextEncoder();
      for (const sample of SAMPLE_STRINGS) {
        const actual = encodeUtf8String(sample);
        const expected = referenceEncoder.encode(sample);
        expect(actual).toBeInstanceOf(Uint8Array);
        expect(Array.from(actual)).toEqual(Array.from(expected));
        expect(Array.from(actual)).toEqual(Array.from(Buffer.from(sample, "utf8")));
      }
    });

    test("returns fresh Uint8Array buffers on repeated calls", () => {
      const first = encodeUtf8String("hello");
      first[0] = 0x00;
      const second = encodeUtf8String("hello");
      expect(Array.from(second)).toEqual([0x68, 0x65, 0x6c, 0x6c, 0x6f]);
    });

    test("falls back to Buffer when TextEncoder is undefined", () => {
      const expectedBySample: number[][] = [];
      for (const sample of SAMPLE_STRINGS) {
        expectedBySample.push(Array.from(Buffer.from(sample, "utf8")));
      }
      vi.stubGlobal("TextEncoder", undefined);

      for (let index = 0; index < SAMPLE_STRINGS.length; index += 1) {
        const actual = encodeUtf8String(SAMPLE_STRINGS[index]!);
        expect(actual).toBeInstanceOf(Uint8Array);
        expect(Array.from(actual)).toEqual(expectedBySample[index]);
      }
    });

    test("falls back to manual charCode loop when TextEncoder and Buffer are undefined", () => {
      vi.stubGlobal("TextEncoder", undefined);
      vi.stubGlobal("Buffer", undefined);

      const actual = encodeUtf8String("abc");
      expect(actual).toBeInstanceOf(Uint8Array);
      expect(Array.from(actual)).toEqual([0x61, 0x62, 0x63]);
    });
  });
});
