import { afterAll, beforeAll, expect, test } from "vitest";
import sharp from "sharp";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  connectGpuiDriver,
  scanPixels,
  type GpuiDriver,
  type PixelPredicate,
} from "./driver-client";
import { MAGENTA_RING_PNG_DATA_URI, RED_PNG_DATA_URI } from "./markdown-image-fixtures";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const markdownFixture = process.env.PASEO_GPUI_TEST_SCENE === "markdown";
const driverLogPath = process.env.PASEO_GPUI_DRIVER_LOG;

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token, settleMs: 800 });
});

afterAll(() => driver?.close());

async function nodeWithId(testID: string) {
  return driver.nodeWithId(testID, true);
}

function captureRaw(tag: number) {
  return driver.captureElement(tag);
}

function diffPixelCount(
  a: { data: Buffer; width: number; height: number; channels: number },
  b: { data: Buffer; width: number; height: number; channels: number },
  xMax = Math.min(a.width, b.width),
) {
  const w = Math.min(a.width, b.width, xMax);
  const h = Math.min(a.height, b.height);
  let diff = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ia = (y * a.width + x) * a.channels;
      const ib = (y * b.width + x) * b.channels;
      if (
        Math.abs(a.data[ia]! - b.data[ib]!) > 12 ||
        Math.abs(a.data[ia + 1]! - b.data[ib + 1]!) > 12 ||
        Math.abs(a.data[ia + 2]! - b.data[ib + 2]!) > 12
      ) {
        diff++;
      }
    }
  }
  return diff;
}

type Raw = Awaited<ReturnType<typeof captureRaw>>;
interface Rgb {
  r: number;
  g: number;
  b: number;
}

function countMatchingPixels(img: Raw, pred: PixelPredicate) {
  return scanPixels(img, pred).count;
}

function pixelBounds(img: Raw, pred: PixelPredicate) {
  return scanPixels(img, pred).bounds;
}

function isNearColor({
  img,
  x,
  y,
  target,
  tolerance,
}: {
  img: Raw;
  x: number;
  y: number;
  target: Rgb;
  tolerance: number;
}): boolean {
  const i = (y * img.width + x) * img.channels;
  return (
    Math.abs(img.data[i]! - target.r) <= tolerance &&
    Math.abs(img.data[i + 1]! - target.g) <= tolerance &&
    Math.abs(img.data[i + 2]! - target.b) <= tolerance
  );
}

/**
 * Collects interior pixels matching `target` (excluding glyph and chip edges via
 * a 4-neighbor check) and clusters them into vertical rows separated by >4 px.
 */
function findChipInteriorRows({
  img,
  target,
  tolerance,
}: {
  img: Raw;
  target: Rgb;
  tolerance: number;
}): Array<Array<{ x: number; y: number }>> {
  const rows: Array<Array<{ x: number; y: number }>> = [];
  for (let y = 1; y < img.height - 1; y++) {
    for (let x = 1; x < img.width - 1; x++) {
      if (
        !isNearColor({ img, x, y, target, tolerance }) ||
        !isNearColor({ img, x: x - 1, y, target, tolerance }) ||
        !isNearColor({ img, x: x + 1, y, target, tolerance }) ||
        !isNearColor({ img, x, y: y - 1, target, tolerance }) ||
        !isNearColor({ img, x, y: y + 1, target, tolerance })
      ) {
        continue;
      }
      const last = rows[rows.length - 1];
      if (!last || y - last[last.length - 1]!.y > 4) {
        rows.push([{ x, y }]);
      } else {
        last.push({ x, y });
      }
    }
  }
  return rows;
}

function blendedChipRatio({
  img,
  points,
  target,
  tolerance,
}: {
  img: Raw;
  points: ReadonlyArray<{ x: number; y: number }>;
  target: Rgb;
  tolerance: number;
}): number {
  let blended = 0;
  for (const pt of points) {
    if (isNearColor({ img, x: pt.x, y: pt.y, target, tolerance })) {
      blended++;
    }
  }
  return blended / points.length;
}

