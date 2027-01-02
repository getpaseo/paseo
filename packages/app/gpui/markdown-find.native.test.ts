import { mkdirSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import sharp from "sharp";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  connectGpuiDriver,
  scanPixels,
  type ElementCapture,
  type GpuiDriver,
} from "./driver-client";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const findFixture = process.env.PASEO_GPUI_TEST_SCENE === "markdown-find";
const artifacts = path.resolve(import.meta.dirname, "../../../.artifacts/gpui/markdown-find");

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !findFixture) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  mkdirSync(artifacts, { recursive: true });
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

interface ActiveRect {
  top: number;
  left: number;
  width: number;
  height: number;
  inScroller: boolean;
}

interface Report {
  events: number;
  count?: number;
  query?: string;
  activeIndex?: number;
  activeRect?: ActiveRect;
}

async function report(id: string): Promise<Report> {
  const node = await driver.nodeWithId(`${id}-report`, true);
  return JSON.parse(await driver.getText(node.tag)) as Report;
}

/** Waits for the case's rectangle, and for it to move off `previous`. */
async function activeRect(id: string, previous?: ActiveRect): Promise<ActiveRect> {
  await expect
    .poll(async () => {
      const rect = (await report(id)).activeRect;
      return rect !== undefined && !isDeepStrictEqual(rect, previous);
    })
    .toBe(true);
  return (await report(id)).activeRect!;
}

async function press(testID: string) {
  await driver.click((await driver.nodeWithId(testID, true)).tag);
}

/** The fill painted behind the active match. */
function isMatch(r: number, g: number, b: number) {
  return Math.abs(r - 0xc0) < 8 && Math.abs(g - 0x96) < 8 && Math.abs(b - 0x64) < 8;
}

/** The text painted over it. */
function isMatchText(r: number, g: number, b: number) {
  return r < 0x50 && g < 0x50 && b < 0x50;
}

type Color = (r: number, g: number, b: number) => boolean;

/** The message's pixels, with the match fill's bounds in view coordinates. */
async function capture(id: string, isFill: Color = isMatch) {
  const node = await driver.nodeWithId(`${id}-md`, true);
  const image: ElementCapture = await driver.captureElement(node.tag);
  await sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: image.channels as 3 | 4 },
  })
    .png()
    .toFile(path.join(artifacts, `${id}.png`));
  const [match] = await driver.query("testID", `${id}-md`);
  const scale = image.width / match!.frame.width;
  const fill = scanPixels(image, isFill);
  const bounds = fill.bounds && {
    left: fill.bounds.minX / scale,
    top: fill.bounds.minY / scale,
    right: (fill.bounds.maxX + 1) / scale,
    bottom: (fill.bounds.maxY + 1) / scale,
  };
  return { image, bounds, width: match!.frame.width, height: match!.frame.height };
}

/** The capture once the match fill is inside `rect`. */
async function painted(id: string, rect: ActiveRect, isFill: Color = isMatch) {
  await expect
    .poll(async () => {
      const { bounds } = await capture(id, isFill);
      return (
        bounds !== null &&
        bounds.left >= rect.left - 1.5 &&
        bounds.right <= rect.left + rect.width + 1.5 &&
        bounds.top >= rect.top - 1.5 &&
        bounds.bottom <= rect.top + rect.height + 1.5
      );
    })
    .toBe(true);
  return capture(id, isFill);
}

/** How many of the capture's pixels inside `rect`, clear of its edges, are `isColor`. */
function countInside(
  { image, width }: Awaited<ReturnType<typeof capture>>,
  rect: ActiveRect,
  isColor: Color,
) {
  const scale = image.width / width;
  return scanPixels(
    image,
    (r, g, b, x, y) =>
      x >= (rect.left + 1) * scale &&
      x < (rect.left + rect.width - 1) * scale &&
      y >= (rect.top + 1) * scale &&
      y < (rect.top + rect.height - 1) * scale &&
      isColor(r, g, b),
  ).count;
}

