import { expect } from "vitest";

export interface DriverNode {
  tag: number;
  component: string;
  testID: string;
  text: string;
  frame?: [number, number, number, number];
  children?: DriverNode[];
}

export interface GpuiDriver {
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  nodes(): Promise<DriverNode[]>;
  query(by: "testID" | "text", value: string): Promise<Array<DriverNode & { visible?: boolean }>>;
  nodeWithId(testID: string, requireLayout?: boolean): Promise<DriverNode>;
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
  const socket = new WebSocket(endpoint);
  let nextId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  await new Promise<void>((resolve, reject) => {
    socket.addEventListener("open", () => resolve(), { once: true });
    socket.addEventListener("error", () => reject(new Error("GPUI driver connection failed")), {
      once: true,
    });
  });

  socket.addEventListener("message", (event) => {
    const response = JSON.parse(String(event.data));
    const waiter = pending.get(response.id);
    if (!waiter) return;
    pending.delete(response.id);
    const error = response.error ?? response.result?.error;
    if (error) waiter.reject(new Error(JSON.stringify(error)));
    else waiter.resolve(response.result);
  });

  if (settleMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }

  function request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`GPUI ${method} timed out`));
      }, 15_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, token } }));
    });
  }

  async function nodes(): Promise<DriverNode[]> {
    return (await request<{ children: DriverNode[] }>("tree")).children.flatMap(flatten);
  }

  async function query(by: "testID" | "text", value: string) {
    const matches = await request<Array<DriverNode & { visible?: boolean }>>("query", {
      by,
      value,
    });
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
    expect(await request("click", { tag })).toEqual({ clicked: true });
  }

  async function hover(tag: number): Promise<void> {
    await request("hover", { tag });
  }

  async function pressKey(key: string): Promise<void> {
    await request("press", { key });
  }

  async function typeText(tag: number, text: string): Promise<void> {
    expect(await request("type", { tag, text })).toEqual({ typed: true });
  }

  async function getText(tag: number): Promise<string> {
    return (await request<{ text: string }>("getProps", { tag })).text;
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

  async function commandCenterOpen(): Promise<boolean> {
    return (await query("testID", "command-center-input")).length > 0;
  }

  async function openCommandCenter(): Promise<void> {
    await pressKey("secondary-k");
    await expect.poll(commandCenterOpen, { timeout: 5_000 }).toBe(true);
  }

  async function closeCommandCenter(): Promise<void> {
    await pressKey("escape");
    await expect.poll(commandCenterOpen).toBe(false);
  }

  return {
    request,
    nodes,
    query,
    nodeWithId,
    click,
    hover,
    pressKey,
    typeText,
    getText,
    replaceText,
    openWorkspaceAndWaitForComposer,
    openCommandCenter,
    closeCommandCenter,
    close: () => socket.close(),
  };
}