async function dragAndWaitForChange({
  tag,
  before,
  start,
  end,
  minChangedPixels,
}: {
  tag: number;
  before: Raw;
  start: { x: number; y: number };
  end: { x: number; y: number };
  minChangedPixels: number;
}): Promise<void> {
  await driver.request("mouseDown", start);
  try {
    await driver.request("mouseMove", end);
    await expect
      .poll(async () => diffPixelCount(before, await captureRaw(tag)))
      .toBeGreaterThan(minChangedPixels);
  } finally {
    await driver.request("mouseUp", end);
  }
}

test.skipIf(!endpoint || !markdownFixture)(
  "RN <Text> bold and italic probe matches renderer font resolution",
  async () => {
    const plain = await captureRaw((await nodeWithId("probe-text-plain")).tag);
    const bold = await captureRaw((await nodeWithId("probe-text-bold")).tag);
    const italic = await captureRaw((await nodeWithId("probe-text-italic")).tag);

    const boldDiff = diffPixelCount(plain, bold);
    const italicDiff = diffPixelCount(plain, italic);
    console.log(
      `[probe-text] plain=${plain.width}x${plain.height} boldDiff=${boldDiff} italicDiff=${italicDiff}`,
    );
    expect(bold.width).toBeGreaterThan(20);
  },
  20_000,
);

