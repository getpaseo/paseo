import type { QueryMatch, TreeNode } from "@react-native-gpui/driver";
import sharp from "sharp";
import { expect } from "vitest";

export type DriverNode = TreeNode;

export type ClipboardImageResult =
  | { hasImage: true; mimeType: string; width: number; height: number; data: string }
  | { hasImage: false; error?: string };

export type SetClipboardImageInput =
  | { base64: string; path?: never }
  | { path: string; base64?: never };

/** `text` is the companion filename a file manager such as Finder puts beside the paths. */
export interface SetClipboardFilesInput {
  paths: string[];
  text?: string;
}

export interface ElementCapture {
  /** The PNG as the renderer returned it. */
  bytes: Buffer;
  /** Raw RGB pixels, `channels` bytes each, row by row. */
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

export interface PixelBounds {
  width: number;
  height: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type PixelPredicate = (r: number, g: number, b: number, x: number, y: number) => boolean;

/** Reads the RGB triple at normalized `(x, y)` coordinates in `[0, 1]` of an element capture. */
export function pixelAtNormalized(
  img: ElementCapture,
  x: number,
  y: number,
): [number, number, number] {
  const column = Math.floor(x * (img.width - 1));
  const row = Math.floor(y * (img.height - 1));
  const offset = (row * img.width + column) * img.channels;
  return [img.data[offset]!, img.data[offset + 1]!, img.data[offset + 2]!];
}

/** Captures an element by `testID` (waiting for layout) and exposes normalized pixel sampling. */
export async function captureNode(driver: GpuiDriver, testID: string) {
  const node = await driver.nodeWithId(testID, true);
  const capture = await driver.captureElement(node.tag);
  return {
    node,
    ...capture,
    pixelAt: (x: number, y: number) => pixelAtNormalized(capture, x, y),
  };
}

/** Walks an RGB capture once and reports how many pixels match and their inclusive bounding box. */
export function scanPixels(
  img: ElementCapture,
  pred: PixelPredicate,
): { count: number; bounds: PixelBounds | null } {
  let count = 0;
  let minX = img.width;
  let minY = img.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * img.channels;
      if (!pred(img.data[i]!, img.data[i + 1]!, img.data[i + 2]!, x, y)) continue;
      count++;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
  }
  const bounds =
    count === 0
      ? null
      : { width: maxX - minX + 1, height: maxY - minY + 1, minX, minY, maxX, maxY };
  return { count, bounds };
}

/** An entry that can be chosen. */
export interface GpuiMenuItem {
  type: "item";
  id: string;
  label: string;
  enabled: boolean;
}

export type GpuiMenuEntry =
  | GpuiMenuItem
  | { type: "submenu"; id: string; label: string; enabled: boolean; items: GpuiMenuEntry[] }
  | { type: "separator" }
  | { type: "role"; role: string };

/** The context menu as displayed. */
export type GpuiMenu = { open: false } | { open: true; items: GpuiMenuEntry[] };

export type ImeStep = { mark: string } | { commit: string };

export interface GpuiDriver {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  nodes(): Promise<DriverNode[]>;
  /** Views whose `testID` or text contains `value`, or equals it with `exact`, in no fixed order. */
  query(
    by: "testID" | "text",
    value: string,
    options?: { exact?: boolean; includeHidden?: boolean },
  ): Promise<QueryMatch[]>;
  nodeWithId(testID: string, requireLayout?: boolean): Promise<DriverNode>;
  /**
   * Screenshots one element and decodes it. A node can have layout before the renderer has a frame
   * it can capture, so the request is retried (10 s) until it succeeds.
   */
  captureElement(tag: number): Promise<ElementCapture>;
  /** Screenshots the entire active window (including modal overlays) and decodes it. */
  captureWindow(): Promise<ElementCapture>;
  click(tag: number): Promise<void>;
  /** Presses and releases at a window point, where the renderer's own hit testing resolves it. */
  clickAt(point: { x: number; y: number }): Promise<void>;
  hover(tag: number): Promise<void>;
  pressKey(key: string): Promise<void>;
  typeText(tag: number, text: string): Promise<void>;
  /** What a platform input method does: show text being composed, or commit it. */
  ime(tag: number, steps: ImeStep[]): Promise<void>;
  getText(tag: number): Promise<string>;
  replaceText(tag: number, text: string): Promise<void>;
  /** The clipboard's text, or `null` when it holds none. */
  clipboardText(): Promise<string | null>;
  clipboardImage(): Promise<ClipboardImageResult>;
  setClipboardImage(input: SetClipboardImageInput): Promise<void>;
  setClipboardFiles(input: SetClipboardFilesInput): Promise<void>;
  openWorkspace(workspaceRow: DriverNode): Promise<void>;
  openWorkspaceAndWaitForComposer(workspaceRow: DriverNode): Promise<DriverNode>;
  /** The visible composer's input right now, if mounted. */
  visibleComposerInput(): Promise<DriverNode | undefined>;
  /** The visible composer's input, once draft hydration has stopped replacing it. */
  waitForComposer(): Promise<DriverNode>;
  openCommandCenter(): Promise<void>;
  closeCommandCenter(): Promise<void>;
  menu(): Promise<GpuiMenu>;
  /** Right-clicks `point` and returns what can be chosen from the menu that opens. */
  openContextMenu(
    point: { x: number; y: number },
    modifiers?: { shift?: boolean },
  ): Promise<GpuiMenuItem[]>;
  chooseMenuItem(id: string): Promise<void>;
  close(): void;
}

function flatten(node: DriverNode): DriverNode[] {
  return [node, ...(node.children ?? []).flatMap(flatten)];
}

export async function connectGpuiDriver(options: {
  endpoint: string;
  token: string;
  settleMs?: number;
}): Promise<GpuiDriver> {
  const { endpoint, token, settleMs = 0 } = options;
  const { connectGpuiDriver: connectDriverSdk } = await import("@react-native-gpui/driver");
  const client = await connectDriverSdk({ endpoint, token });

  if (settleMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }

  function request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return client.request<T>(method, params, 15_000);
  }

