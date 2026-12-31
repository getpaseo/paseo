import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  computeOutlineListScrollTop,
  resolveChatOutlineTickRange,
  resolveOutlineListCenterIndex,
} from "../src/agent-stream/chat-outline/model";
import { connectGpuiDriver, type ElementCapture, type GpuiDriver } from "./driver-client";

// Runs the daemon-free chat outline scene in the compiled GPUI app. Bundle
// chat-outline-regression.fixture.js, start the driver-enabled binary with RN_GPUI_BUNDLE pointing
// at it, and pass PASEO_GPUI_TEST_URL / TOKEN / SCENE=chat-outline.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const enabled = Boolean(endpoint) && process.env.PASEO_GPUI_TEST_SCENE === "chat-outline";
const screenshotDirectory = path.resolve(
  import.meta.dirname,
  "../../../.artifacts/gpui/chat-outline",
);

const ROW_HEIGHT = 28;
const LIST_PADDING = 4;
const LONG_COUNT = 100;
const LIST_WIDTH = 320;
const LIST_HEIGHT = 316;
const LIST_BORDER = 1;
const MAX_LIST_OFFSET = LONG_COUNT * ROW_HEIGHT + LIST_PADDING * 2 - LIST_HEIGHT;

const LAST_TICK = "chat-outline-range-tick-23";
const ROW = "chat-outline-list-row-";
// More than the ticks and the controls together, so running out means focus went astray.
const MAX_PRESSES = 40;

let driver: GpuiDriver;

async function find(testID: string) {
  return (await driver.query("testID", testID, { exact: true }))[0];
}

/** Where an element is in the window, which is what mouse input takes. */
async function windowFrame(testID: string) {
  await expect.poll(async () => (await find(testID))?.frame.height ?? 0).toBeGreaterThan(0);
  return (await find(testID))!.frame;
}

async function isShown(testID: string): Promise<boolean> {
  return (await find(testID)) !== undefined;
}

async function press(testID: string): Promise<void> {
  await driver.click((await driver.nodeWithId(testID, true)).tag);
}

async function jumps(): Promise<number[]> {
  return JSON.parse(await driver.getText((await driver.nodeWithId("jumps")).tag)) as number[];
}

async function scrollOffset(testID: string): Promise<number> {
  const node = (await driver.nodeWithId(testID)) as unknown as { scrollOffset: [number, number] };
  return Math.abs(node.scrollOffset[1]);
}

async function railPoint(tick: number, tickCount = 24): Promise<{ x: number; y: number }> {
  const { x, y, height } = await windowFrame("chat-outline-rail");
  return { x: x + 16, y: y + ((tick + 0.5) * height) / tickCount };
}

async function pointAtTick(tick: number): Promise<void> {
  await driver.request("mouseMove", await railPoint(tick));
}

/** Rests on a tick until the outline opens what it has for it. */
async function openAtTick(tick: number, opened: string): Promise<void> {
  await pointAtTick(tick);
  await expect.poll(() => isShown(opened), { timeout: 5_000 }).toBe(true);
}

async function focusedId(): Promise<string> {
  const { focusedNode } = await driver.request<{ focusedNode: { testID?: string } | null }>(
    "focusReadout",
  );
  return focusedNode?.testID ?? "";
}

/** Presses `key` until focus reaches an element whose testID starts with `prefix`. */
async function moveFocusTo(prefix: string, key: "tab" | "shift-tab"): Promise<void> {
  const visited: string[] = [];
  for (let presses = 0; presses < MAX_PRESSES; presses++) {
    const id = await focusedId();
    if (id.startsWith(prefix)) return;
    visited.push(id);
    await driver.pressKey(key);
  }
  throw new Error(`Focus never reached ${prefix}, and went ${visited.join(" ")}`);
}

/**
 * Waits until an element that just mounted has been drawn. GPUI loses the focus event of a view that
 * Tab reaches before that, which a person cannot do and this test can.
 */
async function waitUntilDrawn(testID: string): Promise<void> {
  await driver.captureElement((await driver.nodeWithId(testID, true)).tag);
}

