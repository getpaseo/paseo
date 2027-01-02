import { afterAll, beforeAll, expect, test } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free unfocused keyboard & aria-modal regression scene in the compiled GPUI
// binary. Bundle unfocused-keyboard-regression.fixture.js, launch the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass PASEO_GPUI_TEST_URL / TOKEN / SCENE=unfocused-keyboard.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const enabled = Boolean(endpoint) && process.env.PASEO_GPUI_TEST_SCENE === "unfocused-keyboard";

interface FocusReadout {
  focusedTag: number | null;
  focusedNode: {
    tag: number;
    testID?: string | null;
    component?: string;
    role?: string | null;
    label?: string | null;
  } | null;
}

let driver: GpuiDriver;

beforeAll(async () => {
  if (!enabled) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint: endpoint!, token });
});

afterAll(() => driver?.close());

async function readText(testID: string): Promise<string> {
  const node = await driver.nodeWithId(testID, true);
  return driver.getText(node.tag);
}

async function readFocus(): Promise<FocusReadout> {
  return driver.request<FocusReadout>("focusReadout");
}

async function expectFocusedTestID(testID: string): Promise<number> {
  let tag: number | null = null;
  await expect
    .poll(
      async () => {
        const focus = await readFocus();
        tag = focus.focusedTag;
        return focus.focusedNode?.testID ?? null;
      },
      { timeout: 5_000 },
    )
    .toBe(testID);
  if (tag === null) {
    throw new Error(`Expected focused tag for ${testID}`);
  }
  return tag;
}

async function expectUnfocused(): Promise<void> {
  await expect.poll(async () => (await readFocus()).focusedTag, { timeout: 5_000 }).toBeNull();
}

test.skipIf(!enabled)(
  "single-line TextInput Enter blur keeps window shortcuts and Tab alive",
  async () => {
    const plainInput = await driver.nodeWithId("plain-input", true);
    await driver.click(plainInput.tag);
    await expectFocusedTestID("plain-input");

    const beforeSubmit = Number(await readText("plain-submit-count"));
    const beforeCmdk = Number(await readText("cmdk-count"));

    await driver.pressKey("enter");
    await expect
      .poll(async () => Number(await readText("plain-submit-count")))
      .toBe(beforeSubmit + 1);
    await expectUnfocused();

    await driver.pressKey("secondary-k");
    await expect.poll(async () => Number(await readText("cmdk-count"))).toBe(beforeCmdk + 1);
    await expect.poll(() => readText("active-overlay")).toBe("command-center");
    await expectFocusedTestID("cc-input");

    await driver.pressKey("escape");
    await expect.poll(() => readText("active-overlay")).toBe("none");

    // Re-trigger Enter blur to verify Tab still enters tab order from unfocused window root.
    await driver.click(plainInput.tag);
    await expectFocusedTestID("plain-input");
    await driver.pressKey("enter");
    await expectUnfocused();

    await driver.pressKey("tab");
    await expect
      .poll(async () => (await readFocus()).focusedNode?.testID ?? null, { timeout: 5_000 })
      .toSatisfy(
        (id: string | null) => id === "bg-btn-1" || id === "plain-input" || id === "bg-btn-2",
      );
  },
  30_000,
);

test.skipIf(!enabled)(
  "chained CommandCenter to Rename modal Enter submit keeps Cmd+K working",
  async () => {
    const bgBtn1 = await driver.nodeWithId("bg-btn-1", true);
    await driver.click(bgBtn1.tag);
    await expectFocusedTestID("bg-btn-1");

    const beforeCmdk = Number(await readText("cmdk-count"));

    await driver.pressKey("secondary-k");
    await expect.poll(() => readText("active-overlay")).toBe("command-center");
    await expectFocusedTestID("cc-input");

    // Synchronously close CommandCenter and mount Rename modal inside one React batch.
    await driver.pressKey("enter");
    await expect.poll(() => readText("active-overlay")).toBe("rename");
    const renameTag = await expectFocusedTestID("rename-input");

    await driver.replaceText(renameTag, "Updated Title");
    await driver.pressKey("enter");

    await expect.poll(() => readText("active-overlay")).toBe("none");
    await expect.poll(() => readText("renamed-title")).toBe("Updated Title");

    await driver.pressKey("secondary-k");
    await expect.poll(async () => Number(await readText("cmdk-count"))).toBe(beforeCmdk + 2);
    await expect.poll(() => readText("active-overlay")).toBe("command-center");
    await expectFocusedTestID("cc-input");

    await driver.pressKey("escape");
    await expect.poll(() => readText("active-overlay")).toBe("none");
  },
  30_000,
);

test.skipIf(!enabled)(
  "Rename modal unchanged Enter keeps Escape closing the modal",
  async () => {
    const beforeEscape = Number(await readText("escape-count"));

    await driver.pressKey("secondary-k");
    await expect.poll(() => readText("active-overlay")).toBe("command-center");
    await expectFocusedTestID("cc-input");

    await driver.pressKey("enter");
    await expect.poll(() => readText("active-overlay")).toBe("rename");
    await expectFocusedTestID("rename-input");

    // Pressing Enter with unchanged title blurs the TextInput while keeping the modal open.
    await driver.pressKey("enter");
    await expect.poll(() => readText("active-overlay")).toBe("rename");
    await expectUnfocused();

    await driver.pressKey("escape");
    await expect.poll(() => readText("active-overlay")).toBe("none");
    await expect
      .poll(async () => Number(await readText("escape-count")))
      .toBeGreaterThan(beforeEscape);
  },
  30_000,
);

test.skipIf(!enabled)(
  "View role=dialog aria-modal isolates Tab traversal from background controls",
  async () => {
    const openBtn = await driver.nodeWithId("bg-btn-2", true);
    await driver.click(openBtn.tag);
    await expect.poll(() => readText("active-overlay")).toBe("aria-modal");
    const modalInputTag = await expectFocusedTestID("aria-modal-input");

    const seen = new Set<string | null>();
    for (let step = 0; step < 5; step += 1) {
      await driver.pressKey("tab");
      const id = (await readFocus()).focusedNode?.testID ?? null;
      seen.add(id);
      expect(["aria-modal-input", "aria-modal-close-btn"]).toContain(id);
    }
    expect(seen.has("aria-modal-input")).toBe(true);
    expect(seen.has("aria-modal-close-btn")).toBe(true);

    // Also verify Tab stays trapped inside the aria-modal dialog after Enter blurs to null.
    await driver.click(modalInputTag);
    await expectFocusedTestID("aria-modal-input");
    await driver.pressKey("enter");
    await expectUnfocused();

    await driver.pressKey("tab");
    const afterBlurTab = (await readFocus()).focusedNode?.testID ?? null;
    expect(["aria-modal-input", "aria-modal-close-btn"]).toContain(afterBlurTab);

    await driver.pressKey("escape");
    await expect.poll(() => readText("active-overlay")).toBe("none");
  },
  30_000,
);
