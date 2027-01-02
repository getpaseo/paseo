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

// Dark theme promptAccent is #7ccba0 (bright pastel green).
function countDarkAccentPixels(img: ElementCapture): number {
  let count = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * img.channels;
      const r = img.data[i]!;
      const g = img.data[i + 1]!;
      const b = img.data[i + 2]!;
      if (g > 155 && g > r + 30 && g > b + 10) count++;
    }
  }
  return count;
}

// Counts bright neutral glyphs (#fafafa on dark #2a2d2c background).
function countBrightTextPixels(img: ElementCapture): number {
  let count = 0;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * img.channels;
      if (img.data[i]! > 180 && img.data[i + 1]! > 180 && img.data[i + 2]! > 180) count++;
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

    const sentRichProps = await driver.request<{ accessibilityLabel?: string }>("getProps", {
      tag: sentRich.tag,
    });
    expect(sentRichProps.accessibilityLabel).toBe('/review @"packages/app/src/main.ts" /tdd');

    const editorImg = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
    const sentRichImg = await driver.captureElement((await nodeWithId("sent-rich-box", true)).tag);
    const sentPlainImg = await driver.captureElement(
      (await nodeWithId("sent-plain-box", true)).tag,
    );
    const sentThemedDark = await driver.captureElement(
      (await nodeWithId("sent-themed-box", true)).tag,
    );

    // Command/skill pills in both composer and sent prompt paint dark accent green (#7ccba0).
    expect(countDarkAccentPixels(editorImg)).toBeGreaterThan(20);
    expect(countDarkAccentPixels(sentRichImg)).toBeGreaterThan(20);
    expect(countDarkAccentPixels(sentPlainImg)).toBe(0);
    const themedDarkBright = countBrightTextPixels(sentThemedDark);
    expect(themedDarkBright).toBeGreaterThan(40);

    // Wrapper background and text color are held constant: the plain PromptText must show
    // zero pixel diff, while both pill-bearing views must visibly change when switching to light.
    await driver.click((await nodeWithId("btn-toggle-theme", true)).tag);
    await expect.poll(() => textOf("state-theme")).toBe("light");

    await expect
      .poll(async () => {
        const editorLight = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
        return diffPixelCount(editorImg, editorLight);
      })
      .toBeGreaterThan(100);
    const sentRichLight = await driver.captureElement(
      (await nodeWithId("sent-rich-box", true)).tag,
    );
    const sentPlainLight = await driver.captureElement(
      (await nodeWithId("sent-plain-box", true)).tag,
    );
    const sentThemedLight = await driver.captureElement(
      (await nodeWithId("sent-themed-box", true)).tag,
    );
    expect(diffPixelCount(sentRichImg, sentRichLight)).toBeGreaterThan(100);
    expect(diffPixelCount(sentPlainImg, sentPlainLight)).toBe(0);
    // Unistyles-styled PromptText inside React.memo must drop bright text pixels when switching to light.
    expect(countBrightTextPixels(sentThemedLight)).toBe(0);
    expect(diffPixelCount(sentThemedDark, sentThemedLight)).toBeGreaterThan(100);

    // Toggle back to dark for remaining assertions and verify text color recovers on Light -> Dark.
    await driver.click((await nodeWithId("btn-toggle-theme", true)).tag);
    await expect.poll(() => textOf("state-theme")).toBe("dark");
    await expect
      .poll(async () => {
        const sentThemedDarkAgain = await driver.captureElement(
          (await nodeWithId("sent-themed-box", true)).tag,
        );
        return countBrightTextPixels(sentThemedDarkAgain);
      })
      .toBe(themedDarkBright);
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

    const expectedModEnterPrefix = process.platform === "darwin" ? "meta+Enter|" : "ctrl+Enter|";
    await driver.pressKey("secondary-enter");
    await expect.poll(() => textOf("state-last-key")).toContain(expectedModEnterPrefix);

    // Shift+Enter inserts a newline and increments rendered lines by exactly 1.
    const linesBeforeShiftEnter = Number(await textOf("state-lines"));
    await driver.pressKey("shift-enter");
    await expect
      .poll(async () => Number(await textOf("state-lines")))
      .toBe(linesBeforeShiftEnter + 1);

    // Silent handle replaceText (undoable: false & undoable: true) and reset emit zero change/selection events.
    const changesBeforeSilent = Number(await textOf("state-change-count"));
    const selectionsBeforeSilent = Number(await textOf("state-selection-count"));
    await driver.click((await nodeWithId("btn-replace-silent", true)).tag);
    await driver.click((await nodeWithId("btn-replace-undoable", true)).tag);
    await driver.click((await nodeWithId("btn-reset-handle", true)).tag);
    await driver.request("waitForIdle", { timeout: 2000 });
    expect(Number(await textOf("state-change-count"))).toBe(changesBeforeSilent);
    expect(Number(await textOf("state-selection-count"))).toBe(selectionsBeforeSilent);

    await driver.click(editor.tag);
    await typeKeys("!");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify("!"));
    expect(Number(await textOf("state-change-count"))).toBe(changesBeforeSilent + 1);

    // Clear and type `/deploy ` as real keystrokes; before extending the prompt catalog it stays plain.
    await driver.pressKey("backspace");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify(""));
    await typeKeys("/deploy ");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify("/deploy "));
    const beforeExtend = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
    expect(countDarkAccentPixels(beforeExtend)).toBe(0);

    // Prompt identity change re-tokenizes typed `/deploy ` into a green accent pill.
    await driver.click((await nodeWithId("btn-extend-prompt", true)).tag);
    await expect
      .poll(async () => {
        const afterExtend = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
        return countDarkAccentPixels(afterExtend);
      })
      .toBeGreaterThan(20);

    // Paste delegation via clipboard + secondary-v applies returned text.
    await driver.request("setClipboardText", { text: "hello" });
    await driver.click(editor.tag);
    await driver.pressKey("secondary-v");
    await expect.poll(() => textOf("state-last-paste")).toBe("hello|files:0");
    await expect.poll(() => textOf("state-last-text")).toContain("PASTED:hello");

    // Switching documentKey while focused (via reserved Escape, without stealing focus) keeps
    // native focus, focusReadout, and handle.isFocused() all true, clears stale pills, and directs
    // subsequent keystrokes into the new draft.
    await driver.pressKey("escape");
    await expect
      .poll(async () => {
        const img = await driver.captureElement((await nodeWithId("editor-box", true)).tag);
        return countDarkAccentPixels(img);
      })
      .toBe(0);
    await driver.pressKey("tab");
    await expect.poll(() => textOf("state-handle-focused")).toBe("true");
    await expect.poll(() => textOf("state-focused")).toBe("true");
    // Handle snapshot must report the caret at the end, matching where the next keystroke lands.
    await expect.poll(() => textOf("state-last-key")).toBe("Tab|Doc B plain text|16-16");
    const focusAfterSwitch = await driver.request<{ focusedNode?: { testID?: string } }>(
      "focusReadout",
    );
    expect(focusAfterSwitch.focusedNode?.testID).toBe("prompt-editor");
    await typeKeys("z");
    await expect.poll(() => textOf("state-last-text")).toBe(JSON.stringify("Doc B plain textz"));
  },
  40_000,
);
