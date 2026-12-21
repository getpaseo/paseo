// @vitest-environment jsdom
import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const { lastPropsByTestId, getSizeMock, prefetchMock } = vi.hoisted(() => ({
  lastPropsByTestId: new Map<string, Record<string, unknown>>(),
  getSizeMock: vi.fn(),
  prefetchMock: vi.fn(),
}));

vi.mock("react-native", () => {
  const Image = Object.assign(
    React.forwardRef(function MockImage(props: Record<string, unknown>, _ref: unknown) {
      const key = typeof props.testID === "string" ? props.testID : "default";
      lastPropsByTestId.set(key, props);
      return React.createElement("img", {
        "data-testid": props.testID,
        src: (props.source as { uri?: string } | undefined)?.uri,
      });
    }),
    {
      getSize: getSizeMock,
      prefetch: prefetchMock,
    },
  );
  return { Image };
});

import { Image } from "./expo-image";

const SOURCE_A = { uri: "https://example.com/a.png" };
const SOURCE_B = { uri: "https://example.com/b.png" };
const SOURCE_C = { uri: "https://example.com/c.png" };
const SOURCE_D_LIST = [{ uri: "https://example.com/d.png" }];
const DATA_SOURCE = { uri: "data:image/png;base64,AAAA" };

afterEach(() => {
  cleanup();
  lastPropsByTestId.clear();
  getSizeMock.mockReset();
  prefetchMock.mockReset();
});

describe("GPUI expo-image adapter", () => {
  it("maps contentFit to React Native resizeMode, normalizes source, and strips expo-only props", () => {
    render(
      <Image
        source="file:///tmp/diagram.png"
        contentFit="contain"
        transition={null}
        draggable={false}
        cachePolicy="memory-disk"
        alt="Diagram"
        testID="lightbox-img"
      />,
    );

    const props = lastPropsByTestId.get("lightbox-img");
    expect(props).toBeDefined();
    expect(props!.source).toEqual({ uri: "file:///tmp/diagram.png" });
    expect(props!.resizeMode).toBe("contain");
    expect(props!.accessibilityLabel).toBe("Diagram");
    expect("contentFit" in props!).toBe(false);
    expect("transition" in props!).toBe(false);
    expect("draggable" in props!).toBe(false);
    expect("cachePolicy" in props!).toBe(false);
  });

  it("defaults resizeMode to cover and maps fill/scale-down/none accurately", () => {
    render(<Image source={SOURCE_A} testID="a" />);
    render(<Image source={SOURCE_B} contentFit="fill" testID="b" />);
    render(<Image source={SOURCE_C} contentFit="scale-down" testID="c" />);
    render(<Image source={SOURCE_D_LIST} contentFit="none" testID="d" />);

    expect(lastPropsByTestId.get("a")?.resizeMode).toBe("cover");
    expect(lastPropsByTestId.get("b")?.resizeMode).toBe("stretch");
    expect(lastPropsByTestId.get("c")?.resizeMode).toBe("center");
    expect(lastPropsByTestId.get("d")?.resizeMode).toBe("none");
    expect(lastPropsByTestId.get("d")?.source).toEqual({ uri: "https://example.com/d.png" });
  });

  it("translates onLoad and onError events to expo-image payloads", () => {
    const onLoad = vi.fn();
    const onError = vi.fn();
    render(<Image source={DATA_SOURCE} onLoad={onLoad} onError={onError} testID="events" />);

    const props = lastPropsByTestId.get("events")!;
    (props.onLoad as (event: unknown) => void)({
      nativeEvent: { source: { uri: "data:image/png;base64,AAAA", width: 800, height: 600 } },
    });
    expect(onLoad).toHaveBeenCalledWith({
      cacheType: "none",
      source: {
        url: "data:image/png;base64,AAAA",
        width: 800,
        height: 600,
        mediaType: null,
      },
    });

    (props.onError as (event: unknown) => void)({
      nativeEvent: { error: "decode failed" },
    });
    expect(onError).toHaveBeenCalledWith({ error: "decode failed" });
  });

  it("resolves natural dimensions via Image.loadAsync and matches display source selection", async () => {
    getSizeMock.mockImplementation((_uri: string, success: (w: number, h: number) => void) => {
      success(1280, 720);
    });

    await expect(Image.loadAsync("file:///tmp/shot.png")).resolves.toEqual({
      width: 1280,
      height: 720,
      scale: 1,
    });
    expect(getSizeMock).toHaveBeenCalledWith(
      "file:///tmp/shot.png",
      expect.any(Function),
      expect.any(Function),
    );

    // Display selects the first non-null entry (42), so loadAsync must not skip it and measure b.png.
    await expect(Image.loadAsync([42, { uri: "file:///tmp/b.png" }])).rejects.toThrow(
      "Missing image URI",
    );
  });

  it("rejects Image.loadAsync on zero dimensions or loader failure", async () => {
    getSizeMock.mockImplementationOnce((_uri: string, success: (w: number, h: number) => void) => {
      success(0, 0);
    });
    await expect(Image.loadAsync("file:///tmp/empty.png")).rejects.toThrow("Image has no size");

    getSizeMock.mockImplementationOnce(
      (_uri: string, _success: unknown, failure: (err: unknown) => void) => {
        failure("not found");
      },
    );
    await expect(Image.loadAsync("file:///tmp/missing.png")).rejects.toThrow("not found");
  });

  it("prefetches single or multiple URLs and omits unsupported cache-clearing operations", async () => {
    prefetchMock.mockResolvedValue(true);
    await expect(
      Image.prefetch(["https://example.com/1.png", "https://example.com/2.png"]),
    ).resolves.toBe(true);
    expect(prefetchMock).toHaveBeenCalledTimes(2);
    expect("clearDiskCache" in Image).toBe(false);
    expect("clearMemoryCache" in Image).toBe(false);
  });
});
