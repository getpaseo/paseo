// Assert that a scrolled-to-the-end tool call sheet keeps its error box above the system
// navigation bar, from a `uiautomator dump` capture of the Android screen.
// node assert-bottom-clear.mjs <uiautomator.xml> <navigation-bar-height-px>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const [, , dumpPath, navigationBarHeight] = process.argv;
assert(
  dumpPath && navigationBarHeight,
  "Pass a uiautomator XML path and the navigation bar height",
);

const nodes = [...readFileSync(dumpPath, "utf8").matchAll(/<node ([^>]*)>/g)].map(([, attrs]) => {
  const bounds = attrs.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  assert(bounds, "Every node must carry bounds");
  return {
    className: attrs.match(/class="([^"]*)"/)?.[1] ?? "",
    text: attrs.match(/\btext="([^"]*)"/)?.[1] ?? "",
    bottom: Number(bounds[4]),
  };
});

const screenBottom = Math.max(...nodes.map((node) => node.bottom));
const errorTitle = nodes.findIndex(
  (node) => node.className === "android.widget.TextView" && node.text === "ERROR",
);
assert(errorTitle >= 0, "The tool call's ERROR section must be visible");
const errorBox = nodes
  .slice(errorTitle)
  .find((node) => node.className === "android.widget.HorizontalScrollView");
assert(errorBox, "The ERROR section must contain its scrollable error box");

const clearLimit = screenBottom - Number(navigationBarHeight);
assert(
  errorBox.bottom <= clearLimit,
  `Error box ends at ${errorBox.bottom}, below the navigation bar top ${clearLimit}`,
);
console.log("PASS: the error box ends above the navigation bar");