const native = test.skipIf(!endpoint || !findFixture);
native("reports the count and paints only the active match where it says", async () => {
  await expect.poll(async () => (await report("words")).count).toBe(3);
  let rect: ActiveRect | undefined;
  for (let active = 0; active < 3; active++) {
    if (active > 0) await press("words-next");
    rect = await activeRect("words", rect);
    await painted("words", rect);
    expect(rect.inScroller).toBe(false);
    expect(await report("words")).toMatchObject({ query: "hello", activeIndex: active });
  }
});

native("clearing the search leaves the message the size it was", async () => {
  const before = await painted("words", await activeRect("words"));
  await press("words-toggle");
  await expect.poll(async () => (await capture("words")).bounds).toBeNull();
  const cleared = await capture("words");
  expect([cleared.width, cleared.height]).toEqual([before.width, before.height]);
});

native("paints over an inline code chip", async () => {
  const rect = await activeRect("prose");
  const { bounds } = await painted("prose", rect);
  expect(bounds!.right - bounds!.left).toBeGreaterThan(rect.width - 3);
});

native("stops at the end of a hard-broken line", async () => {
  const { bounds, width } = await painted("hard-break", await activeRect("hard-break"));
  expect(bounds!.right).toBeLessThan(width / 2);
});

native("has no rectangle without an active index", async () => {
  await expect.poll(async () => (await report("unset")).count).toBe(2);
  expect((await report("unset")).activeRect).toBeUndefined();
  expect(await report("unset")).toMatchObject({ query: "needle" });
  expect((await report("unset")).activeIndex).toBeUndefined();
  expect((await capture("unset")).bounds).toBeNull();
  await press("unset-next");
  await activeRect("unset");
  await press("unset-next");
  await press("unset-next");
  await expect.poll(async () => (await report("unset")).activeIndex).toBe(2);
  expect((await report("unset")).activeRect).toBeUndefined();
});

native.each(["comment-light", "comment-dark"])("keeps a muted comment readable: %s", async (id) => {
  const rect = await activeRect(id);
  expect(countInside(await painted(id, rect), rect, isMatchText)).toBeGreaterThan(20);
});

native.each(["wide-code", "wide-table"])("scrolls sideways to the match: %s", async (id) => {
  const rect = await activeRect(id);
  expect(rect.inScroller).toBe(true);
  // `rect` ignores the sideways scroll, so the whole word showing is judged by its width.
  await expect
    .poll(async () => {
      const { bounds, width } = await capture(id);
      return (
        bounds !== null &&
        bounds.left > 1 &&
        bounds.right < width - 1 &&
        bounds.right - bounds.left > rect.width - 3
      );
    })
    .toBe(true);
});

native("scrolls to where a match wrapping onto the next code line starts", async () => {
  const rect = await activeRect("wrapped-code");
  // The first line of the match, at the far end of the code, not the second at its start.
  await expect
    .poll(async () => {
      const { bounds, width } = await capture("wrapped-code");
      return (
        bounds !== null &&
        bounds.top < rect.top + rect.height / 2 - 2 &&
        bounds.right < width - 1 &&
        bounds.right - bounds.left > 30
      );
    })
    .toBe(true);
});

native("paints the match in the colors the app chose", async () => {
  const chosen: Color = (r, g, b) =>
    Math.abs(r - 0x7c) < 8 && Math.abs(g - 0x3a) < 8 && Math.abs(b - 0xed) < 8;
  const rect = await activeRect("themed");
  const isWhite: Color = (r, g, b) => r > 0xe0 && g > 0xe0 && b > 0xe0;
  expect(countInside(await painted("themed", rect, chosen), rect, isWhite)).toBeGreaterThan(20);
});

native("leaves the fill clear when the app chose a transparent one", async () => {
  const rect = await activeRect("clear-fill");
  const isRed: Color = (r, g, b) => r > 0xb0 && g < 0x60 && b < 0x60;
  await expect
    .poll(async () => countInside(await capture("clear-fill"), rect, isRed))
    .toBeGreaterThan(20);
  expect((await capture("clear-fill")).bounds).toBeNull();
});

native("answers for a message scrolled out of sight", async () => {
  await expect.poll(async () => (await report("offscreen")).count).toBe(1);
  expect(await activeRect("offscreen")).toMatchObject({ inScroller: false });
});
