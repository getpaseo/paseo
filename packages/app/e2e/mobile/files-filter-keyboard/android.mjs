import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

// Opening a file from the filtered Files tree must close the software keyboard.
//
// Before running, on a phone-sized device with a software keyboard enabled, open
// Explorer -> Files in a workspace where the first match for the query is a file.
// The app must already run the checkout being verified against a real daemon.
const serial = process.env.ANDROID_SERIAL ?? "emulator-5554";
const query = process.env.PASEO_FILES_FILTER_QUERY ?? "README";

function adb(...args) {
  return execFileSync("adb", ["-s", serial, ...args], { encoding: "utf8", timeout: 60_000 });
}
function findNode(id) {
  adb("shell", "uiautomator", "dump", "/sdcard/files-filter-keyboard.xml");
  const tree = adb("exec-out", "cat", "/sdcard/files-filter-keyboard.xml");
  const node = tree.match(new RegExp(`<node [^>]*resource-id="${id}"[^>]*>`))?.[0];
  const bounds = node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
  if (!bounds) return null;
  const [left, top, right, bottom] = bounds.slice(1).map(Number);
  return { x: Math.round((left + right) / 2), y: Math.round((top + bottom) / 2) };
}
async function waitForNode(id) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const node = findNode(id);
    if (node) return node;
    await setTimeout(250);
  }
  throw new Error(`Timed out waiting for ${id}`);
}
function tap({ x, y }) {
  adb("shell", "input", "tap", String(x), String(y));
}
async function waitForKeyboard(shown) {
  let stable = 0;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = adb("shell", "dumpsys", "input_method");
    stable = /^ {2}mInputShown=true$/m.test(state) === shown ? stable + 1 : 0;
    if (stable === 3) return;
    await setTimeout(200);
  }
  assert.fail(`Keyboard did not settle at shown=${shown}`);
}

const clear = findNode("files-filter-clear");
if (clear) tap(clear);
tap(await waitForNode("files-filter-input"));
await waitForKeyboard(true);
adb("shell", "input", "text", query);
const match = await waitForNode("file-filter-row-0");
await waitForKeyboard(true); // Typing and new results leave the keyboard up.

tap(match);
await waitForNode("sheet-tab-body");
await waitForKeyboard(false);
console.log("PASS: opening a filtered file closes the keyboard");
