import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { PNG } from "pngjs";

// Generate resolution-chart.png in an Android test workspace with the "fixture" command.
// Open it from Files on a 1080 x 2400 emulator, pinch out by 4x at (540, 1250),
// then pass the zoomed screenshot from adb exec-out screencap -p to the "check" command.
const [command, path] = process.argv.slice(2);
assert.ok(path && ["fixture", "check"].includes(command), "Use fixture <png> or check <png>");

if (command === "fixture") {
  const chart = new PNG({ width: 4000, height: 3000 });
  for (let x = 0; x < chart.width; x++) {
    const shade = Math.floor(x / 3) % 2 === 0 ? 0 : 255;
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

  // At this zoom, the center of each three-pixel stripe should be nearly black or white.
  // Antialiased edges may stay gray, so sample a wide span and allow for those pixels.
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
