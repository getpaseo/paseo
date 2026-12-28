import { describe, expect, it } from "vitest";
import { InvalidSquareImageError, validateSquareImage } from "./square-image.js";

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);

function makeSquareWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

describe("validateSquareImage", () => {
  it("accepts valid square PNG and WebP images", () => {
    const png = validateSquareImage(PNG_1X1, { subject: "Avatar" });
    expect(png.mimeType).toBe("image/png");
    expect(png.bytes).toEqual(PNG_1X1);
    expect(png.data).toBe(PNG_1X1.toString("base64"));

    const webp = validateSquareImage(makeSquareWebp(64, 64), { subject: "Avatar" });
    expect(webp.mimeType).toBe("image/webp");
  });

  it("rejects empty, > 512 KB, SVG, non-square, and > 1024px images", () => {
    expect(() => validateSquareImage(Buffer.alloc(0), { subject: "Avatar" })).toThrow(
      InvalidSquareImageError,
    );
    expect(() => validateSquareImage(Buffer.alloc(512 * 1024 + 1), { subject: "Avatar" })).toThrow(
      "Avatar must be 512 KB or smaller",
    );
    expect(() =>
      validateSquareImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), {
        subject: "Avatar",
      }),
    ).toThrow("Unsupported or invalid avatar file");

    const nonSquare = Buffer.from(PNG_1X1);
    nonSquare.writeUInt32BE(2, 16);
    expect(() => validateSquareImage(nonSquare, { subject: "Avatar" })).toThrow(
      "Avatar must be a square image up to 1024×1024",
    );

    const oversized = Buffer.from(PNG_1X1);
    oversized.writeUInt32BE(1025, 16);
    oversized.writeUInt32BE(1025, 20);
    expect(() => validateSquareImage(oversized, { subject: "Avatar" })).toThrow(
      "Avatar must be a square image up to 1024×1024",
    );
  });
});
