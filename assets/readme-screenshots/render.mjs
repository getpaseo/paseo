// Renders the README images from the native captures in raw/.
//
//   node assets/readme-screenshots/render.mjs
//
// The backgrounds are transparent, so the images work on GitHub's light and
// dark themes.

import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = path.dirname(fileURLToPath(import.meta.url));
const raw = (name) => path.join(root, "raw", `${name}.png`);
const output = (name) => path.join(root, `${name}.png`);

const PHONES = ["iphone-workspaces", "iphone-chat", "iphone-diff", "iphone-terminal"];

// The iPhone 16 Pro Max frame, in capture pixels.
const PHONE = {
  width: 1320,
  height: 2868,
  radius: 186,
  bezel: 26,
  island: { width: 378, height: 112, top: 33 },
};
const PHONE_WIDTH = 600;
const PHONE_GAP = 60;

// macOS draws the window buttons, so page captures leave their place empty.
// Position and size are in points; the captures are 2x.
const BUTTONS = { colors: ["#ff5f57", "#febc2e", "#28c840"], x: 23, y: 18, step: 20, radius: 6 };
const WINDOW_RADIUS = 14;

const svg = (width, height, body) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`,
  );

const roundedRect = (width, height, radius, attributes) =>
  svg(width, height, `<rect width="${width}" height="${height}" rx="${radius}" ${attributes}/>`);

async function renderWindow(name) {
  const { width, height } = await sharp(raw(name)).metadata();
  const buttons = BUTTONS.colors.map(
    (color, index) =>
      `<circle cx="${(BUTTONS.x + index * BUTTONS.step) * 2}" cy="${BUTTONS.y * 2}" r="${BUTTONS.radius * 2}" fill="${color}"/>`,
  );
  const edge = `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="${WINDOW_RADIUS * 2 - 1}" fill="none" stroke="#fff" stroke-opacity="0.16" stroke-width="2"/>`;
  await sharp(raw(name))
    .ensureAlpha()
    .composite([
      { input: svg(width, height, buttons.join("") + edge) },
      { input: roundedRect(width, height, WINDOW_RADIUS * 2, 'fill="#fff"'), blend: "dest-in" },
    ])
    .png({ compressionLevel: 9 })
    .toFile(output(name));
}

async function framePhone(name) {
  const { width, height, radius, bezel, island } = PHONE;
  const meta = await sharp(raw(name)).metadata();
  if (meta.width !== width || meta.height !== height) {
    throw new Error(`${name} is ${meta.width}x${meta.height}, expected ${width}x${height}`);
  }
  const notch = `<rect x="${(width - island.width) / 2}" y="${island.top}" width="${island.width}" height="${island.height}" rx="${island.height / 2}" fill="#000"/>`;
  const screen = await sharp(raw(name))
    .ensureAlpha()
    .composite([
      { input: svg(width, height, notch) },
      { input: roundedRect(width, height, radius, 'fill="#fff"'), blend: "dest-in" },
    ])
    .png()
    .toBuffer();
  const outer = { width: width + bezel * 2, height: height + bezel * 2 };
  const body = `<rect x="3" y="3" width="${outer.width - 6}" height="${outer.height - 6}" rx="${radius + bezel - 3}" fill="#000" stroke="#5a5e5d" stroke-width="6"/>`;
  const framed = await sharp(svg(outer.width, outer.height, body))
    .composite([{ input: screen, left: bezel, top: bezel }])
    .png()
    .toBuffer();
  return sharp(framed).resize({ width: PHONE_WIDTH, kernel: "lanczos3" }).png().toBuffer();
}

async function renderPhones() {
  const phones = await Promise.all(PHONES.map(framePhone));
  const { height } = await sharp(phones[0]).metadata();
  const width = phones.length * PHONE_WIDTH + (phones.length - 1) * PHONE_GAP;
  await sharp({ create: { width, height, channels: 4, background: "#0000" } })
    .composite(
      phones.map((input, index) => ({ input, left: index * (PHONE_WIDTH + PHONE_GAP), top: 0 })),
    )
    .png({ compressionLevel: 9 })
    .toFile(output("iphone"));
}

await Promise.all([renderWindow("desktop"), renderWindow("desktop-terminal"), renderPhones()]);