test.skipIf(!endpoint || !markdownFixture)(
  "EnrichedMarkdown renders every Phase 1 block type through caller interfaces and asserts regression.png",
  async () => {
    const view = await nodeWithId("markdown-view");
    expect(view.component).toBe("EnrichedMarkdown");
    expect(view.frame?.[2] ?? 0).toBeGreaterThan(200);
    expect(view.frame?.[3] ?? 0).toBeGreaterThan(250);

    const layoutNode = await nodeWithId("markdown-layout");
    const initialLayout = JSON.parse(layoutNode.text) as { height?: number; width?: number };
    expect(initialLayout.width ?? 0).toBeGreaterThan(200);
    expect(initialLayout.height ?? 0).toBeGreaterThan(250);

    // 1. Headings scale vertically between H1 and H5.
    const h1Node = await nodeWithId("block-h1-md");
    const h5Node = await nodeWithId("block-h5-md");
    expect(h1Node.frame?.[3] ?? 0).toBeGreaterThan((h5Node.frame?.[3] ?? 0) + 4);

    // 2. Emphasis + strikethrough visibly alter rendered ink vs plain prose.
    const empPlain = await captureRaw((await nodeWithId("block-emphasis-plain")).tag);
    const empStyled = await captureRaw((await nodeWithId("block-emphasis-styled")).tag);
    expect(diffPixelCount(empPlain, empStyled)).toBeGreaterThan(30);

    // 3. Inline code paints its #e2e8f0 pill background and keeps distinct glyph pixels.
    const codePlain = await captureRaw((await nodeWithId("block-inline-code-plain")).tag);
    const codeStyled = await captureRaw((await nodeWithId("block-inline-code")).tag);
    const pillBg = (r: number, g: number, b: number) =>
      Math.abs(r - 0xe2) <= 8 && Math.abs(g - 0xe8) <= 8 && Math.abs(b - 0xf0) <= 8 && b - r >= 6;
    expect(countMatchingPixels(codePlain, pillBg)).toBeLessThan(15);
    expect(countMatchingPixels(codeStyled, pillBg)).toBeGreaterThan(150);

    // 4. Unordered and ordered lists paint distinct gutter markers.
    const ulImg = await captureRaw((await nodeWithId("block-ul")).tag);
    const ulGutterX = Math.round(ulImg.width * 0.28);
    const ulGutterInk = countMatchingPixels(
      ulImg,
      (r, g, b, x) => x < ulGutterX && r < 140 && g < 140 && b < 140,
    );
    expect(ulGutterInk).toBeGreaterThan(12);

    const ol1 = await captureRaw((await nodeWithId("block-ol-1")).tag);
    const ol8 = await captureRaw((await nodeWithId("block-ol-8")).tag);
    expect(diffPixelCount(ol1, ol8, Math.round(ol1.width * 0.3))).toBeGreaterThan(10);

    // 5. Task lists paint checked vs unchecked state and toggle via caller event.
    const taskChecked = await captureRaw((await nodeWithId("block-task-checked")).tag);
    const taskUnchecked = await captureRaw((await nodeWithId("block-task-unchecked")).tag);
    const taskGutterX = Math.round(taskChecked.width * 0.22);
    const accentBlue = (r: number, g: number, b: number, x: number) =>
      x < taskGutterX && b - r > 50 && r < 80;
    expect(countMatchingPixels(taskChecked, accentBlue)).toBeGreaterThan(40);
    expect(countMatchingPixels(taskUnchecked, accentBlue)).toBe(0);

    const taskToggleNode = await nodeWithId("block-task-toggle-md");
    await driver.click(taskToggleNode.tag);
    await expect.poll(async () => (await nodeWithId("task-event")).text).toBe("0:true:Ok");

    // 6. Blockquote paints left accent bar and tinted background.
    const bqImg = await captureRaw((await nodeWithId("block-blockquote")).tag);
    const bqBarX = Math.max(24, Math.round(bqImg.width * 0.08));
    const bqBar = countMatchingPixels(bqImg, (r, g, b, x) => x < bqBarX && b - r > 80 && r < 80);
    const bqFill = countMatchingPixels(
      bqImg,
      (r, g, b) => Math.abs(r - 0xef) < 12 && Math.abs(g - 0xf6) < 12 && b > 240,
    );
    expect(bqBar).toBeGreaterThan(40);
    expect(bqFill).toBeGreaterThan(400);

    // 7. Code block paints dark card, TypeScript header band, syntax-highlighted tokens, and fires onCodeBlockPress.
    const cbImg = await captureRaw((await nodeWithId("block-code")).tag);
    const cbSplitY = Math.round(cbImg.height * 0.42);
    const cbDarkBg = countMatchingPixels(cbImg, (r, g, b) => r < 30 && g < 40 && b < 70);
    const cbHeaderInk = countMatchingPixels(
      cbImg,
      (r, g, b, _x, y) => y < cbSplitY && (r > 90 || g > 90 || b > 100),
    );
    const cbSyntaxColors = countMatchingPixels(
      cbImg,
      (r, g, b, _x, y) =>
        y >= cbSplitY &&
        ((r > 150 && b > 200 && g < 180) || // purple keyword (#c084fc)
          (b > 200 && g > 150 && r < 120) || // cyan type (#38bdf8)
          (r > 200 && g > 150 && b < 110)), // amber number (#fbbf24)
    );
    expect(cbDarkBg).toBeGreaterThan(2000);
    expect(cbHeaderInk).toBeGreaterThan(25);
    expect(cbSyntaxColors).toBeGreaterThan(30);

    const codeNode = await nodeWithId("block-code-md");
    await driver.click(codeNode.tag);
    await expect.poll(async () => (await nodeWithId("code-event")).text).toBe("ts:21");

    // 8. Table paints header tint and blue border.
    const tableImg = await captureRaw((await nodeWithId("block-table")).tag);
    const tableHeaderFill = countMatchingPixels(
      tableImg,
      (r, g, b) => Math.abs(r - 0xdb) < 16 && Math.abs(g - 0xea) < 16 && b > 240,
    );
    const tableBorderBlue = countMatchingPixels(tableImg, (r, g, b) => b - r > 80 && r < 80);
    expect(tableHeaderFill).toBeGreaterThan(400);
    expect(tableBorderBlue).toBeGreaterThan(100);

    // 9. Capture and structurally assert regression.png for the full composite document.
    const initialComposite = await captureRaw(view.tag);
    const directory = path.resolve(import.meta.dirname, "../../../.artifacts/gpui/markdown");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "regression.png"), initialComposite.bytes);

    expect(
      countMatchingPixels(initialComposite, (r, g, b) => r < 60 && g < 60 && b < 60),
    ).toBeGreaterThan(1500);
    expect(
      countMatchingPixels(initialComposite, (r, g, b) => b - r > 60 && r < 100),
    ).toBeGreaterThan(300);
    expect(
      countMatchingPixels(
        initialComposite,
        (r, g, b) =>
          (r > 150 && b > 200 && g < 180) ||
          (g > 180 && r < 160 && b < 190) ||
          (r > 200 && g > 150 && b < 110),
      ),
    ).toBeGreaterThan(80);
    // Dark code card + blue header table bands must both exist in the composite screenshot.
    expect(
      countMatchingPixels(initialComposite, (r, g, b) => r < 25 && g < 35 && b < 60),
    ).toBeGreaterThan(2000);
    expect(
      countMatchingPixels(
        initialComposite,
        (r, g, b) => Math.abs(r - 0xdb) < 16 && Math.abs(g - 0xea) < 16 && b > 240,
      ),
    ).toBeGreaterThan(300);

    // 10. Clicking a rendered link dispatches onLinkPress with the URL.
    const linkTarget = await nodeWithId("markdown-link-target");
    expect(linkTarget.frame?.[2] ?? 0).toBeGreaterThan(40);
    expect(linkTarget.frame?.[3] ?? 0).toBeGreaterThan(10);
    await driver.click(linkTarget.tag);
    await expect
      .poll(async () => (await nodeWithId("pressed-link")).text)
      .toBe("https://example.com/docs");

    // 11. Streaming append increases layout height and paints new ink pixels in the composite screenshot.
    const streamBtn = await nodeWithId("markdown-stream-next");
    await driver.click(streamBtn.tag);
    await expect
      .poll(
        async () =>
          (JSON.parse((await nodeWithId("markdown-layout")).text) as { height?: number }).height ??
          0,
      )
      .toBeGreaterThan(initialLayout.height ?? 0);

    await expect
      .poll(async () => {
        const streamedComposite = await captureRaw(view.tag);
        if (streamedComposite.height <= initialComposite.height) return 0;
        return countMatchingPixels(
          streamedComposite,
          (r, g, b, _x, y) => y >= initialComposite.height && r < 140 && g < 140 && b < 140,
        );
      })
      .toBeGreaterThan(80);

    if (driverLogPath) {
      const invalidLines = readFileSync(driverLogPath, "utf8")
        .split("\n")
        .filter((line) => line.includes("returned an invalid measurement"));
      expect(invalidLines).toEqual([]);
    }
  },
  30_000,
);

