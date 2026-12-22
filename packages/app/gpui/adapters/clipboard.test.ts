import { beforeEach, describe, expect, test, vi } from "vitest";
import { readClipboardImage } from "../../src/composer/clipboard-image";

const nativeClipboard = vi.hoisted(() => ({
  getString: vi.fn<() => Promise<string>>(),
  setString: vi.fn<(value: string) => void>(),
  hasImage: vi.fn<() => Promise<boolean>>(),
  getImage:
    vi.fn<
      (
        format?: "png" | "jpeg",
      ) => Promise<{ data: string; mimeType: string; width: number; height: number } | null>
    >(),
  setImage: vi.fn<(base64Image: string) => Promise<void>>(),
}));

const getEnforcing = vi.hoisted(() => vi.fn(() => nativeClipboard));

vi.mock("react-native", () => ({
  TurboModuleRegistry: {
    getEnforcing,
  },
}));

import * as Clipboard from "./clipboard";

beforeEach(() => {
  nativeClipboard.getString.mockReset();
  nativeClipboard.setString.mockReset();
  nativeClipboard.hasImage.mockReset();
  nativeClipboard.getImage.mockReset();
  nativeClipboard.setImage.mockReset();
});

describe("GPUI clipboard adapter", () => {
  test("binds to the Clipboard TurboModule", () => {
    expect(getEnforcing).toHaveBeenCalledWith("Clipboard");
  });

  test("preserves text clipboard operations", async () => {
    nativeClipboard.getString.mockResolvedValue("hello");
    await expect(Clipboard.getStringAsync()).resolves.toBe("hello");
    await expect(Clipboard.hasStringAsync()).resolves.toBe(true);

    nativeClipboard.getString.mockResolvedValue("");
    await expect(Clipboard.hasStringAsync()).resolves.toBe(false);

    await expect(Clipboard.setStringAsync("world")).resolves.toBe(true);
    expect(nativeClipboard.setString).toHaveBeenCalledWith("world");
  });

  test("delegates hasImageAsync to the native Clipboard module", async () => {
    nativeClipboard.hasImage.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(Clipboard.hasImageAsync()).resolves.toBe(true);
    await expect(Clipboard.hasImageAsync()).resolves.toBe(false);
    expect(nativeClipboard.hasImage).toHaveBeenCalledTimes(2);
  });

  test("returns a data URL and size from getImageAsync without double-prefixing", async () => {
    nativeClipboard.getImage.mockResolvedValueOnce({
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
      width: 12,
      height: 8,
    });

    await expect(Clipboard.getImageAsync({ format: "png" })).resolves.toEqual({
      data: "data:image/png;base64,iVBORw0KGgo=",
      size: { width: 12, height: 8 },
    });
    expect(nativeClipboard.getImage).toHaveBeenCalledWith("png");

    nativeClipboard.getImage.mockResolvedValueOnce({
      data: "/9j/4AAQ",
      mimeType: "image/jpeg",
      width: 24,
      height: 16,
    });

    await expect(Clipboard.getImageAsync({ format: "jpeg", jpegQuality: 0.8 })).resolves.toEqual({
      data: "data:image/jpeg;base64,/9j/4AAQ",
      size: { width: 24, height: 16 },
    });
    expect(nativeClipboard.getImage).toHaveBeenCalledWith("jpeg");
  });

  test("calls native getImage with no format argument when options are omitted", async () => {
    nativeClipboard.getImage.mockResolvedValueOnce(null);

    await expect(Clipboard.getImageAsync()).resolves.toBeNull();
    expect(nativeClipboard.getImage).toHaveBeenCalledWith();
  });

  test("returns null from getImageAsync when the clipboard image is missing", async () => {
    nativeClipboard.getImage.mockResolvedValueOnce(null);

    await expect(Clipboard.getImageAsync({ format: "png" })).resolves.toBeNull();
  });

  test("satisfies readClipboardImage with a single data URL prefix", async () => {
    nativeClipboard.hasImage.mockResolvedValueOnce(true);
    nativeClipboard.getImage.mockResolvedValueOnce({
      data: "AAEC",
      mimeType: "image/png",
      width: 2,
      height: 1,
    });

    await expect(readClipboardImage(Clipboard)).resolves.toEqual({
      source: { kind: "data_url", dataUrl: "data:image/png;base64,AAEC" },
      mimeType: "image/png",
      fileName: "clipboard.png",
    });
  });

  test("delegates setImageAsync to the native Clipboard module and propagates errors", async () => {
    nativeClipboard.setImage.mockResolvedValueOnce(undefined);
    await expect(Clipboard.setImageAsync("data:image/png;base64,AAEC")).resolves.toBeUndefined();
    expect(nativeClipboard.setImage).toHaveBeenCalledWith("data:image/png;base64,AAEC");

    nativeClipboard.setImage.mockRejectedValueOnce(new Error("invalid image"));
    await expect(Clipboard.setImageAsync("not-base64")).rejects.toThrow("invalid image");
  });
});
