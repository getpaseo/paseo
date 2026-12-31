import { afterAll, beforeAll, expect, test } from "vitest";
import { connectGpuiDriver, type ElementCapture, type GpuiDriver } from "./driver-client";

const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const richPromptFixture = process.env.PASEO_GPUI_TEST_SCENE === "rich-prompt";

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token, settleMs: 600 });
});

afterAll(() => driver?.close());

async function nodeWithId(testID: string, requireLayout = false) {
  return driver.nodeWithId(testID, requireLayout);
}

async function textOf(testID: string): Promise<string> {
  return (await nodeWithId(testID)).text ?? "";
}

function diffPixelCount(a: ElementCapture, b: ElementCapture): number {
  const w = Math.min(a.width, b.width);
  const h = Math.min(a.height, b.height);
  let diff = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ia = (y * a.width + x) * a.channels;
      const ib = (y * b.width + x) * b.channels;
      if (
        Math.abs(a.data[ia]! - b.data[ib]!) > 12 ||
        Math.abs(a.data[ia + 1]! - b.data[ib + 1]!) > 12 ||
        Math.abs(a.data[ia + 2]! - b.data[ib + 2]!) > 12
      ) {
        diff++;
      }
    }
  }
  return diff;
}

function countGreenAccentPixels(img: ElementCapture): number {
  let count = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * img.channels;
      const r = img.data[i]!;
      const g = img.data[i + 1]!;
      const b = img.data[i + 2]!;
      if (g > r + 15 && g > b + 5) count++;
    }
  }
  return count;
}

async function typeKeys(text: string): Promise<void> {
  for (const ch of text) {
    await driver.pressKey(ch === " " ? "space" : ch);
  }
}

test.skipIf(!endpoint || !richPromptFixture)(
  "PromptEditor and PromptText resolve to PaseoPromptEditorView and PaseoPromptTextView with visible pills",
  async () => {
    const editor = await nodeWithId("prompt-editor", true);
    const sentRich = await nodeWithId("sent-rich", true);
    const sentPlain = await nodeWithId("sent-plain", true);

    expect(editor.component).toBe("PaseoPromptEditorView");
    expect(sentRich.component).toBe("PaseoPromptTextView");
    expect(sentPlain.component).toBe("PaseoPromptTextView");

    const editorImg = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
    const sentRichImg = await driver.captureElement((await nodeWithId("sent-rich-box", true)).tag);
    const sentPlainImg = await driver.captureElement(
      (await nodeWithId("sent-plain-box", true)).tag,
    );

    // Command/skill pills in both composer and sent prompt paint accent green pixels (dark theme).
    expect(countGreenAccentPixels(editorImg)).toBeGreaterThan(20);
    expect(countGreenAccentPixels(sentRichImg)).toBeGreaterThan(20);
    expect(countGreenAccentPixels(sentPlainImg)).toBe(0);

    // Theme toggle visibly updates both editor and sent prompt bubbles.
    await driver.click((await nodeWithId("btn-toggle-theme", true)).tag);
    await expect.poll(() => textOf("state-theme")).toBe("light");

    const editorLight = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
    const sentRichLight = await driver.captureElement(
      (await nodeWithId("sent-rich-box", true)).tag,
    );
    expect(diffPixelCount(editorImg, editorLight)).toBeGreaterThan(500);
    expect(diffPixelCount(sentRichImg, sentRichLight)).toBeGreaterThan(500);

    // Toggle back to dark for remaining assertions.
    await driver.click((await nodeWithId("btn-toggle-theme", true)).tag);
    await expect.poll(() => textOf("state-theme")).toBe("dark");
  },
  30_000,
);

test.skipIf(!endpoint || !richPromptFixture)(
  "PromptTextView highlights abbreviated file pill when Chat Find range matches hidden directory",
  async () => {
    const before = await driver.captureElement((await nodeWithId("highlight-box", true)).tag);
    await driver.click((await nodeWithId("btn-toggle-highlight", true)).tag);
    await expect
      .poll(async () => {
        const after = await driver.captureElement((await nodeWithId("highlight-box", true)).tag);
        return diffPixelCount(before, after);
      })
      .toBeGreaterThan(50);
  },
  20_000,
);

test.skipIf(!endpoint || !richPromptFixture)(
  "PromptEditor captures reserved keys synchronously, handles Shift+Enter line growth, silent handle calls, prompt re-tokenization, and paste",
  async () => {
    const editor = await nodeWithId("prompt-editor", true);
    await driver.click(editor.tag);
    await expect.poll(() => textOf("state-focused")).toBe("true");

    const initialChanges = Number(await textOf("state-change-count"));

    // Reserved keys emit onKeyPress synchronously with live UI-thread snapshot.
    await driver.pressKey("enter");
    await expect.poll(() => textOf("state-last-key")).toContain("Enter|");
    expect(Number(await textOf("state-change-count"))).toBe(initialChanges);

    await driver.pressKey("up");
    await expect.poll(() => textOf("state-last-key")).toContain("ArrowUp|");

    await driver.pressKey("secondary-enter");
    await expect.poll(() => textOf("state-last-key")).toContain("Enter|");

    // Shift+Enter inserts a newline and increments rendered lines without being reserved.
    await driver.pressKey("shift-enter");
    await expect.poll(async () => Number(await textOf("state-lines"))).toBeGreaterThanOrEqual(2);

    // Silent handle replaceText (undoable: false & undoable: true) and reset emit no events.
    const changesBeforeSilent = Number(await textOf("state-change-count"));
    const selectionsBeforeSilent = Number(await textOf("state-selection-count"));
    await driver.click((await nodeWithId("btn-replace-silent", true)).tag);
    await driver.click((await nodeWithId("btn-replace-undoable", true)).tag);
    await driver.click((await nodeWithId("btn-reset-handle", true)).tag);
    await driver.click(editor.tag);
    await typeKeys("!");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify("!"));
    // Only the single real keystroke "!" should have incremented changeCount.
    expect(Number(await textOf("state-change-count"))).toBe(changesBeforeSilent + 1);
    expect(Number(await textOf("state-selection-count"))).toBeGreaterThanOrEqual(
      selectionsBeforeSilent,
    );

    // Clear and type `/deploy ` as real keystrokes; before extending the prompt catalog it stays plain.
    await driver.pressKey("backspace");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify(""));
    await typeKeys("/deploy ");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify("/deploy "));
    const beforeExtend = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
    expect(countGreenAccentPixels(beforeExtend)).toBe(0);

    // Prompt identity change re-tokenizes typed `/deploy ` into a green accent pill.
    await driver.click((await nodeWithId("btn-extend-prompt", true)).tag);
    await expect
      .poll(async () => {
        const afterExtend = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
        return countGreenAccentPixels(afterExtend);
      })
      .toBeGreaterThan(20);

    // Paste delegation via clipboard + secondary-v applies returned text.
    await driver.request("setClipboardText", { text: "hello" });
    await driver.click(editor.tag);
    await driver.pressKey("secondary-v");
    await expect.poll(() => textOf("state-last-paste")).toBe("hello|files:0");
    await expect.poll(() => textOf("state-last-text")).toContain("PASTED:hello");

    // Switching documentKey loads the new document cleanly with no stale pills.
    await driver.click((await nodeWithId("btn-switch-doc", true)).tag);
    await expect
      .poll(async () => {
        const img = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
        return countGreenAccentPixels(img);
      })
      .toBe(0);
  },
  40_000,
);
