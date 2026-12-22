import { afterAll, beforeAll, expect, test } from "vitest";
import sharp from "sharp";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connectGpuiDriver, type DriverNode, type GpuiDriver } from "./driver-client";

// Runs against the actual Paseo bundle in the compiled GPUI app. Start with
// RN_GPUI_TEST_DRIVER=1 and pass its loopback URL and token to this test.
const endpoint = process.env.PASEO_GPUI_TEST_URL;
const token = process.env.PASEO_GPUI_TEST_TOKEN;
const appearanceFixture = process.env.PASEO_GPUI_TEST_SCENE === "appearance";
const allowSend = process.env.PASEO_GPUI_TEST_ALLOW_SEND === "1";

let driver: GpuiDriver;

beforeAll(async () => {
  if (!endpoint) return;
  if (!token) throw new Error("PASEO_GPUI_TEST_TOKEN is required");
  driver = await connectGpuiDriver({ endpoint, token });
});

afterAll(() => driver?.close());

async function sidebarWorkspaceRows(minCount = 1): Promise<DriverNode[]> {
  await expect
    .poll(
      async () =>
        (await driver.nodes()).filter((n) => n.testID.startsWith("sidebar-workspace-row-"))
          .length >= minCount,
      { timeout: 15_000 },
    )
    .toBe(true);
  return (await driver.nodes()).filter((n) => n.testID.startsWith("sidebar-workspace-row-"));
}

async function expectBackground(node: DriverNode, color: number): Promise<void> {
  await expect
    .poll(
      async () =>
        (await driver.request<{ backgroundColor: number }>("getProps", { tag: node.tag }))
          .backgroundColor,
    )
    .toBe(color);
}

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo portal passes workspace clicks and the native composer edits text",
  async () => {
    const [workspace] = await sidebarWorkspaceRows(1);
    const input = await driver.openWorkspaceAndWaitForComposer(workspace!);
    const original = await driver.getText(input.tag);

    try {
      await driver.replaceText(input.tag, "GPUI native input regression");
    } finally {
      await driver.replaceText(input.tag, original);
    }
  },
  45_000,
);

function flattenNode(node: DriverNode): DriverNode[] {
  return [node, ...(node.children ?? []).flatMap(flattenNode)];
}

async function workspaceTabIds(): Promise<string[]> {
  return (await driver.nodes())
    .map((node) => node.testID)
    .filter((id) => /^workspace-tab-(?!tooltip-|modified-|menu-)/.test(id))
    .sort();
}

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo closes the active tab, not the window, on the close-tab shortcut",
  async () => {
    const [workspace] = await sidebarWorkspaceRows(1);
    await driver.click(workspace!.tag);
    await driver.nodeWithId("workspace-header-title");
    await expect.poll(workspaceTabIds).not.toEqual([]);
    const tabsBefore = await workspaceTabIds();

    await driver.pressKey("secondary-t");
    await expect.poll(workspaceTabIds).toHaveLength(tabsBefore.length + 1);
    await driver.pressKey("secondary-shift-a");
    // Press it from inside the draft's composer, where a text input owns the keyboard.
    const composer = await driver.nodeWithId("message-input-root", true);
    const input = flattenNode(composer).find((node) => node.component === "TextInput")!;
    await driver.click(input.tag);
    await driver.typeText(input.tag, "x");
    await expect.poll(() => driver.getText(input.tag)).toBe("x");
    await driver.pressKey("secondary-w");

    // The typed draft is unsaved, so closing it asks first.
    await expect
      .poll(() => driver.request("alertState"))
      .toMatchObject({ title: "Unsaved changes" });
    await driver.request("alertRespond", { button: 1 });
    await expect.poll(workspaceTabIds).toEqual(tabsBefore);
  },
  45_000,
);

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo sizes controls for a pointer, not for touch",
  async () => {
    const settings = await driver.nodeWithId("sidebar-settings");
    const displays =
      await driver.request<Array<{ primary: boolean; scaleFactor: number }>>("displays");
    const scale =
      displays.find((display) => display.primary)?.scaleFactor ?? displays[0]?.scaleFactor ?? 1;
    expect(settings.frame?.[3]).toBeDefined();
    expect(Math.abs(settings.frame![3] - 28)).toBeLessThanOrEqual(1 / scale);
  },
  20_000,
);

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo opens Schedules",
  async () => {
    const schedules = await driver.nodeWithId("sidebar-schedules");
    await driver.click(schedules.tag);
    await expect
      .poll(
        async () => {
          const current = await driver.nodes();
          if (current.some((node) => node.testID === "root-error-boundary")) return "error screen";
          return current.some(
            (node) => node.testID === "schedules-list" || node.testID === "schedules-empty",
          )
            ? "list"
            : "loading";
        },
        { timeout: 15_000 },
      )
      .toBe("list");
  },
  30_000,
);