const isRed = (r: number, g: number, b: number) => r > 190 && g < 80 && b < 80;
const isGreen = (r: number, g: number, b: number) => g > 140 && r < 80 && b < 110;
const isBlue = (r: number, g: number, b: number) => b > 200 && r < 80 && g < 130;
const isMagenta = (r: number, g: number, b: number) => r > 160 && b > 180 && g < 90;
const anyImage = (r: number, g: number, b: number) =>
  isRed(r, g, b) || isGreen(r, g, b) || isBlue(r, g, b) || isMagenta(r, g, b);
const isTextInk = (r: number, g: number, b: number) => r < 90 && g < 90 && b < 110;
const isAltLabelInk = (r: number, g: number, b: number) => r < 140 && g < 150 && b < 170;

async function solidPng(width: number, height: number, color: Rgb) {
  return sharp({ create: { width, height, channels: 3, background: color } })
    .png()
    .toBuffer();
}

test.skipIf(!endpoint || !markdownFixture)(
  "EnrichedMarkdown paints images from data, file and local HTTP URLs and falls back to alt text",
  async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "paseo-gpui-markdown-images-"));
    let server: Server | undefined;

    try {
      const filePath = path.join(directory, "green.png");
      writeFileSync(filePath, await solidPng(80, 20, { r: 22, g: 163, b: 74 }));
      const bluePng = await solidPng(80, 20, { r: 37, g: 99, b: 235 });
      const imageServer = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(bluePng);
      });
      server = imageServer;
      await new Promise<void>((resolve, reject) => {
        imageServer.once("error", reject);
        imageServer.listen(0, "127.0.0.1", resolve);
      });

      // The fixture's image frame is 320x120 and the pictures are 4:1, so contain letterboxes them top and bottom instead of stretching them.
      const expectContainedWideImage = async (
        testID: string,
        color: (r: number, g: number, b: number) => boolean,
      ) => {
        await expect
          .poll(async () => {
            const frame = await captureRaw((await nodeWithId(testID)).tag);
            const bounds = pixelBounds(frame, color);
            if (!bounds) return null;
            return {
              ratio: Math.round(bounds.width / bounds.height),
              fillsFrameWidth: bounds.width > frame.width * 0.9,
              letterboxedVertically: bounds.height < frame.height * 0.9,
            };
          })
          .toEqual({ ratio: 4, fillsFrameWidth: true, letterboxedVertically: true });
      };

      await expectContainedWideImage("image-data", isRed);

      const sources = await nodeWithId("image-sources");
      const httpUrl = `http://127.0.0.1:${(imageServer.address() as AddressInfo).port}/blue.png`;
      await driver.replaceText(sources.tag, `${httpUrl} ${pathToFileURL(filePath).href}`);
      await expectContainedWideImage("image-file", isGreen);
      await expectContainedWideImage("image-http", isBlue);
      await driver.click((await nodeWithId("image-http")).tag);
      await expect
        .poll(async () => (await nodeWithId("image-event")).text)
        .toBe(`Http alt:${httpUrl}`);

      // An unreachable URL and a relative path both end on the alt text and never paint a
      // picture. The unreachable load fails on its own schedule, so wait for its fallback.
      for (const testID of ["image-unreachable", "image-relative"]) {
        const { tag } = await nodeWithId(testID);
        await expect
          .poll(async () => countMatchingPixels(await captureRaw(tag), isAltLabelInk), {
            message: testID,
          })
          .toBeGreaterThan(20);
        expect(countMatchingPixels(await captureRaw(tag), anyImage), testID).toBe(0);
      }

      // An inline image sits inside the text line instead of collapsing to its alt text.
      const inlineFrame = await captureRaw((await nodeWithId("image-inline")).tag);
      // One text line tall: the picture shares the sentence's line rather than wrapping below it.
      expect(inlineFrame.height).toBeLessThan(45);
      const dot = pixelBounds(inlineFrame, isMagenta);
      expect(dot).not.toBeNull();
      expect(Math.abs(dot!.width - dot!.height)).toBeLessThanOrEqual(2);
      expect(dot!.height).toBeLessThanOrEqual(inlineFrame.height);
      // The words before and after the picture are both there, and none of their ink
      // sits in the picture's columns. The picture is a ring, so a word sliding under it
      // would show through the transparent middle.
      const inkInPictureColumns = countMatchingPixels(
        inlineFrame,
        (r, g, b, x) => x >= dot!.minX && x <= dot!.maxX && isTextInk(r, g, b),
      );
      expect(inkInPictureColumns).toBe(0);
      expect(
        countMatchingPixels(inlineFrame, (r, g, b, x) => x < dot!.minX && isTextInk(r, g, b)),
      ).toBeGreaterThan(50);
      expect(
        countMatchingPixels(inlineFrame, (r, g, b, x) => x > dot!.maxX && isTextInk(r, g, b)),
      ).toBeGreaterThan(50);

      // Pressing an inline image reports its URL and alt text.
      await driver.click((await nodeWithId("image-press-inline")).tag);
      await expect
        .poll(async () => (await nodeWithId("image-event")).text)
        .toBe(`Inline press alt:${MAGENTA_RING_PNG_DATA_URI}`);

      // Pressing a block image reports its URL and alt text.
      await driver.click((await nodeWithId("image-press")).tag);
      await expect
        .poll(async () => (await nodeWithId("image-event")).text)
        .toBe(`Press alt:${RED_PNG_DATA_URI}`);
    } finally {
      server?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!endpoint || !markdownFixture)(
  "markdown text can be dragged, double and triple clicked, copied and cleared, and links still press",
  async () => {
    const directory = path.resolve(
      import.meta.dirname,
      "../../../.artifacts/gpui/markdown-selection",
    );
    mkdirSync(directory, { recursive: true });

    const view = await nodeWithId("selection-md");
    // `query` reports the frame in window coordinates; the tree's frames are relative to the parent.
    const [match] = await driver.query("testID", "selection-md");
    const { x: left, y: top, height } = match!.frame;
    const at = (dx: number, dy: number) => ({ x: left + dx, y: top + dy });
    const copy = async () => {
      await driver.request("setClipboardText", { text: "" });
      await driver.pressKey("secondary-c");
      // An emptied clipboard reads back as null on X11.
      await expect.poll(driver.clipboardText).toBeTruthy();
      return driver.clipboardText();
    };
    const releaseAt = async (point: { x: number; y: number }) => driver.request("mouseUp", point);
    const clickAt = async (point: { x: number; y: number }, clickCount: number) => {
      await driver.request("mouseDown", { ...point, clickCount });
      await releaseAt(point);
    };
    // Pixels that differ from a capture taken with nothing selected, so the checks
    // hold whatever color the highlight is.
    const changedSince = async (from: Raw, tag: number) =>
      diffPixelCount(from, await captureRaw(tag));

    const before = await captureRaw(view.tag);
    writeFileSync(path.join(directory, "01-before.png"), before.bytes);

    // Start from a focused text input, as a chat composer is: the press must take focus from it,
    // or Copy and Select All stay with the input.
    await driver.click((await nodeWithId("selection-composer")).tag);

    // Drag from the start of the heading to below the table's first column, outside the text.
    // The highlight follows the very first move, while the button is still held.
    await dragAndWaitForChange({
      tag: view.tag,
      before,
      start: at(2, 6),
      end: at(8, height + 40),
      minChangedPixels: 2000,
    });

    const after = await captureRaw(view.tag);
    writeFileSync(path.join(directory, "02-after-drag.png"), after.bytes);
    expect(diffPixelCount(before, after)).toBeGreaterThan(2000);

    expect(await copy()).toBe(
      [
        "Selection heading",
        "Alpha paragraph with a few words in it.",
        "Item one",
        "Item two",
        "const answer = 42;",
        "Name\tRole",
        "Ada\tMaths",
      ].join("\n"),
    );

    // A right click keeps the selection and offers to copy it.
    const [copyItem, selectAllItem] = await driver.openContextMenu(at(14, 6));
    expect([copyItem, selectAllItem]).toMatchObject([
      { label: "Copy", enabled: true },
      { label: "Select All", enabled: true },
    ]);
    await driver.request("setClipboardText", { text: "" });
    await driver.chooseMenuItem(copyItem!.id);
    await expect.poll(driver.clipboardText).toContain("Ada\tMaths");

    // A drag that starts on a link selects its text and does not follow it.
    const linkView = await nodeWithId("selection-link-md");
    const [linkMatch] = await driver.query("testID", "selection-link-md");
    const linkFrame = linkMatch!.frame;
    const onLink = { x: linkFrame.x + 2, y: linkFrame.y + linkFrame.height / 2 };
    const pastLink = { x: linkFrame.x + linkFrame.width + 60, y: onLink.y };
    const linkBefore = await captureRaw(linkView.tag);
    await driver.request("mouseDown", onLink);
    await driver.request("mouseMove", pastLink);
    await releaseAt(pastLink);
    expect(await copy()).toBe("Selection link");
    expect((await nodeWithId("selection-link-event")).text).toBe("none");
    // This view asks for a magenta highlight.
    expect(
      countMatchingPixels(
        await captureRaw(linkView.tag),
        (r, g, b) => r > 230 && g < 30 && b > 230,
      ),
    ).toBeGreaterThan(200);

    // Pressing a link without dragging clears the selection and follows the link.
    await driver.click(linkView.tag);
    await expect
      .poll(async () => (await nodeWithId("selection-link-event")).text)
      .toBe("https://example.com/selection");
    await expect.poll(() => changedSince(linkBefore, linkView.tag)).toBeLessThan(50);
    const cleared = await captureRaw(view.tag);
    writeFileSync(path.join(directory, "03-after-clearing.png"), cleared.bytes);
    expect(diffPixelCount(before, cleared)).toBeLessThan(50);

    // A double click takes a word, a triple click the block.
    await clickAt(at(14, 6), 2);
    expect(await copy()).toBe("Selection");
    const word = await captureRaw(view.tag);
    writeFileSync(path.join(directory, "04-double-click.png"), word.bytes);
    expect(diffPixelCount(before, word)).toBeGreaterThan(100);
    await clickAt(at(14, 6), 3);
    expect(await copy()).toBe("Selection heading");

    // A press that does not drag clears it, and Select All takes the lot.
    await clickAt(at(14, 6), 1);
    expect(await changedSince(before, view.tag)).toBeLessThan(50);
    await driver.pressKey("secondary-a");
    await expect.poll(() => changedSince(before, view.tag)).toBeGreaterThan(2000);
    expect(await copy()).toContain("Ada\tMaths");
    writeFileSync(path.join(directory, "05-select-all.png"), (await captureRaw(view.tag)).bytes);

    // With nothing selected the menu cannot copy, and its Select All takes the lot.
    await clickAt(at(14, 6), 1);
    const [emptyCopy, emptySelectAll] = await driver.openContextMenu(at(14, 6));
    expect(emptyCopy).toMatchObject({ label: "Copy", enabled: false });
    await driver.chooseMenuItem(emptySelectAll!.id);
    await expect.poll(() => changedSince(before, view.tag)).toBeGreaterThan(2000);

    // Pressing outside the view clears it.
    await driver.click((await nodeWithId("selection-outside")).tag);
    await expect.poll(() => changedSince(before, view.tag)).toBeLessThan(50);
  },
);

