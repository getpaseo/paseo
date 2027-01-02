import { describe, expect, it } from "vitest";
import type { ToolCallDetail, ToolCallImage } from "@getpaseo/protocol/agent-types";
import {
  computeToolCallImageFrameSize,
  filterSafeToolCallImages,
  isGeminiReadImageStatusLine,
  isLocalRasterImagePath,
  isSyntheticImagePlaceholderText,
  resolveToolCallImages,
  sanitizeDetailForRenderedImages,
} from "./images";

describe("tool-call image helpers", () => {
  describe("isLocalRasterImagePath", () => {
    it("accepts local raster paths across supported formats", () => {
      for (const filePath of [
        "/repo/shot.png",
        "assets/photo.JPG",
        "dir/img.jpeg",
        "/tmp/anim.gif",
        "/tmp/pic.webp",
        "/tmp/bitmap.bmp",
        "/tmp/scan.tiff",
        "/tmp/scan.tif",
        "/tmp/hero.avif",
        "/tmp/phone.heic",
        "/tmp/phone.heif",
        "/tmp/fav.ico",
        "C:\\repo\\shot.png",
        "file:///tmp/shot.png",
      ]) {
        expect(isLocalRasterImagePath(filePath), filePath).toBe(true);
      }
    });

    it("rejects svg, non-image files, remote URLs, and unsafe schemes", () => {
      for (const filePath of [
        "",
        "   ",
        null,
        undefined,
        "/repo/icon.svg",
        "/repo/icon.SVG",
        "C:\\repo\\icon.svg.",
        "/repo/app.ts",
        "/repo/readme.md",
        "https://example.com/photo.png",
        "http://example.com/photo.png",
        "data:image/png;base64,AAAA",
        "blob:https://example.com/123",
        "javascript:alert(1)",
        "\\\\.\\pipe\\foo.png",
      ]) {
        expect(isLocalRasterImagePath(filePath), String(filePath)).toBe(false);
      }
    });
  });

  describe("filterSafeToolCallImages", () => {
    it("keeps safe raster local paths and https URLs while filtering svg and unsafe sources", () => {
      const input: ToolCallImage[] = [
        { source: "/paseo-attachments/abc.png", mimeType: "image/png", alt: "ok" },
        { source: "https://cdn.example.com/preview.webp", mimeType: "image/webp" },
        { source: "/repo/vector.svg", mimeType: "image/svg+xml" },
        { source: "/repo/no-ext-svg", mimeType: "image/svg+xml" },
        { source: "/repo/text.png", mimeType: "text/plain" },
        { source: "http://insecure.example.com/a.png", mimeType: "image/png" },
        { source: "data:image/png;base64,AAAA", mimeType: "image/png" },
        { source: "blob:https://example.com/1", mimeType: "image/png" },
        { source: "javascript:alert(1)" },
        { source: "C:\\repo\\icon.svg. " },
      ];

      expect(filterSafeToolCallImages(input)).toEqual([
        { source: "/paseo-attachments/abc.png", mimeType: "image/png", alt: "ok" },
        { source: "https://cdn.example.com/preview.webp", mimeType: "image/webp" },
      ]);
    });
  });

  describe("resolveToolCallImages", () => {
    const rasterRead: ToolCallDetail = { type: "read", filePath: "/repo/assets/shot.png" };

    it("returns filtered explicit images regardless of detail type", () => {
      const resolved = resolveToolCallImages({
        images: [
          { source: "/paseo-attachments/gen.png", mimeType: "image/png" },
          { source: "/repo/icon.svg", mimeType: "image/svg+xml" },
        ],
        detail: { type: "unknown", input: null, output: null },
        status: "running",
      });
      expect(resolved).toEqual([{ source: "/paseo-attachments/gen.png", mimeType: "image/png" }]);
    });

    it("falls back to detail.filePath strictly for completed raster reads with serverId", () => {
      expect(
        resolveToolCallImages({
          detail: rasterRead,
          status: "completed",
          serverId: "srv_1",
        }),
      ).toEqual([{ source: "/repo/assets/shot.png" }]);

      expect(
        resolveToolCallImages({
          images: [],
          detail: rasterRead,
          status: "completed",
          serverId: "srv_1",
        }),
      ).toEqual([{ source: "/repo/assets/shot.png" }]);
    });

    it("never falls back for running, executing, canceled, failed, missing serverId, svg, non-read, or permission cards", () => {
      expect(
        resolveToolCallImages({ detail: rasterRead, status: "running", serverId: "srv_1" }),
      ).toEqual([]);
      expect(
        resolveToolCallImages({ detail: rasterRead, status: "executing", serverId: "srv_1" }),
      ).toEqual([]);
      expect(
        resolveToolCallImages({ detail: rasterRead, status: "canceled", serverId: "srv_1" }),
      ).toEqual([]);
      expect(
        resolveToolCallImages({ detail: rasterRead, status: "failed", serverId: "srv_1" }),
      ).toEqual([]);
      expect(resolveToolCallImages({ detail: rasterRead, status: "completed" })).toEqual([]);
      expect(
        resolveToolCallImages({ detail: rasterRead, status: "completed", serverId: "   " }),
      ).toEqual([]);
      expect(
        resolveToolCallImages({
          detail: { type: "read", filePath: "/repo/logo.svg", content: "<svg/>" },
          status: "completed",
          serverId: "srv_1",
        }),
      ).toEqual([]);
      expect(
        resolveToolCallImages({
          detail: { type: "write", filePath: "/repo/shot.png" },
          status: "completed",
          serverId: "srv_1",
        }),
      ).toEqual([]);
      expect(
        resolveToolCallImages({
          images: [{ source: "/paseo-attachments/gen.png", mimeType: "image/png" }],
          detail: rasterRead,
          status: "completed",
          serverId: "srv_1",
          disableImagePreviews: true,
        }),
      ).toEqual([]);
    });
  });

  describe("synthetic image text suppression", () => {
    it("detects single-line and multi-line [image] placeholders", () => {
      expect(isSyntheticImagePlaceholderText("[image]")).toBe(true);
      expect(isSyntheticImagePlaceholderText("  [image]\n")).toBe(true);
      expect(isSyntheticImagePlaceholderText("[image]\n[image]")).toBe(true);
      expect(isSyntheticImagePlaceholderText("[image][image]")).toBe(true);
      expect(isSyntheticImagePlaceholderText("[image]\n\n[image] [image]")).toBe(true);
      expect(isSyntheticImagePlaceholderText("[image]\nReal details")).toBe(false);
      expect(isSyntheticImagePlaceholderText("")).toBe(false);
    });

    it("detects Gemini CLI single-line Read image file status text only", () => {
      expect(isGeminiReadImageStatusLine("Read image file: screenshot.png")).toBe(true);
      expect(isGeminiReadImageStatusLine("Read image file: /repo/a/b.webp\n")).toBe(true);
      expect(isGeminiReadImageStatusLine("Read image file: a.png\nSecond line")).toBe(false);
      expect(isGeminiReadImageStatusLine("<svg></svg>")).toBe(false);
    });

    it("suppresses synthetic text when images render while preserving real text, inputs, and svg", () => {
      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "read", filePath: "shot.png", content: "Read image file: shot.png" },
          hasRenderedImages: true,
        }),
      ).toEqual({ type: "read", filePath: "shot.png", content: undefined });

      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "read", filePath: "shot.png", content: "[image]\n[image]" },
          hasRenderedImages: true,
        }),
      ).toEqual({ type: "read", filePath: "shot.png", content: undefined });

      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "read", filePath: "shot.png", content: "Dimensions: 800x600" },
          hasRenderedImages: true,
        }),
      ).toEqual({ type: "read", filePath: "shot.png", content: "Dimensions: 800x600" });

      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "read", filePath: "icon.svg", content: "<svg><rect/></svg>" },
          hasRenderedImages: false,
        }),
      ).toEqual({ type: "read", filePath: "icon.svg", content: "<svg><rect/></svg>" });

      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "unknown", input: { url: "https://example.com" }, output: "[image]" },
          hasRenderedImages: true,
        }),
      ).toEqual({ type: "unknown", input: { url: "https://example.com" }, output: null });

      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "unknown", input: "[image][image]", output: null },
          hasRenderedImages: true,
        }),
      ).toEqual({ type: "unknown", input: null, output: null });

      expect(
        sanitizeDetailForRenderedImages({
          detail: { type: "plain_text", text: "[image]" },
          hasRenderedImages: true,
        }),
      ).toEqual({ type: "plain_text", text: "" });
    });
  });

  describe("computeToolCallImageFrameSize", () => {
    it("caps single images at 280px height while preserving aspect ratio and avoiding upscaling", () => {
      expect(
        computeToolCallImageFrameSize({
          dimensions: { width: 1200, height: 800 },
          multiple: false,
        }),
      ).toEqual({
        width: 420,
        aspectRatio: 1.5,
      });
      expect(
        computeToolCallImageFrameSize({
          dimensions: { width: 600, height: 1200 },
          multiple: false,
        }),
      ).toEqual({
        width: 140,
        aspectRatio: 0.5,
      });
      expect(
        computeToolCallImageFrameSize({ dimensions: { width: 64, height: 64 }, multiple: false }),
      ).toEqual({
        width: 64,
        aspectRatio: 1,
      });
    });

    it("caps multi-image tiles at 160px height and 260px width while preserving aspect ratio", () => {
      expect(
        computeToolCallImageFrameSize({
          dimensions: { width: 1920, height: 1080 },
          multiple: true,
        }),
      ).toEqual({
        width: 260,
        aspectRatio: 1920 / 1080,
      });
      expect(
        computeToolCallImageFrameSize({ dimensions: { width: 600, height: 1200 }, multiple: true }),
      ).toEqual({
        width: 80,
        aspectRatio: 0.5,
      });
    });
  });
});