/** Shows the long chat, whose button keeps focus, and backs from there into the last tick. */
async function focusLastTick(): Promise<void> {
  await press("show-long");
  await expect.poll(focusedId).toBe("show-long");
  await waitUntilDrawn(LAST_TICK);
  await moveFocusTo(LAST_TICK, "shift-tab");
  await expect.poll(() => isShown("chat-outline-list")).toBe(true);
  await waitUntilDrawn("chat-outline-list");
}

async function leaveOutline(): Promise<void> {
  await driver.pressKey("escape");
  await driver.request("mouseMove", { x: 900, y: 40 });
  await expect.poll(() => isShown("chat-outline-list")).toBe(false);
  await expect.poll(() => isShown("chat-outline-preview")).toBe(false);
}

function save(name: string, capture: ElementCapture): void {
  writeFileSync(path.join(screenshotDirectory, `${name}.png`), capture.bytes);
}

beforeAll(async () => {
  if (!enabled) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  mkdirSync(screenshotDirectory, { recursive: true });
  driver = await connectGpuiDriver({ endpoint: endpoint!, token });
  await driver.request("setWindowSize", { width: 1400, height: 900 });
});

afterAll(() => driver?.close());

// The scrub test captures dozens of frames, which takes a busy machine more than five seconds.
describe.skipIf(!enabled)("chat outline on GPUI", { timeout: 30_000 }, () => {
  beforeEach(leaveOutline);

  test("a short chat previews the prompt under the pointer and jumps to it", async () => {
    await press("show-short");
    await openAtTick(4, "chat-outline-preview");
    await expect.poll(async () => (await driver.query("text", "Prompt 5:")).length).toBe(1);
    expect(await isShown("chat-outline-list")).toBe(false);

    await driver.clickAt(await railPoint(4));
    await expect.poll(async () => (await jumps()).at(-1)).toBe(50);
  });

  test("every frame of a scrub has the rows and the tint of one tick", async () => {
    await press("show-long");
    const activeRow = ((await jumps()).at(-1) ?? 0) / 10 - 1;
    const ticks = [0, 23, 12, 1, 22, 6, 18, 23, 0];
    await openAtTick(0, "chat-outline-list");
    for (const tick of ticks) {
      await pointAtTick(tick);
      await expectListAt(tick);
    }

    // The last tick is where the pointer still is, so the first frame may show it.
    let previous = ticks.at(-1)!;
    for (const tick of ticks) {
      await pointAtTick(tick);
      const list = await driver.nodeWithId("chat-outline-list", true);
      const frame = await driver.captureElement(list.tag);
      const shown = [previous, tick].filter((candidate) =>
        showsTick(frame, { tick: candidate, activeRow }),
      );
      if (shown.length === 0) save(`mixed-frame-${previous}-${tick}`, frame);
      expect(shown, `frame while moving from tick ${previous} to ${tick}`).not.toEqual([]);
      previous = tick;
    }
  });

  test("the wheel over the rail scrolls the list and never the chat", async () => {
    await press("show-long");
    await openAtTick(0, "chat-outline-list");
    const rail = await driver.nodeWithId("chat-outline-rail", true);
    await driver.request("scroll", { tag: rail.tag, dx: 0, dy: -200 });
    await expect.poll(() => scrollOffset("chat-outline-list-scroll")).toBeGreaterThan(0);
    for (let turn = 0; turn < 20; turn++) {
      await driver.request("scroll", { tag: rail.tag, dx: 0, dy: -400 });
    }
    await expect.poll(() => scrollOffset("chat-outline-list-scroll")).toBe(MAX_LIST_OFFSET);
    expect(await scrollOffset("transcript")).toBe(0);
  });

  test("the list holds still under the pointer and jumps from a row", async () => {
    await press("show-long");
    await openAtTick(12, "chat-outline-list");
    const list = await windowFrame("chat-outline-list");
    const offset = destinationOf(12);
    await expectListAt(12);
    const x = list.x + list.width / 2;
    const y = list.y + list.height / 2;
    await driver.request("mouseMove", { x, y: y + ROW_HEIGHT });
    await driver.request("mouseMove", { x, y });
    expect(await scrollOffset("chat-outline-list-scroll")).toBe(offset);

    await driver.clickAt({ x, y });
    const row = Math.floor((offset + list.height / 2 - LIST_BORDER - LIST_PADDING) / ROW_HEIGHT);
    await expect.poll(async () => (await jumps()).at(-1)).toBe((row + 1) * 10);
    await expect.poll(() => isShown("chat-outline-list")).toBe(false);
  });

  test("Escape puts the preview away", async () => {
    await press("show-short");
    await openAtTick(4, "chat-outline-preview");
    await driver.pressKey("escape");
    await expect.poll(() => isShown("chat-outline-preview")).toBe(false);
  });

  test("a focused tick opens the list, Escape closes it and Enter jumps", async () => {
    await focusLastTick();
    await driver.pressKey("escape");
    await expect.poll(() => isShown("chat-outline-list")).toBe(false);

    const jumpsBefore = (await jumps()).length;
    await driver.pressKey("enter");
    await expect.poll(async () => (await jumps()).length).toBe(jumpsBefore + 1);
  });

  test("Tab into the list shows the row it focuses, and Enter jumps to it", async () => {
    await focusLastTick();
    await moveFocusTo(ROW, "tab");
    const seq = Number((await focusedId()).slice(ROW.length));
    const top = LIST_PADDING + (seq / 10 - 1) * ROW_HEIGHT;
    // Tab enters at the row just above the view, so showing it moves the list off its end.
    expect(top).toBeLessThan(MAX_LIST_OFFSET);
    await expect.poll(() => scrollOffset("chat-outline-list-scroll")).toBe(top - LIST_PADDING);

    await driver.pressKey("enter");
    await expect.poll(async () => (await jumps()).at(-1)).toBe(seq);
    await expect.poll(() => isShown("chat-outline-list")).toBe(false);
  });

  // Leaves pictures of both themes to look at.
  test("opens the preview and the list in both themes", async () => {
    for (const theme of ["dark", "light"]) {
      await press("show-short");
      await openAtTick(9, "chat-outline-preview");
      save(`${theme}-short`, await driver.captureWindow());
      await leaveOutline();
      await press("show-long");
      await openAtTick(9, "chat-outline-list");
      save(`${theme}-long`, await driver.captureWindow());
      await leaveOutline();
      await press("toggle-theme");
    }
  });
});

