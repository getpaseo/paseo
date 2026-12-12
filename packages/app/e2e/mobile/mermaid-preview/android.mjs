// Open an Android chat with a single xychart-beta preview and its turn actions visible.
// Use the 700 × 500 chart from issue #9491. Capture the full card with:
// agent-device snapshot --raw --json > .artifacts/mermaid-preview.json
// node packages/app/e2e/mobile/mermaid-preview/android.mjs .artifacts/mermaid-preview.json
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const [, , snapshotPath] = process.argv;
assert(snapshotPath, "Pass an Android accessibility snapshot");
const { data } = JSON.parse(readFileSync(snapshotPath, "utf8"));
const cards = data.nodes.filter(
  (node) => node.label === "Diagram" && node.type === "android.widget.ImageButton",
);
assert.equal(cards.length, 1, "The chat must show one Mermaid preview");
const [{ rect }] = cards;
assert(rect?.width > 0 && rect.width < 1200, "Use a narrow Android viewport");
const ratio = rect.height / rect.width;
// Allow for the card padding around the 5:7 chart and rounding to physical pixels.
assert(
  ratio >= 0.68 && ratio <= 0.8,
  `Expected a fitted Mermaid card, got ${rect.width} × ${rect.height} pixels`,
);
console.log(`Mermaid card fits the chart: ${rect.width} × ${rect.height} pixels`);