  async function nodes(): Promise<DriverNode[]> {
    return (await client.tree()).children.flatMap(flatten);
  }

  async function query(
    by: "testID" | "text",
    value: string,
    match?: { exact?: boolean; includeHidden?: boolean },
  ): Promise<QueryMatch[]> {
    const matches = await client.query(
      by,
      value,
      match?.exact !== undefined ? { exact: match.exact } : undefined,
    );
    return match?.includeHidden ? matches : matches.filter((node) => node.visible !== false);
  }

  async function nodeWithId(testID: string, requireLayout = false): Promise<DriverNode> {
    await expect
      .poll(async () => {
        const node = (await nodes()).find((item) => item.testID === testID);
        if (!node) return false;
        return !requireLayout || ((node.frame?.[2] ?? 0) > 0 && (node.frame?.[3] ?? 0) > 0);
      })
      .toBe(true);
    return (await nodes()).find((node) => node.testID === testID)!;
  }

  async function click(tag: number): Promise<void> {
    await client.click(tag);
  }

  async function clickAt({ x, y }: { x: number; y: number }): Promise<void> {
    await request("mouseMove", { x, y });
    await request("mouseDown", { x, y });
    await request("mouseUp", { x, y });
  }

  async function hover(tag: number): Promise<void> {
    await client.hover(tag);
  }

  async function pressKey(key: string): Promise<void> {
    await client.press(key);
  }

  async function typeText(tag: number, text: string): Promise<void> {
    await client.typeText(tag, text);
  }

  async function ime(tag: number, steps: ImeStep[]): Promise<void> {
    await client.ime(tag, steps);
  }

  async function getText(tag: number): Promise<string> {
    return (await client.getProps(tag)).text;
  }

  async function replaceText(tag: number, text: string): Promise<void> {
    await click(tag);
    await pressKey("secondary-a");
    await pressKey("backspace");
    if (text) await typeText(tag, text);
    await expect.poll(() => getText(tag)).toBe(text);
  }

  async function clipboardText(): Promise<string | null> {
    return (await request<{ text: string | null }>("clipboardText")).text;
  }

  function clipboardImage(): Promise<ClipboardImageResult> {
    return request<ClipboardImageResult>("clipboardImage");
  }

  async function writeClipboard(method: string, params: Record<string, unknown>): Promise<void> {
    const result = await request<{ set: boolean; error?: string }>(method, params);
    if (!result.set) {
      throw new Error(result.error ?? `${method} failed`);
    }
  }

  async function setClipboardImage(input: SetClipboardImageInput): Promise<void> {
    const params = input.base64 !== undefined ? { base64: input.base64 } : { path: input.path };
    await writeClipboard("setClipboardImage", params);
  }

  function setClipboardFiles({ paths, text }: SetClipboardFilesInput): Promise<void> {
    return writeClipboard("setClipboardFiles", { paths, text });
  }

