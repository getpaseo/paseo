import { afterAll, beforeAll, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  connectGpuiDriver,
  scanPixels,
  type ElementCapture,
  type GpuiDriver,
} from "./driver-client";
import { RED_WITH_BLUE_STRIPE_PNG_DATA_URI } from "./markdown-image-fixtures";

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

const isRed = (r: number, g: number, b: number) => r > 180 && g < 80 && b < 80;
const isBlueLandmark = (r: number, g: number, b: number) => b > 190 && r < 80 && g < 140;
const isImageInk = (r: number, g: number, b: number) => isRed(r, g, b) || isBlueLandmark(r, g, b);
const isDarkBackground = (r: number, g: number, b: number) => r < 45 && g < 45 && b < 50;
// Hardcoded light-mode #F1F5F9 fill that previously painted behind GPUI markdown images.
const isLightPlaceholder = (r: number, g: number, b: number) =>
  Math.abs(r - 0xf1) <= 10 && Math.abs(g - 0xf5) <= 10 && Math.abs(b - 0xf9) <= 10;

function landmarkCenterX(capture: ElementCapture): number | null {
  const { bounds } = scanPixels(capture, isBlueLandmark);
  return bounds ? (bounds.minX + bounds.maxX) / 2 : null;
}

test.skipIf(!endpoint || !chatImagesScene)(
  "chat markdown image, square attachment thumbnail, and AttachmentLightbox wheel/pinch/pan/reset/dismiss work live on GPUI",
  async () => {
    mkdirSync(screenshotDirectory, { recursive: true });
    // Widen the window so the canvas center (700, 450) does not sit directly over the 600px
    // markdown column behind the modal (rn-gpui wheel.rs paint_path does not rank portal roots
    // above surface-1 siblings with a higher index).
    await driver.request("setWindowSize", { width: 1400, height: 900 });

    // 1. Square AttachmentLeadView thumbnail crops a 4:1 image with cover (center blue stripe spans
    // ~60% of the square, vs ~15% under stretch) and clips its rounded corners against surface0.
    const thumbNode = await driver.nodeWithId("attachment-thumb", true);
    let thumbCapture: ElementCapture | null = null;
    await expect
      .poll(
        async () => {
          thumbCapture = await driver.captureElement(thumbNode.tag);
          const blue = scanPixels(thumbCapture, isBlueLandmark);
          if (!blue.bounds) return null;
          const cornerR = thumbCapture.data[0]!;
          const cornerG = thumbCapture.data[1]!;
          const cornerB = thumbCapture.data[2]!;
          return {
            coverCropped: blue.bounds.width / thumbCapture.width > 0.45,
            cornerClippedToDarkBg: isDarkBackground(cornerR, cornerG, cornerB),
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ coverCropped: true, cornerClippedToDarkBg: true });
    writeFileSync(path.join(screenshotDirectory, "00-attachment-thumb.png"), thumbCapture!.bytes);

    // 2. Markdown block image fills the full 600px column on a dark surface without #F1F5F9 fill.
    const markdownNode = await driver.nodeWithId("chat-markdown-image", true);
    expect(markdownNode.frame?.[2] ?? 0).toBeGreaterThanOrEqual(580);

    let columnCapture: ElementCapture | null = null;
    await expect
      .poll(
        async () => {
          columnCapture = await driver.captureElement(markdownNode.tag);
          const ink = scanPixels(columnCapture, isImageInk);
          if (!ink.bounds) return null;
          return {
            fillsColumnWidth: ink.bounds.width > columnCapture.width * 0.9,
            aspectRatio: Math.round(ink.bounds.width / ink.bounds.height),
            hasLandmark: scanPixels(columnCapture, isBlueLandmark).count > 500,
            lightPlaceholderPixels: scanPixels(columnCapture, isLightPlaceholder).count,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({
        fillsColumnWidth: true,
        aspectRatio: 4,
        hasLandmark: true,
        lightPlaceholderPixels: 0,
      });

    writeFileSync(path.join(screenshotDirectory, "01-markdown-image.png"), columnCapture!.bytes);

    // 3. Clicking the markdown image opens AttachmentLightbox via real measureImage + expo-image adapter.
    await driver.click(markdownNode.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("open");
    expect((await driver.nodeWithId("scene-error")).text).toBe("none");
    expect((await driver.nodeWithId("pressed-image-url")).text).toBe(
      RED_WITH_BLUE_STRIPE_PNG_DATA_URI,
    );

    const lightboxImage = await queryById("attachment-lightbox-image");
    const zoomInButton = await queryById("zoomable-viewport-zoom-in");
    const closeButton = await queryById("attachment-lightbox-close");
    expect(lightboxImage.component).toBe("Image");
    expect(Math.round(lightboxImage.frame.width / lightboxImage.frame.height)).toBe(4);
    expect(closeButton.label).toBe("Close image");

    let lightboxWindow: ElementCapture | null = null;
    let initialHeight = 0;
    let initialCenterX = 0;
    await expect
      .poll(
        async () => {
          lightboxWindow = await driver.captureWindow();
          const ink = scanPixels(lightboxWindow, isImageInk);
          const centerX = landmarkCenterX(lightboxWindow);
          initialHeight = ink.bounds?.height ?? 0;
          initialCenterX = centerX ?? 0;
          return {
            hasImagePixels: ink.count > 10_000,
            hasLandmark: centerX !== null,
            aspectRatio: ink.bounds ? Math.round(ink.bounds.width / ink.bounds.height) : 0,
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ hasImagePixels: true, hasLandmark: true, aspectRatio: 4 });

    writeFileSync(path.join(screenshotDirectory, "02-lightbox-open.png"), lightboxWindow!.bytes);

    // 4. Real GPUI wheel event zooms in through the native wheel bridge -> index.gpui.tsx onWheel.
    const canvas = await queryById("attachment-lightbox-canvas");
    await driver.request("scroll", { tag: canvas.tag, dx: 0, dy: 120 });
    await expect
      .poll(async () => scanPixels(await driver.captureWindow(), isImageInk).bounds?.height ?? 0, {
        timeout: 5_000,
      })
      .toBeGreaterThan(initialHeight * 1.15);

    // Zoom in once more via the dedicated toolbar button testID so the image overflows horizontally.
    await driver.click(zoomInButton.tag);
    let zoomedWindow: ElementCapture | null = null;
    await expect
      .poll(
        async () => {
          zoomedWindow = await driver.captureWindow();
          return scanPixels(zoomedWindow, isImageInk).bounds?.height ?? 0;
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThan(initialHeight * 1.4);
    writeFileSync(path.join(screenshotDirectory, "03-lightbox-zoomed.png"), zoomedWindow!.bytes);

    // 5. Drag right across the canvas and verify the blue landmark visibly translates right on screen.
    const dragStart = {
      x: canvas.frame.x + canvas.frame.width / 2,
      y: canvas.frame.y + canvas.frame.height / 2,
    };
    const dragEnd = { x: dragStart.x + 80, y: dragStart.y };
    await driver.request("mouseDown", { ...dragStart, button: "left" });
    await driver.request("mouseMove", dragEnd);
    await driver.request("mouseUp", { ...dragEnd, button: "left" });

    let pannedWindow: ElementCapture | null = null;
    await expect
      .poll(
        async () => {
          pannedWindow = await driver.captureWindow();
          return landmarkCenterX(pannedWindow) ?? 0;
        },
        { timeout: 5_000 },
      )
      .toBeGreaterThan(initialCenterX + 40);
    writeFileSync(path.join(screenshotDirectory, "04-lightbox-panned.png"), pannedWindow!.bytes);

    // 6. Reset via the toolbar Reset button (timing-independent on any runner) and verify
    // both zoom height and landmark horizontal center return to the fitted view.
    const resetButton = await queryById("zoomable-viewport-reset");
    await driver.click(resetButton.tag);

    await expect
      .poll(
        async () => {
          const resetWindow = await driver.captureWindow();
          const height = scanPixels(resetWindow, isImageInk).bounds?.height ?? 0;
          const centerX = landmarkCenterX(resetWindow) ?? 0;
          return Math.abs(height - initialHeight) <= 6 && Math.abs(centerX - initialCenterX) <= 6;
        },
        { timeout: 5_000 },
      )
      .toBe(true);

    // 7. Dismiss via toolbar close button.
    await driver.click(closeButton.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");

    // 8. Re-open and dismiss via Escape key.
    await driver.click(markdownNode.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("open");
    await queryById("attachment-lightbox-image");
    await driver.pressKey("escape");
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");

    // 9. Re-open and dismiss by clicking outside the centered fitted image on the canvas.
    await driver.click(markdownNode.tag);
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("open");
    await queryById("attachment-lightbox-image");
    const reopenCanvas = await queryById("attachment-lightbox-canvas");
    const outsidePoint = {
      x: reopenCanvas.frame.x + 12,
      y: reopenCanvas.frame.y + 12,
    };
    await driver.request("mouseDown", { ...outsidePoint, button: "left" });
    await driver.request("mouseUp", { ...outsidePoint, button: "left" });
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");

    // 10. Opening an unreadable image URI rejects via expo-image.js loadAsync and shows the
    // lightbox error fallback without crashing.
    const brokenButton = await driver.nodeWithId("open-broken-image", true);
    await driver.click(brokenButton.tag);
    await expect
      .poll(async () => (await driver.query("text", "Couldn't load image")).length, {
        timeout: 10_000,
      })
      .toBeGreaterThan(0);
    await driver.pressKey("escape");
    await expect.poll(async () => (await driver.nodeWithId("lightbox-status")).text).toBe("closed");
    expect((await driver.nodeWithId("scene-error")).text).toBe("none");
  },
  60_000,
);
