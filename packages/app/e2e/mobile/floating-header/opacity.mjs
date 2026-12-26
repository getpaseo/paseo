// Capture two Android screenshots and the agent-device JSON snapshot from the same
// open chat. Scroll the chat between screenshots with the composer keyboard closed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PNG } from "pngjs";

const [beforePath, afterPath, snapshotPath] = process.argv.slice(2);
const before = PNG.sync.read(readFileSync(beforePath));
const after = PNG.sync.read(readFileSync(afterPath));
assert.equal(before.width, after.width);
assert.equal(before.height, after.height);

const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
const header = snapshot.data.nodes.find((node) => node.identifier === "floating-header")?.rect;
assert(header && header.height > 0, "The compact floating header must be visible");

function countChangedPixels(top, bottom) {
  let changed = 0;
  // Skip the right edge, where the system scroll indicator is animated.
  const right = header.x + Math.floor(header.width * 0.96);
  for (let y = top; y < bottom; y++) {
    for (let x = header.x; x < right; x++) {
      const offset = (y * before.width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        const index = offset + channel;
        if (Math.abs(before.data[index] - after.data[index]) > 4) {
          changed++;
          break;
        }
      }
    }
  }
  return changed;
}

const headerBottom = header.y + header.height;
const chatChanges = countChangedPixels(
  headerBottom,
  Math.min(before.height, headerBottom + before.height / 3),
);
assert(chatChanges > 100, "The chat must visibly move between captures");
const headerChanges = countChangedPixels(Math.floor(header.y + header.height * 0.6), headerBottom);
assert.equal(headerChanges, 0, "Scrolling content must stay hidden behind the header controls");
console.log("Chat moved while the floating header stayed opaque");