  async function openWorkspace(workspaceRow: DriverNode): Promise<void> {
    await click(workspaceRow.tag);
    await expect
      .poll(async () => (await nodes()).some((node) => node.testID === "workspace-header-title"), {
        timeout: 15_000,
      })
      .toBe(true);
  }

  async function openWorkspaceAndWaitForComposer(workspaceRow: DriverNode): Promise<DriverNode> {
    await openWorkspace(workspaceRow);
    return waitForComposer();
  }

  async function visibleComposerInput(): Promise<DriverNode | undefined> {
    const [composer] = await query("testID", "message-input-root");
    const root = composer && (await nodes()).find((node) => node.tag === composer.tag);
    return (
      root &&
      flatten(root).find(
        (node) => node.component === "TextInput" || node.component === "PaseoPromptEditorView",
      )
    );
  }

  async function waitForComposer(): Promise<DriverNode> {
    // Wait for async draft hydration (which resets an empty native TextInput once after mount).
    let settled: DriverNode | undefined;
    await expect
      .poll(
        async () => {
          const current = await visibleComposerInput();
          const stable = current !== undefined && current.tag === settled?.tag;
          settled = current;
          return stable;
        },
        { timeout: 15_000, interval: 500 },
      )
      .toBe(true);
    return settled!;
  }

  async function capture(
    params: Record<string, unknown>,
    failureMessage: string,
  ): Promise<ElementCapture> {
    // The renderer rejects a capture until it has drawn a frame, so the request is retried. The poll
    // value is the rejection, so a timeout reports the driver's last reason.
    let png: string | undefined;
    await expect
      .poll(
        async () => {
          try {
            png = (await request<{ png: string }>("screenshot", params)).png;
            return undefined;
          } catch (error) {
            return String(error);
          }
        },
        { timeout: 10_000, interval: 100, message: failureMessage },
      )
      .toBeUndefined();
    const bytes = Buffer.from(png as string, "base64");
    const { data, info } = await sharp(bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { bytes, data, width: info.width, height: info.height, channels: info.channels };
  }

  function captureElement(tag: number): Promise<ElementCapture> {
    return capture({ tag }, `screenshot of tag ${tag} failed`);
  }

  function captureWindow(): Promise<ElementCapture> {
    return capture({}, "window screenshot failed");
  }

  async function commandCenterOpen(): Promise<boolean> {
    return (await query("testID", "command-center-input")).length > 0;
  }

  async function openCommandCenter(): Promise<void> {
    await client.waitForIdle({ timeout: 5_000 }).catch(() => undefined);
    await pressKey("secondary-k");
    await expect.poll(commandCenterOpen, { timeout: 5_000 }).toBe(true);
    await client.waitForIdle({ timeout: 5_000 }).catch(() => undefined);
  }

  async function closeCommandCenter(): Promise<void> {
    await client.waitForIdle({ timeout: 5_000 }).catch(() => undefined);
    await pressKey("escape");
    await expect.poll(commandCenterOpen).toBe(false);
    await client.waitForIdle({ timeout: 5_000 }).catch(() => undefined);
  }

  function menu(): Promise<GpuiMenu> {
    return request<GpuiMenu>("gpuiMenuState");
  }

  async function openContextMenu(
    point: { x: number; y: number },
    modifiers?: { shift?: boolean },
  ): Promise<GpuiMenuItem[]> {
    await request("mouseDown", { ...point, button: "right", modifiers });
    await request("mouseUp", { ...point, button: "right", modifiers });
    let entries: GpuiMenuEntry[] = [];
    await expect
      .poll(async () => {
        const state = await menu();
        if (state.open) entries = state.items;
        return state.open;
      })
      .toBe(true);
    return entries.filter((entry): entry is GpuiMenuItem => entry.type === "item");
  }

  async function chooseMenuItem(id: string): Promise<void> {
    await request("selectGpuiMenuItem", { id });
  }

  return {
    request,
    nodes,
    query,
    nodeWithId,
    captureElement,
    captureWindow,
    click,
    clickAt,
    hover,
    pressKey,
    typeText,
    ime,
    getText,
    replaceText,
    clipboardText,
    clipboardImage,
    setClipboardImage,
    setClipboardFiles,
    openWorkspace,
    openWorkspaceAndWaitForComposer,
    visibleComposerInput,
    waitForComposer,
    openCommandCenter,
    closeCommandCenter,
    menu,
    openContextMenu,
    chooseMenuItem,
    close: () => client.disconnect(),
  };
}
