import { describe, expect, test } from "vitest";
import { isClaudeSendableImageMimeType } from "./image-mime.js";

describe("isClaudeSendableImageMimeType", () => {
  test("accepts the four API formats on every platform", () => {
    for (const platform of ["darwin", "linux", "win32"] as const) {
      expect(isClaudeSendableImageMimeType("image/png", platform)).toBe(true);
      expect(isClaudeSendableImageMimeType("image/jpeg", platform)).toBe(true);
      expect(isClaudeSendableImageMimeType("image/gif", platform)).toBe(true);
      expect(isClaudeSendableImageMimeType("image/webp", platform)).toBe(true);
    }
  });

  test("accepts AVIF and HEIF only on macOS", () => {
    for (const mimeType of ["image/avif", "image/heic", "image/heif"]) {
      expect(isClaudeSendableImageMimeType(mimeType, "darwin")).toBe(true);
      expect(isClaudeSendableImageMimeType(mimeType, "linux")).toBe(false);
      expect(isClaudeSendableImageMimeType(mimeType, "win32")).toBe(false);
    }
  });

  test("rejects other types", () => {
    expect(isClaudeSendableImageMimeType("image/tiff", "darwin")).toBe(false);
    expect(isClaudeSendableImageMimeType("application/octet-stream", "darwin")).toBe(false);
  });
});
