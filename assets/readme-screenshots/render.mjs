// Renders the README images from the native captures in raw/.
//
//   node assets/readme-screenshots/render.mjs
//
// It also writes the picture on the website's comparison pages. The backgrounds
// are transparent, so the images work on light and dark themes.

import { writeFile } from "node:fs/promises";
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

// The Mac window with a phone over its bottom-right corner.
const WEBSITE = {
  file: path.join(root, "../../packages/website/public/hero-mockup.png"),
  width: 2048,
  height: 1233,
  window: { left: 74, top: 28, width: 1770 },
  phone: { left: 1580, top: 330, width: 410, name: "iphone-chat" },
};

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

async function frameWindow(name) {
  const { width, height } = await sharp(raw(name)).metadata();
  const buttons = BUTTONS.colors.map(
    (color, index) =>
      `<circle cx="${(BUTTONS.x + index * BUTTONS.step) * 2}" cy="${BUTTONS.y * 2}" r="${BUTTONS.radius * 2}" fill="${color}"/>`,
  );
  const edge = `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="${WINDOW_RADIUS * 2 - 1}" fill="none" stroke="#fff" stroke-opacity="0.16" stroke-width="2"/>`;
  return sharp(raw(name))
    .ensureAlpha()
    .composite([
      { input: svg(width, height, buttons.join("") + edge) },
      { input: roundedRect(width, height, WINDOW_RADIUS * 2, 'fill="#fff"'), blend: "dest-in" },
    ])
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function renderWindow(name) {
  await writeFile(output(name), await frameWindow(name));
}

async function framePhone(name, targetWidth) {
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
  return sharp(framed).resize({ width: targetWidth, kernel: "lanczos3" }).png().toBuffer();
}

async function renderPhones() {
  const phones = await Promise.all(PHONES.map((name) => framePhone(name, PHONE_WIDTH)));
  const { height } = await sharp(phones[0]).metadata();
  const width = phones.length * PHONE_WIDTH + (phones.length - 1) * PHONE_GAP;
  await sharp({ create: { width, height, channels: 4, background: "#0000" } })
    .composite(
      phones.map((input, index) => ({ input, left: index * (PHONE_WIDTH + PHONE_GAP), top: 0 })),
    )
    .png({ compressionLevel: 9 })
    .toFile(output("iphone"));
}

async function renderWebsite() {
  const { file, width, height, window, phone } = WEBSITE;
  const desktop = await sharp(await frameWindow("desktop"))
    .resize({ width: window.width, kernel: "lanczos3" })
    .png()
    .toBuffer();
  await sharp({ create: { width, height, channels: 4, background: "#0000" } })
    .composite([
      { input: desktop, left: window.left, top: window.top },
      { input: await framePhone(phone.name, phone.width), left: phone.left, top: phone.top },
    ])
    .png({ compressionLevel: 9 })
    .toFile(file);
}

await Promise.all([
  renderWindow("desktop"),
  renderWindow("desktop-terminal"),
  renderPhones(),
  renderWebsite(),
]);
