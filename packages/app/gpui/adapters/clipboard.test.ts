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
  hasImage?: boolean;
  imagesByFormat?: Partial<Record<"png" | "jpeg" | "default", FakeNativeImage | null>>;
  rejectSetImage?: Error;
}) {
  let text = initial?.text ?? "";
  const writtenImages: string[] = [];
  const getImageCalls: Array<Array<"png" | "jpeg" | undefined>> = [];

  return {
    writtenImages,
    getImageCalls,
    getString: async () => text,
    setString: (value: string) => {
      text = value;
    },
    hasImage: async () => initial?.hasImage ?? false,
    getImage: async (...args: Array<"png" | "jpeg" | undefined>) => {
      getImageCalls.push(args);
      const format = args[0] ?? "default";
      return initial?.imagesByFormat?.[format] ?? null;
    },
    setImage: async (base64Image: string) => {
      if (initial?.rejectSetImage) {
        throw initial.rejectSetImage;
      }
      writtenImages.push(base64Image);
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

  test("forwards hasImageAsync and returns independent native images with single data URL prefixes", async () => {
    const pngNative: FakeNativeImage = {
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
      width: 12,
      height: 8,
    };
    const jpegNative: FakeNativeImage = {
      data: "/9j/4AAQ",
      mimeType: "image/jpeg",
      width: 24,
      height: 16,
    };
    const native = createFakeNativeClipboard({
      hasImage: true,
      imagesByFormat: { png: pngNative, jpeg: jpegNative },
    });
    const clipboard = createClipboard(native);

    await expect(clipboard.hasImageAsync()).resolves.toBe(true);
    await expect(clipboard.getImageAsync({ format: "png" })).resolves.toEqual({
      data: "data:image/png;base64,iVBORw0KGgo=",
      size: { width: 12, height: 8 },
    });
    await expect(clipboard.getImageAsync({ format: "jpeg", jpegQuality: 0.8 })).resolves.toEqual({
      data: "data:image/jpeg;base64,/9j/4AAQ",
      size: { width: 24, height: 16 },
    });
    expect(native.getImageCalls).toEqual([["png"], ["jpeg"]]);
  });

  test("returns false and null when the clipboard has no image", async () => {
    const clipboard = createClipboard(createFakeNativeClipboard({ hasImage: false }));

    await expect(clipboard.hasImageAsync()).resolves.toBe(false);
    await expect(clipboard.getImageAsync({ format: "png" })).resolves.toBeNull();
  });

  test("calls native getImage with zero arguments when options are omitted", async () => {
    const native = createFakeNativeClipboard({
      hasImage: true,
      imagesByFormat: {
        default: { data: "AAEC", mimeType: "image/png", width: 2, height: 1 },
      },
    });
    const clipboard = createClipboard(native);

    await expect(clipboard.getImageAsync()).resolves.toEqual({
      data: "data:image/png;base64,AAEC",
      size: { width: 2, height: 1 },
    });
    expect(native.getImageCalls).toEqual([[]]);
  });

  test("forwards setImageAsync input verbatim and propagates rejections", async () => {
    const native = createFakeNativeClipboard();
    const clipboard = createClipboard(native);

    await expect(clipboard.setImageAsync("iVBORw0KGgo=")).resolves.toBeUndefined();
    await expect(clipboard.setImageAsync("data:image/png;base64,AAEC")).resolves.toBeUndefined();
    expect(native.writtenImages).toEqual(["iVBORw0KGgo=", "data:image/png;base64,AAEC"]);

    const failing = createClipboard(
      createFakeNativeClipboard({ rejectSetImage: new Error("invalid image") }),
    );
    await expect(failing.setImageAsync("not-base64")).rejects.toThrow("invalid image");
  });
});
