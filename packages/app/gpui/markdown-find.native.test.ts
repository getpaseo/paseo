import { mkdirSync } from "node:fs";
import path from "node:path";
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
  driver = await connectGpuiDriver({ endpoint, token, settleMs: 1500 });
});

afterAll(() => driver?.close());

interface Report {
  events: number;
  count?: number;
  activeRect?: { top: number; left: number; width: number; height: number; inScroller?: boolean };
}

async function report(id: string): Promise<Report> {
  const node = await driver.nodeWithId(`${id}-report`, true);
  return JSON.parse(await driver.getText(node.tag)) as Report;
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

/** The message's pixels, with the match fill's bounds in view coordinates. */
async function capture(id: string) {
  const node = await driver.nodeWithId(`${id}-md`, true);
  const image: ElementCapture = await driver.captureElement(node.tag);
  await sharp(image.data, {
    raw: { width: image.width, height: image.height, channels: image.channels as 3 | 4 },
  })
    .png()
    .toFile(path.join(artifacts, `${id}.png`));
  const [match] = await driver.query("testID", `${id}-md`);
  const scale = image.width / match!.frame.width;
  const fill = scanPixels(image, isMatch);
  const bounds = fill.bounds && {
    left: fill.bounds.minX / scale,
    top: fill.bounds.minY / scale,
    right: (fill.bounds.maxX + 1) / scale,
    bottom: (fill.bounds.maxY + 1) / scale,
  };
  return { image, bounds, width: match!.frame.width, height: match!.frame.height };
}

const native = test.skipIf(!endpoint || !findFixture);

native("reports the count and paints only the active match where it says", async () => {
  await expect.poll(async () => (await report("words")).count).toBe(3);
  const rects: NonNullable<Report["activeRect"]>[] = [];
  for (let active = 0; active < 3; active++) {
    if (active > 0) await press("words-next");
    await expect
      .poll(async () => (await report("words")).activeRect)
      .not.toEqual(rects.at(-1) ?? null);
    const rect = (await report("words")).activeRect!;
    rects.push(rect);
    const { bounds } = await capture("words");
    expect(bounds!.left).toBeGreaterThanOrEqual(rect.left - 1.5);
    expect(bounds!.right).toBeLessThanOrEqual(rect.left + rect.width + 1.5);
    expect(bounds!.top).toBeGreaterThanOrEqual(rect.top - 1.5);
    expect(bounds!.bottom).toBeLessThanOrEqual(rect.top + rect.height + 1.5);
    expect(rect.inScroller).toBe(false);
  }
});

native("moving the match leaves the message the size it was", async () => {
  const before = await capture("words");
  await press("words-toggle");
  await expect.poll(async () => (await capture("words")).bounds).toBeNull();
  const cleared = await capture("words");
  expect([cleared.width, cleared.height]).toEqual([before.width, before.height]);
});

native("paints over an inline code chip", async () => {
  const rect = (await report("prose")).activeRect!;
  const { bounds } = await capture("prose");
  expect(bounds!.right - bounds!.left).toBeGreaterThan(rect.width - 3);
});

native("stops at the end of a hard-broken line", async () => {
  await expect.poll(async () => (await report("hard-break")).count).toBe(1);
  const { bounds, width } = await capture("hard-break");
  expect(bounds!.right).toBeLessThan(width / 2);
});

native("has no rectangle without an active index", async () => {
  expect(await report("unset")).toMatchObject({ count: 2 });
  expect((await report("unset")).activeRect).toBeUndefined();
  expect((await capture("unset")).bounds).toBeNull();
  await press("unset-next");
  await expect.poll(async () => (await report("unset")).activeRect).toBeDefined();
  await press("unset-next");
  await press("unset-next");
  await expect.poll(async () => (await report("unset")).activeRect).toBeUndefined();
});

native.each(["comment-light", "comment-dark"])("keeps a muted comment readable: %s", async (id) => {
  const rect = (await report(id)).activeRect!;
  const { image, width } = await capture(id);
  const scale = image.width / width;
  const text = scanPixels(
    image,
    (r, g, b, x, y) =>
      x >= (rect.left + 1) * scale &&
      x < (rect.left + rect.width - 1) * scale &&
      y >= (rect.top + 1) * scale &&
      y < (rect.top + rect.height - 1) * scale &&
      isMatchText(r, g, b),
  );
  expect(text.count).toBeGreaterThan(20);
});

native.each(["wide-code", "wide-table"])("scrolls sideways to the match: %s", async (id) => {
  await expect.poll(async () => (await report(id)).activeRect?.inScroller).toBe(true);
  await expect.poll(async () => (await capture(id)).bounds).not.toBeNull();
  const { bounds, width } = await capture(id);
  // The whole word is in view, not clipped at either edge.
  expect(bounds!.left).toBeGreaterThan(1);
  expect(bounds!.right).toBeLessThan(width - 1);
  expect(bounds!.right - bounds!.left).toBeGreaterThan((await report(id)).activeRect!.width - 3);
});

native("answers for a message scrolled out of sight", async () => {
  await expect.poll(async () => (await report("offscreen")).count).toBe(1);
  expect((await report("offscreen")).activeRect).toMatchObject({ inScroller: false });
});
