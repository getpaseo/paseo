import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { connectGpuiDriver, type ElementCapture, type GpuiDriver } from "./driver-client";
import { RED_PNG_DATA_URI } from "./markdown-image-fixtures";

// Runs the daemon-free chat-images + lightbox scene in the compiled GPUI binary.
// Bundle chat-images-regression.fixture.js, start the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass PASEO_GPUI_TEST_URL / TOKEN / SCENE=chat-images.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const chatImagesScene = process.env.PASEO_GPUI_TEST_SCENE === "chat-images";
const screenshotDirectory = path.resolve(
  import.meta.dirname,
  "../../../.artifacts/gpui/chat-images",
);

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint || !chatImagesScene) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token, settleMs: 600 });
});

afterAll(() => driver?.close());

type PixelPredicate = (r: number, g: number, b: number) => boolean;

function scanPixels(img: ElementCapture, pred: PixelPredicate) {
  let count = 0;
  let minX = img.width;
  let minY = img.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * img.channels;
      if (!pred(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!)) continue;
      count++;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  const bounds =
    count === 0
      ? null
      : { width: maxX - minX + 1, height: maxY - minY + 1, minX, minY, maxX, maxY };
  return { count, bounds };
}

async function queryById(testID: string) {
  await expect
    .poll(
      async () => {
        const matches = await driver.query("testID", testID);
        const match = matches.find((item) => item.testID === testID);
        return match && match.frame.width > 0 && match.frame.height > 0 ? match : null;
      },
      { timeout: 10_000, message: `expected visible testID ${testID}` },
    )
    .not.toBeNull();
  const matches = await driver.query("testID", testID);
  return matches.find((item) => item.testID === testID)!;
}

async function captureWindow(): Promise<ElementCapture> {
  const { png } = await driver.request<{ png: string }>("screenshot", {});
  const bytes = Buffer.from(png, "base64");
  const { data, info } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { bytes, data, width: info.width, height: info.height, channels: info.channels };
}

const isRed = (r: number, g: number, b: number) => r > 190 && g < 80 && b < 80;
// Hardcoded light-mode #F1F5F9 fill that previously painted behind GPUI markdown images.
const isLightPlaceholder = (r: number, g: number, b: number) =>
  Math.abs(r - 0xf1) <= 10 && Math.abs(g - 0xf5) <= 10 && Math.abs(b - 0xf9) <= 10;

test.skipIf(!endpoint || !chatImagesScene)(
  "chat markdown image spans full width on dark surface and opens AttachmentLightbox without expo-image error",
  async () => {
    mkdirSync(screenshotDirectory, { recursive: true });

    const markdownNode = await driver.nodeWithId("chat-markdown-image", true);
    expect(markdownNode.frame?.[2] ?? 0).toBeGreaterThanOrEqual(580);

    // Wait for the 80x20 (4:1) red image to paint across the full 600px column, not capped at 360px.
    let columnCapture: ElementCapture | null = null;
    await expect
      .poll(
        async () => {
          columnCapture = await driver.captureElement(markdownNode.tag);
          const red = scanPixels(columnCapture, isRed);
          if (!red.bounds) return null;
          return {
            fillsColumnWidth: red.bounds.width > columnCapture.width * 0.9,
            aspectRatio: Math.round(red.bounds.width / red.bounds.height),
            lightPlaceholderPixels: scanPixels(columnCapture, isLightPlaceholder).count,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({
        fillsColumnWidth: true,
        aspectRatio: 4,
        lightPlaceholderPixels: 0,
      });

    writeFileSync(path.join(screenshotDirectory, "01-markdown-image.png"), columnCapture!.bytes);

    // Clicking the markdown image opens AttachmentLightbox via real measureImage + expo-image adapter.
    await driver.click(markdownNode.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("open");
    expect((await driver.nodeWithId("scene-error")).text).toBe("none");
    expect((await driver.nodeWithId("pressed-image-url")).text).toBe(RED_PNG_DATA_URI);

    // Modal contents live in the modal layer; query searches all layers including modals.
    const lightboxImage = await queryById("attachment-lightbox-image");
    const closeButton = await queryById("attachment-lightbox-close");
    expect(lightboxImage.component).toBe("Image");
    expect(Math.round(lightboxImage.frame.width / lightboxImage.frame.height)).toBe(4);
    expect(closeButton.label).toBe("Close image");

    let lightboxWindow: ElementCapture | null = null;
    let initialRedHeight = 0;
    await expect
      .poll(
        async () => {
          lightboxWindow = await captureWindow();
          const red = scanPixels(lightboxWindow, isRed);
          initialRedHeight = red.bounds?.height ?? 0;
          return {
            hasRedPixels: red.count > 10_000,
            aspectRatio: red.bounds ? Math.round(red.bounds.width / red.bounds.height) : 0,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ hasRedPixels: true, aspectRatio: 4 });

    writeFileSync(path.join(screenshotDirectory, "02-lightbox-open.png"), lightboxWindow!.bytes);

    // Zoom in via the toolbar Zoom in button (first button on the left of the toolbar)
    // and verify the painted image grows vertically.
    const toolbar = await queryById("zoomable-viewport-toolbar");
    const zoomInPoint = {
      x: toolbar.frame.x + toolbar.frame.height / 2,
      y: toolbar.frame.y + toolbar.frame.height / 2,
    };
    await driver.request("mouseDown", { ...zoomInPoint, button: "left" });
    await driver.request("mouseUp", { ...zoomInPoint, button: "left" });
    let zoomedWindow: ElementCapture | null = null;
    await expect
      .poll(
        async () => {
          zoomedWindow = await captureWindow();
          return scanPixels(zoomedWindow, isRed).bounds?.height ?? 0;
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThan(initialRedHeight * 1.15);
    writeFileSync(path.join(screenshotDirectory, "03-lightbox-zoomed.png"), zoomedWindow!.bytes);

    // 1. Dismiss via toolbar close button.
    await driver.click(closeButton.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");

    // 2. Re-open and dismiss via Escape key.
    await driver.click(markdownNode.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("open");
    await queryById("attachment-lightbox-image");
    await driver.pressKey("escape");
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");

    // 3. Re-open and dismiss by clicking outside the centered fitted image on the canvas.
    await driver.click(markdownNode.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("open");
    await queryById("attachment-lightbox-image");
    const canvas = await queryById("attachment-lightbox-canvas");
    const outsidePoint = {
      x: canvas.frame.x + 12,
      y: canvas.frame.y + 12,
    };
    await driver.request("mouseDown", { ...outsidePoint, button: "left" });
    await driver.request("mouseUp", { ...outsidePoint, button: "left" });
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");
    expect((await driver.nodeWithId("scene-error")).text).toBe("none");
  },
  60_000,
);
