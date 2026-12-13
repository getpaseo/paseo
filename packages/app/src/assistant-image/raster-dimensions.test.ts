import { describe, expect, it } from "vitest";
import { computeSampledByteFingerprint, parseRasterImageDimensions } from "./raster-dimensions";

function makeMinimalPng(width: number, height: number, includeIend = true): Uint8Array {
  const ihdrLen = 25;
  const iendLen = includeIend ? 12 : 0;
  const bytes = new Uint8Array(8 + ihdrLen + iendLen);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  if (includeIend) {
    bytes.set([0x49, 0x45, 0x4e, 0x44], 8 + ihdrLen + 4);
  }
  return bytes;
}

describe("parseRasterImageDimensions", () => {
  it("parses valid PNG dimensions without decoding pixels", () => {
    expect(parseRasterImageDimensions(makeMinimalPng(1024, 1024))).toEqual({
      width: 1024,
      height: 1024,
    });
  });

  it("returns null for truncated PNG missing IEND", () => {
    expect(parseRasterImageDimensions(makeMinimalPng(1024, 1024, false))).toBeNull();
  });

  it("parses valid GIF89a dimensions and rejects header-only GIFs missing trailer", () => {
    const validGif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00, 0x00, 0x00, 0x00, 0x3b,
    ]);
    expect(parseRasterImageDimensions(validGif)).toEqual({ width: 320, height: 240 });

    const truncatedGif = validGif.slice(0, 10);
    expect(parseRasterImageDimensions(truncatedGif)).toBeNull();
  });

  it("parses valid JPEG SOF0 dimensions and rejects truncated JPEGs missing EOI", () => {
    const jpeg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x00, 0x03, 0x20, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xd9,
    ]);
    expect(parseRasterImageDimensions(jpeg)).toEqual({ width: 800, height: 512 });
    expect(parseRasterImageDimensions(jpeg.slice(0, -2))).toBeNull();
  });

  it("parses valid WebP VP8X dimensions and rejects truncated RIFF payloads", () => {
    const webp = new Uint8Array(30);
    webp.set([0x52, 0x49, 0x46, 0x46], 0);
    new DataView(webp.buffer).setUint32(4, 22, true);
    webp.set([0x57, 0x45, 0x42, 0x50], 8);
    webp.set([0x56, 0x50, 0x38, 0x58], 12);
    // width - 1 = 1023 (0x0003ff), height - 1 = 767 (0x0002ff)
    webp[24] = 0xff;
    webp[25] = 0x03;
    webp[26] = 0x00;
    webp[27] = 0xff;
    webp[28] = 0x02;
    webp[29] = 0x00;
    expect(parseRasterImageDimensions(webp)).toEqual({ width: 1024, height: 768 });

    const truncatedWebp = webp.slice();
    new DataView(truncatedWebp.buffer).setUint32(4, 100, true);
    expect(parseRasterImageDimensions(truncatedWebp)).toBeNull();
  });

  it("returns null for unknown or corrupt bytes", () => {
    expect(parseRasterImageDimensions(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(parseRasterImageDimensions(new Uint8Array(0))).toBeNull();
  });

  it("distinguishes rewritten images with identical length via sampled fingerprint", () => {
    const first = new Uint8Array(4096).fill(1);
    const second = new Uint8Array(4096).fill(1);
    second[2048] = 2;
    expect(computeSampledByteFingerprint(first)).not.toBe(computeSampledByteFingerprint(second));
  });
});
