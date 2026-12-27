import { describe, expect, it } from "vitest";
import {
  getMimeTypeFromPath,
  getRasterImageMimeTypeFromPath,
  isRasterImageFile,
  isRasterImageMimeType,
  isRasterImagePath,
  RASTER_IMAGE_FILE_EXTENSIONS,
  resolveRasterImageMimeType,
} from "./file-types";
import { photoFormat, photoName } from "./photo-format";

describe("photo exports", () => {
  it("detects the format of extensionless caches and rejects non-image downloads", () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const jpeg = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
    expect(photoFormat(png)).toEqual({ extension: "png", uti: "public.png" });
    expect(photoFormat(jpeg)).toEqual({ extension: "jpg", uti: "public.jpeg" });
    expect(photoFormat(new TextEncoder().encode("RIFF1234WEBP"))?.extension).toBe("webp");
    expect(photoFormat(new TextEncoder().encode("1234ftypheic"))?.extension).toBe("heic");
    expect(photoFormat(new TextEncoder().encode("<html>sign in</html>"))).toBeNull();
    expect(photoFormat(new Uint8Array())).toBeNull();
  });

  it("keeps the detected extension and drops paths and URL parameters from labels", () => {
    const format = { extension: "jpg", uti: "public.jpeg" };
    expect(photoName("../../写真.png?token=secret", format)).toBe("写真.jpg");
    expect(photoName("C:\\work\\Photo 1", format)).toBe("Photo 1.jpg");
    expect(photoName(null, format)).toBe("Paseo.jpg");
  });
});

describe("attachment file types", () => {
  it("keeps SVG as a file while treating raster image files as images", () => {
    expect(getMimeTypeFromPath("/tmp/logo.svg")).toBe("application/octet-stream");
    expect(isRasterImagePath("/tmp/logo.svg")).toBe(false);
    expect(isRasterImageMimeType("image/svg+xml")).toBe(false);
    expect(isRasterImageFile(new File(["<svg />"], "logo.svg", { type: "image/svg+xml" }))).toBe(
      false,
    );

    expect(getRasterImageMimeTypeFromPath("/tmp/screenshot.PNG?cache=1")).toBe("image/png");
    expect(getMimeTypeFromPath("/tmp/screenshot.PNG?cache=1")).toBe("image/png");
    expect(isRasterImagePath("/tmp/screenshot.PNG?cache=1")).toBe(true);
    expect(isRasterImageMimeType("image/png; charset=binary")).toBe(true);
    expect(isRasterImageFile(new File([new Uint8Array([0])], "screenshot.png"))).toBe(true);
  });

  it("does not require MIME table entries for generic file attachments", () => {
    expect(getMimeTypeFromPath("/tmp/notes.md")).toBe("application/octet-stream");
    expect(getMimeTypeFromPath("/tmp/archive.zip")).toBe("application/octet-stream");
    expect(getMimeTypeFromPath("/tmp/report.docx")).toBe("application/octet-stream");
    expect(getMimeTypeFromPath("/tmp/runtime.log")).toBe("application/octet-stream");
    expect(getMimeTypeFromPath("/tmp/export.anything")).toBe("application/octet-stream");
  });

  it("does not offer SVG in the image picker extension list", () => {
    expect(new Set(RASTER_IMAGE_FILE_EXTENSIONS)).toEqual(
      new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "heif", "avif", "tif", "tiff"]),
    );
  });

  it("uses explicit raster MIME metadata before the filename", () => {
    expect(
      resolveRasterImageMimeType({ mimeType: "image/jpeg", path: "/tmp/screenshot.png" }),
    ).toBe("image/jpeg");
    expect(
      resolveRasterImageMimeType({
        mimeType: "image/png; charset=binary",
        path: "/tmp/screenshot.jpg",
      }),
    ).toBe("image/png");
  });

  it("uses the filename only when MIME metadata is absent", () => {
    expect(resolveRasterImageMimeType({ mimeType: "", path: "/tmp/screenshot.png" })).toBe(
      "image/png",
    );
    expect(
      resolveRasterImageMimeType({
        mimeType: "application/octet-stream",
        path: "/tmp/screenshot.png",
      }),
    ).toBeNull();
  });
});
