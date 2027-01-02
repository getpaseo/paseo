import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  connectGpuiDriver,
  scanPixels,
  type ElementCapture,
  type GpuiDriver,
  type PixelBounds,
} from "./driver-client";

// Runs the daemon-free right- and center-aligned Markdown table selection & link hit-test
// regression scene in the compiled GPUI binary. Bundle
// aligned-text-selection-regression.fixture.js, launch the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass
// PASEO_GPUI_TEST_URL / PASEO_GPUI_TEST_TOKEN / PASEO_GPUI_TEST_SCENE=aligned-text-selection.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const enabled = Boolean(endpoint) && process.env.PASEO_GPUI_TEST_SCENE === "aligned-text-selection";
const artifacts = path.resolve(import.meta.dirname, "../../../.artifacts/gpui/aligned-text");

let driver: GpuiDriver;

beforeAll(async () => {
  if (!enabled) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  mkdirSync(artifacts, { recursive: true });
  driver = await connectGpuiDriver({ endpoint: endpoint!, token, settleMs: 400 });
});

afterAll(() => driver?.close());

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface XSpan {
  minX: number;
  maxX: number;
}

interface TableGeometry {
  originX: number;
  originY: number;
  scale: number;
  cols: [number, number, number, number];
  rows: [number, number, number, number, number, number];
}

const isBorder = (r: number, g: number, b: number) =>
  Math.abs(r - 0x94) < 18 && Math.abs(g - 0xa3) < 18 && Math.abs(b - 0xb8) < 18;
const isDarkInk = (r: number, g: number, b: number) => r < 90 && g < 90 && b < 90;
const isLinkInk = (r: number, g: number, b: number) => b - r > 80 && r < 90;
const isHighlight = (r: number, g: number, b: number) => r > 220 && g < 60 && b > 220;

function clusterIndices(indices: number[]): number[] {
  const centers: number[] = [];
  let start = indices[0];
  let prev = indices[0];
  for (let i = 1; i <= indices.length; i++) {
    const value = indices[i];
    if (value !== undefined && value <= prev + 2) {
      prev = value;
      continue;
    }
    if (start !== undefined && prev !== undefined) {
      centers.push((start + prev) / 2);
    }
    start = value;
    prev = value;
  }
  return centers;
}

function detectTableGeometry(
  img: ElementCapture,
  frame: { x: number; y: number; width: number },
): TableGeometry {
  const scale = img.width / frame.width;
  const colCounts = Array.from({ length: img.width }, () => 0);
  const rowCounts = Array.from({ length: img.height }, () => 0);

  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * img.channels;
      if (isBorder(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!)) {
        colCounts[x]!++;
        rowCounts[y]!++;
      }
    }
  }

  const vLines = clusterIndices(
    colCounts.flatMap((count, x) => (count > img.height * 0.6 ? [x] : [])),
  );
  const hLines = clusterIndices(
    rowCounts.flatMap((count, y) => (count > img.width * 0.6 ? [y] : [])),
  );

  if (vLines.length !== 4 || hLines.length !== 6) {
    throw new Error(
      `Expected 4 vertical and 6 horizontal table borders; got v=${JSON.stringify(vLines)} h=${JSON.stringify(hLines)}`,
    );
  }

  return {
    originX: frame.x,
    originY: frame.y,
    scale,
    cols: vLines as [number, number, number, number],
    rows: hLines as [number, number, number, number, number, number],
  };
}

function cellRectPx(geom: TableGeometry, row: number, col: number): Rect {
  const inset = Math.max(2, Math.round(3 * geom.scale));
  return {
    left: Math.floor(geom.cols[col]! + inset),
    top: Math.floor(geom.rows[row]! + inset),
    right: Math.ceil(geom.cols[col + 1]! - inset),
    bottom: Math.ceil(geom.rows[row + 1]! - inset),
  };
}

function boundsInRect(
  img: ElementCapture,
  rect: Rect,
  pred: (r: number, g: number, b: number) => boolean,
): PixelBounds {
  const { bounds } = scanPixels(
    img,
    (r, g, b, x, y) =>
      x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom && pred(r, g, b),
  );
  if (!bounds) {
    throw new Error(`No matching pixels found in rect ${JSON.stringify(rect)}`);
  }
  return bounds;
}