test.skipIf(!endpoint || appearanceFixture || !allowSend)(
  "real Paseo submits the composer on Enter and inserts a newline on Shift+Enter",
  async () => {
    const [workspace] = await sidebarWorkspaceRows(1);
    const input = await driver.openWorkspaceAndWaitForComposer(workspace!);
    await driver.replaceText(input.tag, "");

    const marker = `GPUI Enter ${Date.now()}`;
    await driver.typeText(input.tag, marker);
    await driver.pressKey("shift-enter");
    await driver.typeText(input.tag, "line2");
    await expect.poll(() => driver.getText(input.tag)).toBe(`${marker}\nline2`);

    await driver.pressKey("enter");
    await expect
      .poll(
        async () => {
          const current = (await driver.nodes()).find((node) => node.component === "TextInput");
          return current ? driver.getText(current.tag) : null;
        },
        { timeout: 15_000 },
      )
      .toBe("");
    await expect
      .poll(async () => (await driver.nodes()).some((node) => node.text.includes(marker)), {
        timeout: 15_000,
      })
      .toBe(true);
  },
  45_000,
);

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo keeps the first workspace mounted when switching between two workspaces",
  async () => {
    const [firstRow, secondRow] = await sidebarWorkspaceRows(2);
    const firstInput = await driver.openWorkspaceAndWaitForComposer(firstRow!);
    const firstTitle = (await driver.nodes()).find(
      (n) => n.testID === "workspace-header-title",
    )?.text;
    const original = await driver.getText(firstInput.tag);

    try {
      await driver.replaceText(firstInput.tag, "Kept across workspace switch");
      await driver.click(secondRow!.tag);
      await expect
        .poll(
          async () => {
            const title = (await driver.nodes()).find(
              (n) => n.testID === "workspace-header-title",
            )?.text;
            return title !== undefined && title !== firstTitle;
          },
          { timeout: 15_000 },
        )
        .toBe(true);

      await driver.click(firstRow!.tag);
      await expect
        .poll(
          async () =>
            (await driver.nodes()).find((n) => n.testID === "workspace-header-title")?.text,
          { timeout: 15_000 },
        )
        .toBe(firstTitle);

      // The exact Fabric node tag and draft text must survive across workspace switching.
      expect(await driver.getText(firstInput.tag)).toBe("Kept across workspace switch");
    } finally {
      const restoredInput = await driver.openWorkspaceAndWaitForComposer(firstRow!);
      await driver.replaceText(restoredInput.tag, original);
    }
  },
  45_000,
);

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo shows shortcut hints with the host's modifier names",
  async () => {
    const search = await driver.nodeWithId("sidebar-search");
    await driver.click(search.tag);
    try {
      const hint = process.platform === "darwin" ? "⌘N" : "Ctrl+N";
      await expect.poll(async () => (await driver.query("text", hint)).length).toBeGreaterThan(0);
    } finally {
      await driver.closeCommandCenter();
    }
  },
);

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo opens the command center with the primary modifier and K",
  async () => {
    expect((await driver.query("testID", "command-center-input")).length).toBe(0);
    await driver.openCommandCenter();
    await driver.closeCommandCenter();
  },
  15_000,
);

test.skipIf(!endpoint || appearanceFixture)(
  "real Paseo updates layout and header button sizing across the 600px breakpoint",
  async () => {
    const [workspace] = await sidebarWorkspaceRows(1);
    await driver.openWorkspaceAndWaitForComposer(workspace!);

    const initialSize = await driver.request<{ width: number; height: number }>("getWindowSize");
    const displays =
      await driver.request<Array<{ primary: boolean; scaleFactor: number }>>("displays");
    const scale =
      displays.find((display) => display.primary)?.scaleFactor ?? displays[0]?.scaleFactor ?? 1;

    try {
      await driver.request("setWindowSize", { width: 1200, height: 800 });
      await driver.nodeWithId("wide-shell", true);
      const wideMenuBtn = await driver.nodeWithId("menu-button", true);
      expect(Math.abs(wideMenuBtn.frame![2] - 26)).toBeLessThanOrEqual(1 / scale);
      expect(Math.abs(wideMenuBtn.frame![3] - 26)).toBeLessThanOrEqual(1 / scale);

      await driver.request("setWindowSize", { width: 500, height: 800 });
      await driver.nodeWithId("compact-shell", true);
      const compactMenuBtn = await driver.nodeWithId("menu-button", true);
      expect(Math.abs(compactMenuBtn.frame![2] - 44)).toBeLessThanOrEqual(1 / scale);
      expect(Math.abs(compactMenuBtn.frame![3] - 44)).toBeLessThanOrEqual(1 / scale);
    } finally {
      await driver.request("setWindowSize", {
        width: initialSize.width,
        height: initialSize.height,
      });
      await driver.nodeWithId("wide-shell", true);
      const restoredMenuBtn = await driver.nodeWithId("menu-button", true);
      expect(Math.abs(restoredMenuBtn.frame![2] - 26)).toBeLessThanOrEqual(1 / scale);
      expect(Math.abs(restoredMenuBtn.frame![3] - 26)).toBeLessThanOrEqual(1 / scale);
    }
  },
  30_000,
);

