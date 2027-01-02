import { describe, expect, test } from "vitest";
import {
  getRasterImageExtension,
  hasSvgExtension,
  isSupportedRasterImageMimeType,
  isSvgMimeType,
  isSvgPath,
  normalizeMimeType,
  RASTER_IMAGE_MIME_TYPES,
} from "./raster-image.js";

describe("raster-image", () => {
  test("derives consistent extension and MIME mappings for all supported raster formats", () => {
    for (const [ext, mimeType] of Object.entries(RASTER_IMAGE_MIME_TYPES)) {
      expect(ext.startsWith(".")).toBe(true);
      expect(isSupportedRasterImageMimeType(mimeType)).toBe(true);
      expect(getRasterImageExtension(mimeType)).not.toBeNull();
    }

    expect(RASTER_IMAGE_MIME_TYPES[".svg"]).toBeUndefined();
    expect(isSupportedRasterImageMimeType("image/svg+xml")).toBe(false);
    expect(isSupportedRasterImageMimeType("image/x-ms-bmp")).toBe(true);
    expect(isSupportedRasterImageMimeType("image/vnd.microsoft.icon")).toBe(true);
    expect(isSupportedRasterImageMimeType("image/jp2")).toBe(false);
    expect(getRasterImageExtension("image/png; charset=utf-8")).toBe("png");
    expect(normalizeMimeType(" Image/WebP ; charset=binary ")).toBe("image/webp");
    expect(isSvgMimeType("IMAGE/SVG+XML; charset=utf-8")).toBe(true);
  });

  test("detects .svg extensions across POSIX, Windows, percent-encoded, literal backslash, and literal # paths", () => {
    expect(hasSvgExtension("/tmp/chart.svg")).toBe(true);
    expect(hasSvgExtension("C:\\images\\chart.SVG")).toBe(true);
    expect(hasSvgExtension("/tmp/dir#1/chart.svg")).toBe(true);
    expect(hasSvgExtension("/tmp/chart%2esvg")).toBe(true);
    expect(hasSvgExtension("/tmp/a\\.svg")).toBe(true);
    expect(hasSvgExtension("/a%5c.svg")).toBe(true);
    expect(hasSvgExtension("/tmp/.svg")).toBe(false);
    expect(hasSvgExtension("/tmp/dir#1/chart.png")).toBe(false);
    expect(isSvgPath("/tmp/chart.svg?v=1#top")).toBe(true);
    expect(isSvgPath("/tmp/a\\.svg")).toBe(true);
    expect(isSvgPath("/tmp/dir#1/chart.png")).toBe(false);
  });
});
