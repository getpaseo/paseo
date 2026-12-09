// On an Android emulator with the light theme, open a workspace with eleven tabs
// and a visible project subtitle in a compact pane. Set system font size to 200%.
// Capture the pane with `agent-device screenshot` and `agent-device snapshot --json`.
// Usage: node packages/app/e2e/mobile/compact-header/check-android-font-scale.mjs screenshot.png snapshot.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PNG } from "pngjs";

const [screenshot, snapshot] = process.argv.slice(2);
const image = PNG.sync.read(readFileSync(screenshot));
const { data } = JSON.parse(readFileSync(snapshot, "utf8"));
const subtitle = data.nodes.find((node) => node.identifier === "workspace-header-subtitle");
const trigger = data.nodes.find((node) => node.identifier === "workspace-tab-switcher-trigger");
assert(subtitle?.label && subtitle.rect, "The compact header must show a project subtitle");
assert.equal(trigger?.label, "Switch tabs (11 open)");
const count = data.nodes.find((node) => node.parentIndex === trigger.index && node.label === "11");
assert(count?.rect, "The switcher must show the count inside its badge");

function inkByRow({ x, y, width, height }) {
  return Array.from({ length: height }, (_, row) => {
    let ink = 0;
    for (let column = 0; column < width; column++) {
      const offset = ((y + row) * image.width + x + column) * 4;
      if (image.data[offset] < 200) ink++;
    }
    return ink;
  });
}

const subtitleRows = inkByRow(subtitle.rect);
assert(
  subtitleRows.some((row) => row > 0),
  "The screenshot must contain the subtitle",
);

// Scan the center of the button, inside the badge's side borders. The bottom
// border is the first full line of ink in its lower half.
const badgeRows = inkByRow({
  x: count.rect.x,
  y: Math.round(trigger.rect.y + trigger.rect.height / 2),
  width: count.rect.width,
  height: Math.floor(trigger.rect.height / 2),
});
const bottomBorder = badgeRows.findIndex((row) => row === count.rect.width);
assert(bottomBorder > 0, "The screenshot must contain the bottom border of the badge");
assert(
  badgeRows.slice(0, bottomBorder).some((row) => row > 0),
  "The badge must contain visible digits",
);

const violations = [];
if (subtitleRows.at(-1) > 0) violations.push("Subtitle ink reaches the bottom of its text view");
if (badgeRows[bottomBorder - 1] > 0) violations.push("Tab count ink touches the bottom border");
assert.deepEqual(violations, []);