/** Where the list goes when the pointer is on a tick. */
function destinationOf(tick: number): number {
  return computeOutlineListScrollTop({
    targetPromptIndex: resolveOutlineListCenterIndex(resolveChatOutlineTickRange(tick, LONG_COUNT)),
    promptCount: LONG_COUNT,
  });
}

async function expectListAt(tick: number): Promise<void> {
  await expect.poll(() => scrollOffset("chat-outline-list-scroll")).toBe(destinationOf(tick));
}

/**
 * Whether every whole row in the frame is drawn where the tick scrolls it, bright if the tick stands
 * for it or the reader is on it, and dim otherwise. Reads the dark theme.
 */
function showsTick(
  frame: ElementCapture,
  { tick, activeRow }: { tick: number; activeRow: number },
): boolean {
  const { start, end } = resolveChatOutlineTickRange(tick, LONG_COUNT);
  const offset = destinationOf(tick);
  const first = Math.ceil((offset - LIST_PADDING) / ROW_HEIGHT);
  const viewportHeight = LIST_HEIGHT - LIST_BORDER * 2;
  for (let row = Math.max(0, first); row < LONG_COUNT; row++) {
    const top = LIST_PADDING + row * ROW_HEIGHT - offset;
    if (top + ROW_HEIGHT > viewportHeight) break;
    const brightness = titleBrightness(frame, LIST_BORDER + top);
    const isBright = (row >= start && row < end) || row === activeRow;
    if (brightness < DIM_TEXT || brightness > BRIGHT_TEXT !== isBright) return false;
  }
  return true;
}

const DIM_TEXT = 60;
const BRIGHT_TEXT = 200;

/** The brightest pixel in a row's title, which is the text's colour, or the background's. */
function titleBrightness(frame: ElementCapture, top: number): number {
  const scale = frame.width / LIST_WIDTH;
  let brightest = 0;
  for (let y = Math.ceil((top + 4) * scale); y < (top + ROW_HEIGHT - 4) * scale; y++) {
    for (let x = Math.ceil(32 * scale); x < 200 * scale; x++) {
      brightest = Math.max(brightest, frame.data[(y * frame.width + x) * frame.channels]!);
    }
  }
  return brightest;
}
