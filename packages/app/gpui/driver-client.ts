import type { QueryMatch, TreeNode } from "@react-native-gpui/driver";
import sharp from "sharp";
import { expect } from "vitest";

export type DriverNode = TreeNode;

export interface ElementCapture {
  /** The PNG as the renderer returned it. */
  bytes: Buffer;
  /** Raw RGB pixels, `channels` bytes each, row by row. */
  data: Buffer;
  width: number;
  height: number;
  channels: number;
}

export interface GpuiDriver {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  nodes(): Promise<DriverNode[]>;
  query(by: "testID" | "text", value: string): Promise<QueryMatch[]>;
  nodeWithId(testID: string, requireLayout?: boolean): Promise<DriverNode>;
  /**
   * Screenshots one element and decodes it. A node can have layout before the renderer has a frame
   * it can capture, so the request is retried (10 s) until it succeeds.
   */
  captureElement(tag: number): Promise<ElementCapture>;
  click(tag: number): Promise<void>;
  hover(tag: number): Promise<void>;
  pressKey(key: string): Promise<void>;
  typeText(tag: number, text: string): Promise<void>;
  getText(tag: number): Promise<string>;
  replaceText(tag: number, text: string): Promise<void>;
  openWorkspaceAndWaitForComposer(workspaceRow: DriverNode): Promise<DriverNode>;
  openCommandCenter(): Promise<void>;
  closeCommandCenter(): Promise<void>;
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

  async function query(by: "testID" | "text", value: string): Promise<QueryMatch[]> {
    const matches = await client.query(by, value);
    return matches.filter((node) => node.visible !== false);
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

  async function hover(tag: number): Promise<void> {
    await client.hover(tag);
  }

  async function pressKey(key: string): Promise<void> {
    await client.press(key);
  }

  async function typeText(tag: number, text: string): Promise<void> {
    await client.typeText(tag, text);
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

  async function openWorkspaceAndWaitForComposer(workspaceRow: DriverNode): Promise<DriverNode> {
    await click(workspaceRow.tag);
    await expect
      .poll(async () => (await nodes()).some((node) => node.testID === "workspace-header-title"), {
        timeout: 15_000,
      })
      .toBe(true);
    await expect
      .poll(async () => (await nodes()).some((node) => node.component === "TextInput"), {
        timeout: 15_000,
      })
      .toBe(true);
    // Wait for async draft hydration (which resets an empty native TextInput once after mount).
    let settledTag: number | undefined;
    await expect
      .poll(
        async () => {
          const current = (await nodes()).find((node) => node.component === "TextInput")?.tag;
          const stable = current !== undefined && current === settledTag;
          settledTag = current;
          return stable;
        },
        { timeout: 15_000, interval: 500 },
      )
      .toBe(true);
    return (await nodes()).find((node) => node.component === "TextInput")!;
  }

  async function captureElement(tag: number): Promise<ElementCapture> {
    // The renderer rejects a capture until it has drawn a frame, so the request is retried. The poll
    // value is the rejection, so a timeout reports the driver's last reason.
    let png: string | undefined;
    await expect
      .poll(
        async () => {
          try {
            png = (await request<{ png: string }>("screenshot", { tag })).png;
            return undefined;
          } catch (error) {
            return String(error);
          }
        },
        { timeout: 10_000, interval: 100, message: `screenshot of tag ${tag} failed` },
      )
      .toBeUndefined();
    const bytes = Buffer.from(png as string, "base64");
    const { data, info } = await sharp(bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return { bytes, data, width: info.width, height: info.height, channels: info.channels };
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

  return {
    request,
    nodes,
    query,
    nodeWithId,
    captureElement,
    click,
    hover,
    pressKey,
    typeText,
    getText,
    replaceText,
    openWorkspaceAndWaitForComposer,
    openCommandCenter,
    closeCommandCenter,
    close: () => client.disconnect(),
  };
}
