import { describe, expect, it } from "vitest";
import {
  MAX_PICKED_IMAGE_EDGE,
  normalizePickedImageAssetsWith,
  type ReadPickedImageHeader,
  type RenderPickedImage,
  type RenderPickedImageOptions,
} from "./picked-image-normalizer";

const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_HEADER = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const AVIF_HEADER = new Uint8Array([
  0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
]);
const HEIC_HEADER = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
]);

function headerReader(headers: Record<string, Uint8Array | null>): ReadPickedImageHeader {
  return async (uri) => headers[uri] ?? null;
}

function fakeRenderer(): {
  render: RenderPickedImage;
  calls: { uri: string; options: RenderPickedImageOptions }[];
} {
  const calls: { uri: string; options: RenderPickedImageOptions }[] = [];
  return {
    render: async (uri, options) => {
      calls.push({ uri, options });
      return `file:///cache/ImageManipulator/rendered.${options.format === "jpeg" ? "jpg" : "png"}`;
    },
    calls,
  };
}

describe("native image attachment picker", () => {
  it("preserves native picked JPEG and PNG attachment inputs", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///photos/IMG_0001.JPG",
          mimeType: "image/jpeg",
          fileName: "picked.jpeg",
          width: 1600,
          height: 1200,
        },
        {
          uri: "file:///photos/screenshot.png",
          mimeType: "image/png",
          fileName: "screenshot.png",
        },
      ],
      render,
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///photos/IMG_0001.JPG" },
        mimeType: "image/jpeg",
        fileName: "picked.jpg",
      },
      {
        source: { kind: "file_uri", uri: "file:///photos/screenshot.png" },
        mimeType: "image/png",
        fileName: "screenshot.png",
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("uses explicit native MIME metadata before the URI extension", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///photos/screenshot.jpg",
          mimeType: "image/png",
          fileName: "screenshot.png",
        },
      ],
      render,
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///photos/screenshot.jpg" },
        mimeType: "image/png",
        fileName: "screenshot.png",
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("turns a full-resolution HEIC photo into a downscaled JPEG", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///photos/IMG_0001.HEIC",
          mimeType: "image/png",
          fileName: "picked.png",
          width: 4032,
          height: 3024,
        },
      ],
      render,
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.jpg" },
        mimeType: "image/jpeg",
        fileName: "picked.jpg",
      },
    ]);
    expect(calls).toEqual([
      {
        uri: "file:///photos/IMG_0001.HEIC",
        options: { format: "jpeg", compress: 0.85, resize: { width: MAX_PICKED_IMAGE_EDGE } },
      },
    ]);
  });

  it("converts a HEIC photo of unknown size to JPEG without resizing", async () => {
    const { render, calls } = fakeRenderer();

    await normalizePickedImageAssetsWith(
      [{ uri: "file:///photos/IMG_0002.heic", mimeType: "image/heic", width: 0, height: 0 }],
      render,
    );

    expect(calls).toEqual([
      {
        uri: "file:///photos/IMG_0002.heic",
        options: { format: "jpeg", compress: 0.85, resize: null },
      },
    ]);
  });

  it("preserves a full-resolution portrait JPEG without resizing or re-encoding", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///camera/photo.jpg",
          mimeType: "image/jpeg",
          fileName: "photo.jpg",
          width: 3024,
          height: 4032,
        },
      ],
      render,
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///camera/photo.jpg" },
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("preserves a full-resolution PNG screenshot without resizing or re-encoding", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///photos/screenshot.png",
          mimeType: "image/png",
          fileName: "screenshot.png",
          width: 1290,
          height: 2796,
        },
      ],
      render,
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///photos/screenshot.png" },
        mimeType: "image/png",
        fileName: "screenshot.png",
      },
    ]);
    expect(calls).toEqual([]);
  });

  it("downscales oversized JPEG and PNG images when asked, keeping their format", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///camera/photo.jpg",
          mimeType: "image/jpeg",
          fileName: "photo.jpg",
          width: 6144,
          height: 8160,
        },
        {
          uri: "file:///photos/screenshot.png",
          mimeType: "image/png",
          fileName: "screenshot.png",
          width: 2796,
          height: 1290,
        },
      ],
      render,
      { downscaleOversized: true },
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.jpg" },
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
      },
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.png" },
        mimeType: "image/png",
        fileName: "screenshot.png",
      },
    ]);
    expect(calls).toEqual([
      {
        uri: "file:///camera/photo.jpg",
        options: { format: "jpeg", compress: 0.85, resize: { height: MAX_PICKED_IMAGE_EDGE } },
      },
      {
        uri: "file:///photos/screenshot.png",
        options: { format: "png", compress: 0.85, resize: { width: MAX_PICKED_IMAGE_EDGE } },
      },
    ]);
  });

  it("does not re-encode a JPEG that already fits, or whose size is unknown, when downscaling", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///camera/fits.jpg",
          mimeType: "image/jpeg",
          fileName: "fits.jpg",
          width: MAX_PICKED_IMAGE_EDGE,
          height: 1500,
        },
        { uri: "file:///camera/unknown.jpg", mimeType: "image/jpeg", fileName: "unknown.jpg" },
      ],
      render,
      { downscaleOversized: true },
    );

    expect(result.map((image) => image.source)).toEqual([
      { kind: "file_uri", uri: "file:///camera/fits.jpg" },
      { kind: "file_uri", uri: "file:///camera/unknown.jpg" },
    ]);
    expect(calls).toEqual([]);
  });

  it("converts other unsupported formats to full-resolution PNG so transparency survives", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [{ uri: "file:///photos/sticker.webp", mimeType: "image/webp", width: 3200, height: 2400 }],
      render,
    );

    expect(result[0]?.mimeType).toBe("image/png");
    expect(calls[0]?.options).toEqual({ format: "png", compress: 0.85, resize: null });
  });

  it("converts Android RawImageExporter AVIF and HEIC files copied with a .jpeg URI", async () => {
    const { render, calls } = fakeRenderer();

    const result = await normalizePickedImageAssetsWith(
      [
        {
          uri: "file:///cache/ImagePicker/9e64c1a2.jpeg",
          mimeType: "image/avif",
          fileName: "1000000225.jpg",
          width: 800,
          height: 600,
        },
        {
          uri: "file:///cache/ImagePicker/a1b2c3.jpeg",
          mimeType: "image/heic",
          fileName: "IMG_20261202.heic",
          width: 4032,
          height: 3024,
        },
      ],
      render,
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.png" },
        mimeType: "image/png",
        fileName: "1000000225.png",
      },
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.jpg" },
        mimeType: "image/jpeg",
        fileName: "IMG_20261202.jpg",
      },
    ]);
    expect(calls).toEqual([
      {
        uri: "file:///cache/ImagePicker/9e64c1a2.jpeg",
        options: { format: "png", compress: 0.85, resize: null },
      },
      {
        uri: "file:///cache/ImagePicker/a1b2c3.jpeg",
        options: { format: "jpeg", compress: 0.85, resize: { width: MAX_PICKED_IMAGE_EDGE } },
      },
    ]);
  });

  it("trusts magic bytes when URI and MIME mislabel AVIF, HEIC, PNG, or JPEG", async () => {
    const { render, calls } = fakeRenderer();
    const readHeader = headerReader({
      "file:///cache/fake-avif.jpg": AVIF_HEADER,
      "file:///cache/fake-heic.jpg": HEIC_HEADER,
      "file:///cache/screen.jpg": PNG_HEADER,
      "file:///cache/photo.png": JPEG_HEADER,
    });

    const result = await normalizePickedImageAssetsWith(
      [
        { uri: "file:///cache/fake-avif.jpg", mimeType: "image/jpeg", fileName: "fake-avif.jpg" },
        {
          uri: "file:///cache/fake-heic.jpg",
          mimeType: "image/jpeg",
          fileName: "fake-heic.jpg",
          width: 4032,
          height: 3024,
        },
        { uri: "file:///cache/screen.jpg", mimeType: "image/jpeg", fileName: "screen.jpg" },
        { uri: "file:///cache/photo.png", mimeType: "image/png", fileName: "photo.png" },
      ],
      render,
      { readHeader },
    );

    expect(result).toEqual([
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.png" },
        mimeType: "image/png",
        fileName: "fake-avif.png",
      },
      {
        source: { kind: "file_uri", uri: "file:///cache/ImageManipulator/rendered.jpg" },
        mimeType: "image/jpeg",
        fileName: "fake-heic.jpg",
      },
      {
        source: { kind: "file_uri", uri: "file:///cache/screen.jpg" },
        mimeType: "image/png",
        fileName: "screen.png",
      },
      {
        source: { kind: "file_uri", uri: "file:///cache/photo.png" },
        mimeType: "image/jpeg",
        fileName: "photo.jpg",
      },
    ]);
    expect(calls).toEqual([
      {
        uri: "file:///cache/fake-avif.jpg",
        options: { format: "png", compress: 0.85, resize: null },
      },
      {
        uri: "file:///cache/fake-heic.jpg",
        options: { format: "jpeg", compress: 0.85, resize: { width: MAX_PICKED_IMAGE_EDGE } },
      },
    ]);
  });
});