test.skipIf(!endpoint || !appearanceFixture)(
  "Pressable render props receive hover state",
  async () => {
    const button = await driver.nodeWithId("hover-render-prop");
    const outside = await driver.nodeWithId("outside-hover");
    await driver.hover(button.tag);
    await expectBackground(button, 0xff00ff00);
    await expect
      .poll(async () => (await driver.nodes()).some((node) => node.text === "render hovered"))
      .toBe(true);
    await driver.hover(outside.tag);
    await expectBackground(button, 0xff0000ff);
    await expect
      .poll(async () => (await driver.nodes()).some((node) => node.text === "render idle"))
      .toBe(true);
  },
);

test.skipIf(!endpoint || !appearanceFixture)(
  "rounded borders follow the background curve",
  async () => {
    const node = await driver.nodeWithId("rounded-border");
    const { png } = await driver.request<{ png: string }>("screenshot", { tag: node.tag });
    const bytes = Buffer.from(png, "base64");
    const directory = path.resolve(import.meta.dirname, "../../../.artifacts/gpui/appearance");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "rounded-border.png"), bytes);
    const { data, info } = await sharp(bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixel = (x: number, y: number) => {
      const offset =
        (Math.floor((y * info.height) / 100) * info.width + Math.floor((x * info.width) / 200)) *
        info.channels;
      return [...data.subarray(offset, offset + 3)];
    };
    expect(pixel(1, 1)).toEqual([255, 255, 255]);
    expect(pixel(8, 8)).toEqual([255, 0, 0]);
    expect(pixel(15, 15)).toEqual([0, 0, 255]);
    expect(pixel(100, 1)).toEqual([255, 0, 0]);
    expect(pixel(198, 98)).toEqual([255, 255, 255]);
  },
);

test.skipIf(!endpoint || !appearanceFixture)(
  "Pressable hover highlights enter and leave",
  async () => {
    const button = await driver.nodeWithId("hover-button");
    const outside = await driver.nodeWithId("outside-hover");
    await driver.hover(button.tag);
    await expectBackground(button, 0xff00ff00);
    await driver.hover(outside.tag);
    await expectBackground(button, 0xff0000ff);
  },
);

test.skipIf(!endpoint || !appearanceFixture)(
  "row hover survives entering a nested Pressable",
  async () => {
    const row = await driver.nodeWithId("hover-row");
    const child = await driver.nodeWithId("nested-button");
    const outside = await driver.nodeWithId("outside-hover");
    await driver.hover(row.tag);
    await driver.hover(child.tag);
    await expectBackground(row, 0xff00ff00);
    await driver.hover(outside.tag);
    await expectBackground(row, 0xff0000ff);
  },
);

test.skipIf(!endpoint || !appearanceFixture)(
  "onLayout fires with React Native layout shape for View, Text, TextInput, Image, and ScrollView",
  async () => {
    interface LayoutEntry {
      count: number;
      keys: string[];
      layout: { x: number; y: number; width: number; height: number };
    }
    const readLayouts = async () => {
      const node = await driver.nodeWithId("layout-results");
      return JSON.parse(node.text) as Record<string, LayoutEntry>;
    };
    const targets = [
      ["view", "layout-view"],
      ["text", "layout-text"],
      ["textInput", "layout-text-input"],
      ["image", "layout-image"],
      ["scrollView", "layout-scroll"],
    ] as const;

    await expect
      .poll(async () => Object.keys(await readLayouts()).sort())
      .toEqual(targets.map(([key]) => key).sort());

    const initial = await readLayouts();
    const treeNodes = await driver.nodes();
    for (const [key, testID] of targets) {
      const entry = initial[key];
      expect(entry.count, `${key} initial onLayout count`).toBe(1);
      expect(entry.keys, `${key} layout keys`).toEqual(["height", "width", "x", "y"]);
      expect(entry.layout.width, `${key} width`).toBeGreaterThan(0);
      expect(entry.layout.height, `${key} height`).toBeGreaterThan(0);
      const treeNode = treeNodes.find((n) => n.testID === testID);
      expect(treeNode?.frame, `${testID} frame`).toBeDefined();
      expect(entry.layout.x).toBeCloseTo(treeNode!.frame![0], 2);
      expect(entry.layout.y).toBeCloseTo(treeNode!.frame![1], 2);
      expect(entry.layout.width).toBeCloseTo(treeNode!.frame![2], 2);
      expect(entry.layout.height).toBeCloseTo(treeNode!.frame![3], 2);
    }

    const toggle = await driver.nodeWithId("layout-resize-toggle");
    await driver.click(toggle.tag);
    await expect
      .poll(async () => {
        const parsed = await readLayouts();
        return targets.every(([key]) => (parsed[key]?.count ?? 0) >= 2);
      })
      .toBe(true);

    const resized = await readLayouts();
    for (const [key] of targets) {
      expect(resized[key].count, `${key} resized onLayout count`).toBe(2);
      expect(resized[key].layout.width, `${key} resized width`).toBeGreaterThan(
        initial[key].layout.width,
      );
    }
  },
);