test.skipIf(!endpoint || !markdownFixture)(
  "selection highlight paints above inline-code chip backgrounds and below foreground glyphs",
  async () => {
    const directory = path.resolve(
      import.meta.dirname,
      "../../../.artifacts/gpui/markdown-selection",
    );
    mkdirSync(directory, { recursive: true });

    const view = await nodeWithId("selection-inline-code-md");
    const [match] = await driver.query("testID", "selection-inline-code-md");
    const { x: left, y: top, width, height } = match!.frame;

    const before = await captureRaw(view.tag);
    writeFileSync(path.join(directory, "06-inline-code-before.png"), before.bytes);

    // Unselected inline-code chips are opaque Paseo Dark surface2 (#272a29).
    const chipBg: Rgb = { r: 0x27, g: 0x2a, b: 0x29 };
    // Translucent selection rgba(255, 255, 255, 0.2) blended over #272a29 -> #525554.
    const selectedChipBg: Rgb = { r: 0x52, g: 0x55, b: 0x54 };

    const rowClusters = findChipInteriorRows({ img: before, target: chipBg, tolerance: 6 });
    expect(
      rowClusters.length,
      "expected 5 inline-code chip rows (paragraph, heading, blockquote, link, table cell)",
    ).toBe(5);
    expect(
      rowClusters.map((cluster) => cluster.length >= 20),
      "each inline-code chip row should have >=20 interior pixels",
    ).toEqual([true, true, true, true, true]);

    // Drag across all 5 blocks starting on prose ("before ") before the link.
    await dragAndWaitForChange({
      tag: view.tag,
      before,
      start: { x: left + 2, y: top + 6 },
      end: { x: left + width - 4, y: top + height - 4 },
      minChangedPixels: 2000,
    });

    const after = await captureRaw(view.tag);
    writeFileSync(path.join(directory, "07-inline-code-after.png"), after.bytes);

    // Every chip row's interior pixels must alpha-blend from #272a29 toward #525554.
    const surfaceNames = ["paragraph", "heading", "blockquote", "inline-code link", "table cell"];
    const ratios = rowClusters.map((cluster, idx) => ({
      surface: surfaceNames[idx]!,
      ratio: blendedChipRatio({
        img: after,
        points: cluster,
        target: selectedChipBg,
        tolerance: 10,
      }),
    }));
    expect(
      ratios.filter(({ ratio }) => ratio < 0.9),
      "expected every inline-code surface to blend >=90% of interior chip pixels to #525554",
    ).toEqual([]);

    // Foreground link glyph pixels (#2563eb) in the inline-code link row must remain unblended
    // (selection over glyphs would brighten R from ~37 to ~81 and G from ~99 to ~130).
    const linkRow = rowClusters[3]!;
    const linkMinY = linkRow[0]!.y - 6;
    const linkMaxY = linkRow[linkRow.length - 1]!.y + 6;
    const sharpLinkInk = countMatchingPixels(
      after,
      (r, g, b, _x, y) => y >= linkMinY && y <= linkMaxY && r < 60 && g < 115 && b > 215,
    );
    expect(sharpLinkInk, "link glyphs should stay crisp #2563eb above selection").toBeGreaterThan(
      20,
    );

    // Clear selection via a plain click outside.
    await driver.click((await nodeWithId("selection-outside")).tag);
    await expect
      .poll(async () => diffPixelCount(before, await captureRaw(view.tag)))
      .toBeLessThan(50);
  },
);
