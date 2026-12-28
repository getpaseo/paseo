import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";

// Generate resolution-chart.png in an Android test workspace with the "fixture" command.
// Open it from Files on a 1080 x 2400 emulator, pinch out by 4x at (540, 1250),
// then pass the zoomed screenshot from adb exec-out screencap -p to the "check" command.
// Generate a 6,000 x 5,000 PNG with "fixture-large" to exercise Android's bitmap size
// limit. Open it from Files at fit and pass the screenshot to the same "check" command.
// Pass the width and height from Expo Image's onLoad event to "check-decode" on an
// emulator with the default 100 MiB canvas limit.
const [command, path, height] = process.argv.slice(2);
assert.ok(
  path && ["fixture", "fixture-large", "check", "check-decode"].includes(command),
  "Use fixture <png>, fixture-large <png>, check <png>, or check-decode <width> <height>",
);

if (command === "check-decode") {
  const width = Number(path);
  const decodedHeight = Number(height);
  assert.ok(width > 0 && decodedHeight > 0, "Provide the positive decoded dimensions");
  assert.ok(
    width * decodedHeight * 4 <= 100 * 1024 * 1024,
    `Decoded bitmap exceeds 100 MiB at ${width} × ${decodedHeight}`,
  );
} else if (command === "fixture" || command === "fixture-large") {
  const size =
    command === "fixture-large" ? { width: 6000, height: 5000 } : { width: 4000, height: 3000 };
  const chart = new PNG(size);
  const stripeWidth = command === "fixture-large" ? 240 : 3;
  for (let x = 0; x < chart.width; x++) {
    const shade = Math.floor(x / stripeWidth) % 2 === 0 ? 0 : 255;
    chart.data.set([shade, shade, shade, 255], x * 4);
  }
  for (let y = 1; y < chart.height; y++) {
    chart.data.copy(chart.data, y * chart.width * 4, 0, chart.width * 4);
  }
  writeFileSync(path, PNG.sync.write(chart));
} else {
  const screenshot = PNG.sync.read(readFileSync(path));
  assert.equal(screenshot.width, 1080, "Use a 1080 x 2400 emulator");
  assert.equal(screenshot.height, 2400, "Use a 1080 x 2400 emulator");

  // The center of each stripe should be nearly black or white. Antialiased edges
  // may stay gray, so sample a wide span and allow for those pixels.
  const row = 1200;
  let dark = 0;
  let light = 0;
  for (let x = 340; x < 740; x++) {
    const shade = screenshot.data[(row * screenshot.width + x) * 4];
    if (shade < 35) dark++;
    if (shade > 220) light++;
  }

  assert.ok(
    dark >= 80 && light >= 80,
    `Fine stripes lost contrast (${dark} dark, ${light} light pixels)`,
  );
}
