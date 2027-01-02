import { describe, expect, it } from "vitest";
import {
  RASTER_IMAGE_MIME_TYPE_BY_EXTENSION,
  ToolCallImageSchema,
  getRasterImageMimeTypeFromPath,
  isSafeToolCallImageSource,
  normalizeRasterImageMimeType,
  resolveRasterImageFormat,
} from "./raster-image.js";

describe("raster-image", () => {
  it("covers the full unified raster extension, MIME, and canonical extension table", () => {
    expect(RASTER_IMAGE_MIME_TYPE_BY_EXTENSION).toEqual({
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".bmp": "image/bmp",
      ".tiff": "image/tiff",
      ".tif": "image/tiff",
      ".avif": "image/avif",
      ".heic": "image/heic",
      ".heif": "image/heif",
      ".ico": "image/x-icon",
    });

    const expectedCanonicalExtensionByMime: Record<string, string> = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/gif": "gif",
      "image/webp": "webp",
      "image/bmp": "bmp",
      "image/tiff": "tiff",
      "image/avif": "avif",
      "image/heic": "heic",
      "image/heif": "heif",
      "image/x-icon": "ico",
    };

    for (const [ext, mime] of Object.entries(RASTER_IMAGE_MIME_TYPE_BY_EXTENSION)) {
      expect(normalizeRasterImageMimeType(mime)).toBe(mime);
      expect(getRasterImageMimeTypeFromPath(`/tmp/sample${ext}`)).toBe(mime);
      expect(resolveRasterImageFormat(mime)).toEqual({
        mimeType: mime,
        extension: expectedCanonicalExtensionByMime[mime],
      });
    }
  });

  it("normalizes MIME parameters and aliases while rejecting SVG and non-raster types", () => {
    expect(normalizeRasterImageMimeType("IMAGE/PNG; charset=binary")).toBe("image/png");
    expect(normalizeRasterImageMimeType("image/jpg")).toBe("image/jpeg");
    expect(normalizeRasterImageMimeType("image/vnd.microsoft.icon")).toBe("image/x-icon");
    expect(resolveRasterImageFormat("image/jpg")).toEqual({
      mimeType: "image/jpeg",
      extension: "jpg",
    });
    expect(resolveRasterImageFormat("image/vnd.microsoft.icon")).toEqual({
      mimeType: "image/x-icon",
      extension: "ico",
    });
    expect(resolveRasterImageFormat("image/avif")).toEqual({
      mimeType: "image/avif",
      extension: "avif",
    });
    expect(resolveRasterImageFormat("image/heic")).toEqual({
      mimeType: "image/heic",
      extension: "heic",
    });
    expect(resolveRasterImageFormat("image/heif")).toEqual({
      mimeType: "image/heif",
      extension: "heif",
    });

    expect(normalizeRasterImageMimeType("image/svg+xml")).toBeNull();
    expect(normalizeRasterImageMimeType("image/svg+xml; charset=utf-8")).toBeNull();
    expect(normalizeRasterImageMimeType("application/pdf")).toBeNull();
    expect(normalizeRasterImageMimeType("text/plain")).toBeNull();
    expect(normalizeRasterImageMimeType("")).toBeNull();
    expect(resolveRasterImageFormat("image/svg+xml")).toBeNull();
  });

  it("resolves raster paths including file URIs and HTTPS URLs while rejecting unsafe schemes, device paths, and SVG", () => {
    expect(getRasterImageMimeTypeFromPath("/tmp/screenshot.PNG?v=1#top")).toBe("image/png");
    expect(getRasterImageMimeTypeFromPath("C:\\Users\\me\\photo.HEIC")).toBe("image/heic");
    expect(getRasterImageMimeTypeFromPath("file:///tmp/my%20shot.webp?v=1")).toBe("image/webp");
    expect(getRasterImageMimeTypeFromPath("https://cdn.example.com/a/icon%2Eico?v=2")).toBe(
      "image/x-icon",
    );
    expect(getRasterImageMimeTypeFromPath("/tmp/dir.png/noext")).toBeNull();

    expect(getRasterImageMimeTypeFromPath("/tmp/logo.svg")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("file:///tmp/logo%2esvg")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("file:///tmp/chart.png%23draft.svg")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("https://example.com/chart.png%23draft.svg")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("file:///tmp/shot.png%0a")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("https://example.com/shot.png%00")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("\\\\.\\pipe\\shot.png")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("http://example.com/a.png")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("data:image/png;base64,AAAA")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("blob:https://example.com/abc")).toBeNull();
    expect(getRasterImageMimeTypeFromPath("javascript:alert(1)")).toBeNull();
  });

  it("accepts safe local paths, file URIs, and HTTPS URLs and rejects unsafe schemes, device paths, and SVG", () => {
    expect(isSafeToolCallImageSource("/tmp/paseo-attachments/shot.png")).toBe(true);
    expect(isSafeToolCallImageSource("C:\\Users\\me\\shot.jpg")).toBe(true);
    expect(isSafeToolCallImageSource("\\\\?\\C:\\Users\\me\\shot.avif")).toBe(true);
    expect(isSafeToolCallImageSource("\\\\server\\share\\shot.webp")).toBe(true);
    expect(isSafeToolCallImageSource("file:///tmp/shot%201.png")).toBe(true);
    expect(isSafeToolCallImageSource("assets/screenshot.png")).toBe(true);
    expect(isSafeToolCallImageSource("https://cdn.example.com/image?id=42")).toBe(true);
    expect(isSafeToolCallImageSource("https://cdn.example.com/shot.png")).toBe(true);

    expect(isSafeToolCallImageSource("")).toBe(false);
    expect(isSafeToolCallImageSource("   ")).toBe(false);
    expect(isSafeToolCallImageSource("/tmp/bad\n.png")).toBe(false);
    expect(isSafeToolCallImageSource("http://example.com/shot.png")).toBe(false);
    expect(isSafeToolCallImageSource("HTTP://example.com/shot.png")).toBe(false);
    expect(isSafeToolCallImageSource("data:image/png;base64,AAAA")).toBe(false);
    expect(isSafeToolCallImageSource("blob:https://example.com/123")).toBe(false);
    expect(isSafeToolCallImageSource("javascript:alert(1)")).toBe(false);
    expect(isSafeToolCallImageSource("ftp://example.com/shot.png")).toBe(false);
    expect(isSafeToolCallImageSource("/tmp/logo.svg")).toBe(false);
    expect(isSafeToolCallImageSource("/tmp/logo.SVG?v=1")).toBe(false);
    expect(isSafeToolCallImageSource("file:///tmp/logo%2esvg")).toBe(false);
    expect(isSafeToolCallImageSource("file:///tmp/logo.svg%00")).toBe(false);
    expect(isSafeToolCallImageSource("https://example.com/logo.svg%00")).toBe(false);
    expect(isSafeToolCallImageSource("file:///tmp/shot.png%0a")).toBe(false);
    expect(isSafeToolCallImageSource("https://example.com/shot.png%0d")).toBe(false);
    expect(isSafeToolCallImageSource("file:///tmp/chart.png%23draft.svg")).toBe(false);
    expect(isSafeToolCallImageSource("https://example.com/logo.svg?v=1")).toBe(false);
    expect(isSafeToolCallImageSource("https://example.com/logo%2Esvg")).toBe(false);
    expect(isSafeToolCallImageSource("https://example.com/chart.png%23draft.svg?v=1")).toBe(false);
    expect(isSafeToolCallImageSource("C:\\tmp\\logo.svg.")).toBe(false);
    expect(isSafeToolCallImageSource("\\\\?\\C:\\tmp\\logo.svg..")).toBe(false);
    expect(isSafeToolCallImageSource("file:///C:/tmp/logo.svg%20")).toBe(false);
    expect(isSafeToolCallImageSource("\\\\server\\share\\logo.svg. ")).toBe(false);
    expect(isSafeToolCallImageSource("file://server/share/logo.svg%20")).toBe(false);
    expect(isSafeToolCallImageSource("\\\\.\\pipe\\foo")).toBe(false);
    expect(isSafeToolCallImageSource("file:/tmp/shot.png")).toBe(false);
  });

  it("shares structural ToolCallImageSchema parsing and strips unknown keys", () => {
    expect(
      ToolCallImageSchema.parse({
        source: "/tmp/a.png",
        mimeType: "image/png",
        alt: "Preview",
        extra: "stripped",
      }),
    ).toEqual({
      source: "/tmp/a.png",
      mimeType: "image/png",
      alt: "Preview",
    });
  });
});
