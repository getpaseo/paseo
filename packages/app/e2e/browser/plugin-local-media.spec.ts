import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { expect, test as base } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { pluginRequirements } from "../support/helpers/plugin-fixture";
import { openPluginPage, pluginPageName } from "../support/helpers/plugin-gallery";
import { getServerId } from "../support/helpers/server-id";
import { openHostSection } from "../support/helpers/settings";

const PLUGIN_ID = "local-media-preview";
const PLUGIN_NAME = "Local Media Preview";
const PLUGIN_DESCRIPTION = "Shows local preview images declared in paseo-plugin.json.";

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  header.write(type, 4, 4, "ascii");
  const body = Buffer.concat([header.subarray(4), data]);
  const footer = Buffer.alloc(4);
  footer.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([header, data, footer]);
}

/** Generates a valid 320x200 RGB PNG with a subtle gradient for readable QA screenshots. */
function makeGradientPng(
  width: number,
  height: number,
  from: [number, number, number],
  to: [number, number, number],
): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter none
    const ty = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x += 1) {
      const tx = x / Math.max(1, width - 1);
      const t = (tx + ty) / 2;
      const offset = rowStart + 1 + x * 3;
      raw[offset] = Math.round(from[0] + (to[0] - from[0]) * t);
      raw[offset + 1] = Math.round(from[1] + (to[1] - from[1]) * t);
      raw[offset + 2] = Math.round(from[2] + (to[2] - from[2]) * t);
    }
  }
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const test = base.extend<{ localMediaPlugin: { id: string } }>({
  localMediaPlugin: [
    async ({ e2eWorker }, provide) => {
      void e2eWorker;
      const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
      const directory = await mkdtemp(path.join(tmpdir(), "paseo-local-media-plugin-"));
      try {
        await mkdir(path.join(directory, "assets"), { recursive: true });
        await writeFile(
          path.join(directory, "assets", "overview.png"),
          makeGradientPng(320, 200, [34, 62, 128], [86, 178, 196]),
        );
        await writeFile(
          path.join(directory, "assets", "settings.png"),
          makeGradientPng(320, 200, [88, 44, 122], [214, 118, 86]),
        );
        await writeFile(
          path.join(directory, "paseo-plugin.json"),
          JSON.stringify({
            id: PLUGIN_ID,
            name: PLUGIN_NAME,
            description: PLUGIN_DESCRIPTION,
            media: [
              "assets/overview.png",
              "assets/settings.png",
              "assets/missing.png",
              "assets/demo.mp4",
            ],
            requirements: pluginRequirements,
          }),
        );
        await writeFile(
          path.join(directory, "index.server.ts"),
          "export default function () { return () => {}; }\n",
        );

        await client.installDirectoryPlugin(directory);
        await client.disablePlugin(PLUGIN_ID);
        await provide({ id: PLUGIN_ID });
      } finally {
        await client.removePlugin(PLUGIN_ID).catch(() => undefined);
        await client.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    { auto: true },
  ],
});

function readLoadedImageDimensions(elements: (SVGElement | HTMLElement)[]) {
  return elements.map((el) => {
    const img = el as HTMLImageElement;
    return { width: img.naturalWidth, height: img.naturalHeight };
  });
}

test("renders local manifest media previews and opens the lightbox for an unlisted plugin", async ({
  page,
}) => {
  const captureDir = process.env.PASEO_CAPTURE_DIR;
  await page.setViewportSize({ width: 1280, height: 900 });
  if (captureDir) {
    await page.emulateMedia({ colorScheme: "dark" });
  }

  await gotoAppShell(page);
  await openSettings(page);
  await openHostSection(page, getServerId(), "plugins");
  await openPluginPage(page, PLUGIN_NAME, PLUGIN_ID);

  await expect(pluginPageName(page)).toHaveText(PLUGIN_NAME);
  const strip = page.getByTestId("plugin-media-strip");
  await expect(strip).toBeVisible();

  const images = strip.locator("img");
  await expect(images).toHaveCount(2);
  await expect
    .poll(() => images.evaluateAll(readLoadedImageDimensions))
    .toEqual([
      { width: 320, height: 200 },
      { width: 320, height: 200 },
    ]);

  if (captureDir) {
    await page.screenshot({ path: path.join(captureDir, "local-media-desktop.png") });
  }

  await strip.getByRole("button").first().click();
  await expect(page.getByTestId("attachment-lightbox-close")).toBeVisible();
  if (captureDir) {
    await page.screenshot({ path: path.join(captureDir, "local-media-lightbox.png") });
  }
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("attachment-lightbox-close")).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(strip).toBeVisible();
  await expect(images).toHaveCount(2);
  if (captureDir) {
    await page.screenshot({ path: path.join(captureDir, "local-media-mobile.png") });
  }
});
