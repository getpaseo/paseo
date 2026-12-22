import { describe, expect, test } from "vitest";
import { createClipboard } from "./clipboard-ops";

interface FakeNativeImage {
  data: string;
  mimeType: string;
  width: number;
  height: number;
}

function createFakeNativeClipboard(initial?: {
  text?: string;
  image?: FakeNativeImage | null;
  rejectSetImage?: Error;
}) {
  let text = initial?.text ?? "";
  let image = initial?.image ?? null;
  const requestedFormats: Array<string | undefined> = [];

  return {
    requestedFormats,
    getString: async () => text,
    setString: (value: string) => {
      text = value;
    },
    hasImage: async () => image !== null,
    getImage: async (format?: "png" | "jpeg") => {
      requestedFormats.push(format);
      if (!image) {
        return null;
      }
      if (format === "jpeg") {
        return { ...image, mimeType: "image/jpeg" };
      }
      return image;
    },
    setImage: async (base64Image: string) => {
      if (initial?.rejectSetImage) {
        throw initial.rejectSetImage;
      }
      const marker = ";base64,";
      const dataIndex = base64Image.indexOf(marker);
      const data = dataIndex === -1 ? base64Image : base64Image.slice(dataIndex + marker.length);
      image = { data, mimeType: "image/png", width: 2, height: 1 };
    },
  };
}

describe("GPUI clipboard adapter", () => {
  test("preserves text clipboard operations", async () => {
    const clipboard = createClipboard(createFakeNativeClipboard({ text: "hello" }));

    await expect(clipboard.getStringAsync()).resolves.toBe("hello");
    await expect(clipboard.hasStringAsync()).resolves.toBe(true);

    await expect(clipboard.setStringAsync("")).resolves.toBe(true);
    await expect(clipboard.hasStringAsync()).resolves.toBe(false);
  });

  test("round-trips clipboard images as single-prefixed data URLs with size metadata", async () => {
    const native = createFakeNativeClipboard();
    const clipboard = createClipboard(native);

    await expect(clipboard.hasImageAsync()).resolves.toBe(false);
    await expect(clipboard.getImageAsync({ format: "png" })).resolves.toBeNull();

    await expect(clipboard.setImageAsync("iVBORw0KGgo=")).resolves.toBeUndefined();
    await expect(clipboard.hasImageAsync()).resolves.toBe(true);
    await expect(clipboard.getImageAsync({ format: "png" })).resolves.toEqual({
      data: "data:image/png;base64,iVBORw0KGgo=",
      size: { width: 2, height: 1 },
    });

    await expect(clipboard.getImageAsync({ format: "jpeg", jpegQuality: 0.8 })).resolves.toEqual({
      data: "data:image/jpeg;base64,iVBORw0KGgo=",
      size: { width: 2, height: 1 },
    });
    expect(native.requestedFormats).toEqual(["png", "png", "jpeg"]);
  });

  test("calls native getImage without a format argument when options are omitted", async () => {
    const native = createFakeNativeClipboard({
      image: { data: "AAEC", mimeType: "image/png", width: 12, height: 8 },
    });
    const clipboard = createClipboard(native);

    await expect(clipboard.getImageAsync()).resolves.toEqual({
      data: "data:image/png;base64,AAEC",
      size: { width: 12, height: 8 },
    });
    expect(native.requestedFormats).toEqual([undefined]);
  });

  test("propagates native setImage rejections", async () => {
    const clipboard = createClipboard(
      createFakeNativeClipboard({ rejectSetImage: new Error("invalid image") }),
    );

    await expect(clipboard.setImageAsync("not-base64")).rejects.toThrow("invalid image");
  });
});