function findInkSpans(
  img: ElementCapture,
  rect: Rect,
  expectedCount: number,
  maxGapPx: number,
): XSpan[] {
  const raw: XSpan[] = [];
  let start: number | null = null;
  for (let x = rect.left; x <= rect.right; x++) {
    let hasInk = false;
    for (let y = rect.top; y <= rect.bottom; y++) {
      const i = (y * img.width + x) * img.channels;
      if (isDarkInk(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!)) {
        hasInk = true;
        break;
      }
    }
    if (hasInk) {
      if (start === null) start = x;
    } else if (start !== null) {
      raw.push({ minX: start, maxX: x - 1 });
      start = null;
    }
  }
  if (start !== null) {
    raw.push({ minX: start, maxX: rect.right });
  }

  const merged: XSpan[] = [];
  for (const span of raw) {
    const previous = merged.at(-1);
    if (previous && span.minX - previous.maxX - 1 <= maxGapPx) {
      previous.maxX = span.maxX;
    } else {
      merged.push({ ...span });
    }
  }
  if (merged.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} ink spans in rect ${JSON.stringify(rect)} (maxGapPx=${maxGapPx}); got ${JSON.stringify(merged)}`,
    );
  }
  return merged;
}

function toWindowPoint(geom: TableGeometry, pxX: number, pxY: number) {
  return {
    x: geom.originX + pxX / geom.scale,
    y: geom.originY + pxY / geom.scale,
  };
}

function expectHighlightCoversSpan(hl: PixelBounds, span: XSpan, row: Rect, scale: number) {
  const tol = 6 * scale;
  expect(Math.abs(hl.minX - span.minX)).toBeLessThan(tol);
  expect(Math.abs(hl.maxX - span.maxX)).toBeLessThan(tol);
  expect(hl.minY).toBeGreaterThanOrEqual(row.top);
  expect(hl.maxY).toBeLessThanOrEqual(row.bottom);
}

async function clickAt(point: { x: number; y: number }, clickCount: number) {
  await driver.request("mouseDown", { ...point, clickCount });
  await driver.request("mouseUp", point);
}

async function copySelection(): Promise<string> {
  await driver.request("setClipboardText", { text: "" });
  await driver.pressKey("secondary-c");
  await expect.poll(driver.clipboardText, { timeout: 5_000 }).toBeTruthy();
  return (await driver.clipboardText())!;
}

async function captureTable(tag: number, name: string): Promise<ElementCapture> {
  const img = await driver.captureElement(tag);
  writeFileSync(path.join(artifacts, `${name}.png`), img.bytes);
  return img;
}

async function clearSelectionAndWait(tag: number) {
  const outside = await driver.nodeWithId("clear-outside", true);
  await driver.click(outside.tag);
  await expect
    .poll(async () => scanPixels(await driver.captureElement(tag), isHighlight).count, {
      timeout: 5_000,
    })
    .toBe(0);
}

async function waitForHighlight(tag: number, name: string): Promise<PixelBounds> {
  let latest: PixelBounds | null = null;
  await expect
    .poll(
      async () => {
        const img = await driver.captureElement(tag);
        latest = scanPixels(img, isHighlight).bounds;
        return latest !== null;
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  await captureTable(tag, name);
  return latest!;
}

async function readPressedLinks(): Promise<string[]> {
  const node = await driver.nodeWithId("pressed-links", true);
  return JSON.parse(await driver.getText(node.tag)) as string[];
}

test.skipIf(!enabled)(
  "right- and center-aligned Markdown table cells hit-test, highlight, copy, and open links accurately",
  async () => {
    const view = await driver.nodeWithId("aligned-table-md", true);
    const [match] = await driver.query("testID", "aligned-table-md", { exact: true });
    expect(match).toBeDefined();

    const baseline = await captureTable(view.tag, "01-baseline");
    const geom = detectTableGeometry(baseline, match!.frame);

    // Sanity-check that the table is wide enough for right-alignment to diverge sharply from x=0.
    const priceCell = cellRectPx(geom, 1, 2); // Row 1 ("Half ribs promo | Center Word | $5.27"), Col 2
    const priceInk = boundsInRect(baseline, priceCell, isDarkInk);
    const priceCellWidth = priceCell.right - priceCell.left;
    expect(priceInk.minX - priceCell.left).toBeGreaterThan(priceCellWidth * 0.5);

    const [, digit5Span, , digit2Span, digit7Span] = findInkSpans(baseline, priceCell, 5, 0);
    const priceMidY = (priceInk.minY + priceInk.maxY) / 2;

    // Click inside the left half of '5' and center of '2': closest_index snaps to the nearest
    // caret boundary, and word_around expands `next` on punctuation boundaries (like '.').
    const digit5X = digit5Span!.minX + (digit5Span!.maxX - digit5Span!.minX) * 0.1;
    const digit2X = (digit2Span!.minX + digit2Span!.maxX) / 2;

    // 1. Double-clicking '5' in right-aligned "$5.27" selects "5" (NOT "$" or "27") with highlight on '5'.
    await clickAt(toWindowPoint(geom, digit5X, priceMidY), 2);
    expect(await copySelection()).toBe("5");
    const hl5 = await waitForHighlight(view.tag, "02-double-click-5");
    expectHighlightCoversSpan(hl5, digit5Span!, priceCell, geom.scale);

    // 2. Double-clicking '2' in right-aligned "$5.27" selects "27" with highlight on "27".
    await clearSelectionAndWait(view.tag);
    await clickAt(toWindowPoint(geom, digit2X, priceMidY), 2);
    expect(await copySelection()).toBe("27");
    const hl27 = await waitForHighlight(view.tag, "03-double-click-27");
    expectHighlightCoversSpan(
      hl27,
      { minX: digit2Span!.minX, maxX: digit7Span!.maxX },
      priceCell,
      geom.scale,
    );

    // 3. Triple-clicking right-aligned "$5.27" selects "$5.27" with highlight aligned over glyphs.
    await clearSelectionAndWait(view.tag);
    await clickAt(toWindowPoint(geom, digit5X, priceMidY), 3);
    expect(await copySelection()).toBe("$5.27");
    const hlAll = await waitForHighlight(view.tag, "04-triple-click-price");
    expectHighlightCoversSpan(
      hlAll,
      { minX: priceInk.minX, maxX: priceInk.maxX },
      priceCell,
      geom.scale,
    );

    // 4. Double-clicking each word in center-aligned "Center Word" selects and highlights that word.
    const centerCell = cellRectPx(geom, 1, 1);
    const centerInk = boundsInRect(baseline, centerCell, isDarkInk);
    const centerMidY = (centerInk.minY + centerInk.maxY) / 2;
    const centerLeftGap = centerInk.minX - centerCell.left;
    const centerRightGap = centerCell.right - centerInk.maxX;
    expect(Math.abs(centerLeftGap - centerRightGap)).toBeLessThan(20 * geom.scale);

    const [centerWordSpan, secondWordSpan] = findInkSpans(
      baseline,
      centerCell,
      2,
      Math.round(5 * geom.scale),
    );

    await clearSelectionAndWait(view.tag);
    await clickAt(
      toWindowPoint(geom, (centerWordSpan!.minX + centerWordSpan!.maxX) / 2, centerMidY),
      2,
    );
    expect(await copySelection()).toBe("Center");
    const hlCenter = await waitForHighlight(view.tag, "05-center-first-word");
    expectHighlightCoversSpan(hlCenter, centerWordSpan!, centerCell, geom.scale);

    await clearSelectionAndWait(view.tag);
    await clickAt(
      toWindowPoint(geom, (secondWordSpan!.minX + secondWordSpan!.maxX) / 2, centerMidY),
      2,
    );
    expect(await copySelection()).toBe("Word");
    const hlWord = await waitForHighlight(view.tag, "06-center-second-word");
    expectHighlightCoversSpan(hlWord, secondWordSpan!, centerCell, geom.scale);

    // 5. Empty left padding of a right-aligned link cell does NOT fire onLinkPress, while clicking
    //    the painted right-aligned link glyphs does. Clicks share one FIFO event queue and record
    //    distinct URLs, so a delayed padding press cannot masquerade as the glyph press.
    const paddingLinkCell = cellRectPx(geom, 3, 2); // Row 3 ("Padding row | Spacer | [Other]")
    const paddingLinkInk = boundsInRect(baseline, paddingLinkCell, isLinkInk);
    expect(paddingLinkInk.minX - paddingLinkCell.left).toBeGreaterThan(
      (paddingLinkCell.right - paddingLinkCell.left) * 0.5,
    );

    const docsLinkCell = cellRectPx(geom, 4, 2); // Row 4 ("Guide row | Alpha Beta | [Docs]")
    const docsLinkInk = boundsInRect(baseline, docsLinkCell, isLinkInk);
    expect(docsLinkInk.minX - docsLinkCell.left).toBeGreaterThan(
      (docsLinkCell.right - docsLinkCell.left) * 0.5,
    );

    await clearSelectionAndWait(view.tag);
    await clickAt(
      toWindowPoint(
        geom,
        paddingLinkCell.left + 12 * geom.scale,
        (paddingLinkInk.minY + paddingLinkInk.maxY) / 2,
      ),
      1,
    );
    await clickAt(
      toWindowPoint(
        geom,
        (docsLinkInk.minX + docsLinkInk.maxX) / 2,
        (docsLinkInk.minY + docsLinkInk.maxY) / 2,
      ),
      1,
    );
    await expect.poll(readPressedLinks, { timeout: 5_000 }).toEqual(["https://example.com/price"]);
  },
  60_000,
);
