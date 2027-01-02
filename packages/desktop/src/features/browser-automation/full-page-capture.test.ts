import { describe, expect, test } from "vitest";
import {
  captureFullPage,
  FullPageCaptureUnsupportedError,
  type FullPageCaptureImage,
  type FullPageCaptureTarget,
} from "./full-page-capture.js";

function fakePage(input: {
  viewport: { width: number; height: number };
  content: { width: number; height: number };
  scrollY?: number;
  failTile?: number;
  transparentTile?: number;
  transparentAll?: boolean;
}) {
  const { viewport, content } = input;
  let scroll = { x: 0, y: input.scrollY ?? 0 };
  let restored = { ...scroll };
  const fixedVisibility: boolean[] = [];
  const scripts: string[] = [];
  let tiles = 0;
  const image = (bitmap: Uint8Array, size: { width: number; height: number }) => ({
    getSize: () => size,
    toBitmap: () => bitmap,
    toPNG: () => bitmap,
  });
  const target: FullPageCaptureTarget = {
    async executeJavaScript(code: string): Promise<unknown> {
      scripts.push(code);
      if (code.includes("scroll-snap-type: none")) {
        restored = { ...scroll };
        return { width: viewport.width, height: viewport.height, x: scroll.x, y: scroll.y };
      }
      if (code.includes("state.style.remove()")) {
        scroll = { ...restored };
        return true;
      }
      if (code.includes("entry.visibility") || code.includes('"hidden", "important"')) {
        fixedVisibility.push(!code.includes('"hidden", "important"'));
        return true;
      }
      if (code.includes("scrollingElement.scrollTop = ") && !code.includes("state.scrollY")) {
        const left = /scrollLeft = (\d+)/.exec(code);
        const top = /scrollTop = (\d+)/.exec(code);
        scroll = { x: Number(left?.[1] ?? 0), y: Number(top?.[1] ?? 0) };
        return scroll;
      }
      return scroll;
    },
    invalidate() {},
    async sendDebugCommand(command: string, params?: Record<string, unknown>): Promise<unknown> {
      if (command === "Page.getLayoutMetrics") {
        return { cssContentSize: content };
      }
      if (command === "Page.captureScreenshot") {
        if (params?.captureBeyondViewport !== false) {
          throw new Error("full-page tiles must capture the visible viewport");
        }
        tiles += 1;
        if (input.failTile === tiles) throw new Error("UnknownVizError");
        return { data: Buffer.from(`tile:${scroll.x}:${scroll.y}`).toString("base64") };
      }
      return {};
    },
    createImageFromPng(dataBase64: string): FullPageCaptureImage {
      const [x, y] = Buffer.from(dataBase64, "base64").toString().split(":").slice(1).map(Number);
      const bitmap = new Uint8Array(viewport.width * viewport.height * 4);
      const transparent = input.transparentAll === true || input.transparentTile === tiles;
      for (let row = 0; row < viewport.height; row += 1) {
        for (let column = 0; column < viewport.width; column += 1) {
          const index = (row * viewport.width + column) * 4;
          bitmap[index] = x + column;
          bitmap[index + 1] = (y + row) >> 8;
          bitmap[index + 2] = (y + row) & 0xff;
          bitmap[index + 3] = transparent ? 0 : 255;
        }
      }
      return image(bitmap, viewport);
    },
    createImageFromBitmap(bitmap, size) {
      return image(bitmap, size);
    },
  };
  return { target, fixedVisibility, tiles: () => tiles, scroll: () => scroll, scripts };
}

function pixelAt(bitmap: Uint8Array, width: number, x: number, y: number) {
  const index = (y * width + x) * 4;
  return { x: bitmap[index], y: (bitmap[index + 1] << 8) | bitmap[index + 2] };
}

describe("captureFullPage", () => {
  test("stitches a multi-column page from per-viewport tiles and restores scroll", async () => {
    const page = fakePage({
      viewport: { width: 100, height: 80 },
      content: { width: 150, height: 170 },
      scrollY: 24,
    });

    const result = await captureFullPage(page.target);

    expect(result.getSize()).toEqual({ width: 150, height: 170 });
    const bitmap = result.toBitmap();
    expect(bitmap.length).toBe(150 * 170 * 4);
    expect(pixelAt(bitmap, 150, 10, 10)).toEqual({ x: 10, y: 10 });
    expect(pixelAt(bitmap, 150, 130, 20)).toEqual({ x: 130, y: 20 });
    expect(pixelAt(bitmap, 150, 20, 160)).toEqual({ x: 20, y: 160 });
    expect(pixelAt(bitmap, 150, 140, 165)).toEqual({ x: 140, y: 165 });
    expect(page.tiles()).toBe(6);
    expect(page.scroll()).toEqual({ x: 0, y: 24 });
    expect(page.fixedVisibility).toEqual([true, false, false, false, false, false]);
  });

  test("rejects pages that need more than 128 tiles", async () => {
    const page = fakePage({
      viewport: { width: 100, height: 80 },
      content: { width: 100, height: 80 * 129 },
    });

    await expect(captureFullPage(page.target)).rejects.toBeInstanceOf(
      FullPageCaptureUnsupportedError,
    );
    await expect(captureFullPage(page.target)).rejects.toThrow(
      "Full-page screenshot requires 129 tiles; the maximum is 128.",
    );
  });

  test("restores scroll and inline styles when a tile capture throws", async () => {
    const page = fakePage({
      viewport: { width: 100, height: 80 },
      content: { width: 100, height: 160 },
      scrollY: 32,
      failTile: 2,
    });

    await expect(captureFullPage(page.target)).rejects.toThrow("UnknownVizError");
    expect(page.scroll()).toEqual({ x: 0, y: 32 });
    const restore = await page.target.executeJavaScript("state.style.remove()");
    expect(restore).toBe(true);
  });

  test("keeps a transparent tile when other tiles contain painted pixels", async () => {
    const page = fakePage({
      viewport: { width: 100, height: 80 },
      content: { width: 100, height: 160 },
      transparentTile: 2,
    });

    const result = await captureFullPage(page.target);

    expect(result.getSize()).toEqual({ width: 100, height: 160 });
    const bitmap = result.toBitmap();
    expect(pixelAt(bitmap, 100, 10, 10)).toEqual({ x: 10, y: 10 });
    expect(bitmap[(85 * 100 + 10) * 4 + 3]).toBe(0);
  });

  test("rejects pages whose composed image has no painted pixels", async () => {
    const page = fakePage({
      viewport: { width: 100, height: 80 },
      content: { width: 100, height: 160 },
      transparentAll: true,
    });

    await expect(captureFullPage(page.target)).rejects.toThrow(
      "Page.captureScreenshot returned no painted frame",
    );
  });

  test("stops capturing and restores the page when the signal is aborted", async () => {
    const page = fakePage({
      viewport: { width: 100, height: 80 },
      content: { width: 100, height: 160 },
      scrollY: 24,
    });
    const controller = new AbortController();
    const executeJavaScript = page.target.executeJavaScript.bind(page.target);
    page.target.executeJavaScript = async (code: string) => {
      if (code.includes("scrollTop = 80")) {
        controller.abort();
      }
      return executeJavaScript(code);
    };

    await expect(captureFullPage(page.target, { signal: controller.signal })).rejects.toThrow(
      "Full-page screenshot was aborted.",
    );
    expect(page.tiles()).toBe(1);
    expect(page.scroll()).toEqual({ x: 0, y: 24 });
    expect(page.scripts.some((code) => code.includes("state.style.remove()"))).toBe(true);
  });
});
