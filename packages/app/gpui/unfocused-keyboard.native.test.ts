import type { FocusReadout } from "@react-native-gpui/driver";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { connectGpuiDriver, type GpuiDriver } from "./driver-client";

// Runs the daemon-free unfocused keyboard & aria-modal regression scene in the compiled GPUI
// binary. Bundle unfocused-keyboard-regression.fixture.js, launch the driver-enabled binary with
// RN_GPUI_BUNDLE pointing at it, and pass PASEO_GPUI_TEST_URL / TOKEN / SCENE=unfocused-keyboard.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const enabled = Boolean(endpoint) && process.env.PASEO_GPUI_TEST_SCENE === "unfocused-keyboard";

let driver: GpuiDriver;

beforeAll(async () => {
  if (!enabled) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint: endpoint!, token });
});

afterEach(async () => {
  if (!enabled || !driver) return;
  const overlay = await readText("active-overlay").catch(() => "none");
  if (overlay !== "none") {
    await driver.pressKey("escape");
    await expect.poll(() => readText("active-overlay"), { timeout: 5_000 }).toBe("none");
  }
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
        tag = focus.focusedTag ?? null;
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

async function expectFocusedOneOf(allowed: readonly string[]): Promise<string> {
  let current = "";
  await expect
    .poll(
      async () => {
        const id = (await readFocus()).focusedNode?.testID ?? "";
        current = id;
        return allowed.includes(id);
      },
      { timeout: 5_000 },
    )
    .toBe(true);
  return current;
}

async function expectUnfocused(): Promise<void> {
  await expect
    .poll(async () => (await readFocus()).focusedTag ?? null, { timeout: 5_000 })
    .toBeNull();
}

async function waitForDrawn(testID: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const matches = await driver.query("testID", testID, { exact: true });
        return matches.some((match) => match.frame.width > 0 && match.frame.height > 0);
      },
      { timeout: 5_000 },
    )
    .toBe(true);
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
    await expectFocusedOneOf(["bg-btn-1", "plain-input", "bg-btn-2"]);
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

    // Synchronously close CommandCenter and mount Rename modal inside one React batch
    // with manageFocus: true (matching production saveFocus({ takeModalRestore: true })).
    await driver.pressKey("enter");
    await expect.poll(() => readText("active-overlay")).toBe("rename");
    const renameTag = await expectFocusedTestID("rename-input");

    await driver.replaceText(renameTag, "Updated Title");
    await driver.pressKey("enter");

    await expect.poll(() => readText("active-overlay")).toBe("none");
    await expect.poll(() => readText("renamed-title")).toBe("Updated Title");
    // Confirm the chained close actually left no RN node focused before re-sending Cmd/Ctrl+K.
    await expectUnfocused();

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
  "Rename modal unchanged Enter keeps Escape reaching the overlay key handler",
  async () => {
    const beforeOverlayEscape = Number(await readText("overlay-escape-count"));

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
    // Assert specifically against the app's overlay onKeyDown handler (not Modal.onRequestClose).
    await expect
      .poll(async () => Number(await readText("overlay-escape-count")))
      .toBe(beforeOverlayEscape + 1);
  },
  30_000,
);

test.skipIf(!enabled)(
  "View role=dialog aria-modal isolates Tab traversal from background controls",
  async () => {
    const openBtn = await driver.nodeWithId("bg-btn-2", true);
    await driver.click(openBtn.tag);
    await expect.poll(() => readText("active-overlay")).toBe("aria-modal");
    await waitForDrawn("aria-modal-input");
    await waitForDrawn("aria-modal-close-btn");
    const modalInputTag = await expectFocusedTestID("aria-modal-input");

    let current = "aria-modal-input";
    const seen = new Set<string>([current]);
    for (let step = 0; step < 5; step += 1) {
      const expectedNext =
        current === "aria-modal-input" ? "aria-modal-close-btn" : "aria-modal-input";
      await driver.pressKey("tab");
      await expectFocusedTestID(expectedNext);
      current = expectedNext;
      seen.add(current);
    }
    expect(seen.has("aria-modal-input")).toBe(true);
    expect(seen.has("aria-modal-close-btn")).toBe(true);

    // Also verify Tab stays trapped inside the aria-modal dialog after Enter blurs to null.
    await driver.click(modalInputTag);
    await expectFocusedTestID("aria-modal-input");
    await driver.pressKey("enter");
    await expectUnfocused();

    await driver.pressKey("tab");
    await expectFocusedOneOf(["aria-modal-input", "aria-modal-close-btn"]);

    await driver.pressKey("escape");
    await expect.poll(() => readText("active-overlay")).toBe("none");
  },
  30_000,
);
