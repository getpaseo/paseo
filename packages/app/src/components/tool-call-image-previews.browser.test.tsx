import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { defaultWorkspaceImageReadCoordinator } from "@/assistant-image/file-acquisition";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { PermissionRequestCard } from "@/agent-stream/view";
import { ToolCall } from "@/components/message";
import { ToolCallDetailsContent } from "@/components/tool-call-details";
import { ToolCallSheetProvider } from "@/components/tool-call-sheet";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { createToolCallExpansion } from "@/tool-calls/expansion";
import { ToolCallExpansionContext } from "@/tool-calls/expansion-context";
import { WindowLayoutProvider } from "@/window-layout";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

async function createPngBytes(width: number, height: number, fill: string): Promise<Uint8Array> {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, width, height);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return new Uint8Array(await blob.arrayBuffer());
}

interface FakeFileEntry {
  bytes?: Uint8Array;
  mime?: string;
  error?: string;
  delay?: Promise<void>;
}

function createFakeClient(files: Readonly<Record<string, FakeFileEntry>>) {
  const reads: Array<{ cwd: string; path: string }> = [];
  return {
    reads,
    async readFileConditional(cwd: string, path: string) {
      reads.push({ cwd, path });
      const entry = files[path];
      if (entry?.delay) {
        await entry.delay;
      }
      if (!entry || entry.error || !entry.bytes) {
        throw new Error(entry?.error ?? `Missing file: ${path}`);
      }
      return {
        status: "modified" as const,
        kind: "image" as const,
        path,
        mime: entry.mime ?? "image/png",
        size: entry.bytes.byteLength,
        modifiedAt: "2026-12-20T00:00:00.000Z",
        revision: `rev:${path}`,
        bytes: entry.bytes,
      };
    },
  };
}

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  container.style.width = "720px";
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  queryClient.clear();
  defaultWorkspaceImageReadCoordinator.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderWithHost(
  client: ReturnType<typeof createFakeClient>,
  node: ReactNode,
  serverId = "srv_test",
) {
  const expansion = createToolCallExpansion();
  const runtime = fakeHostRuntime({ [serverId]: { client } });
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <HostRuntimeStoreProvider store={runtime}>
          <CoreRegistriesProvider>
            <SafeAreaProvider>
              <WindowLayoutProvider>
                <ToolCallSheetProvider>
                  <ToolCallExpansionContext.Provider value={expansion}>
                    {node}
                  </ToolCallExpansionContext.Provider>
                </ToolCallSheetProvider>
              </WindowLayoutProvider>
            </SafeAreaProvider>
          </CoreRegistriesProvider>
        </HostRuntimeStoreProvider>
      </QueryClientProvider>,
    );
  });
}

const GEMINI_READ_DETAIL = {
  type: "read" as const,
  filePath: "assets/chart.png",
  content: "Read image file: assets/chart.png",
};

const MULTI_IMAGES = [
  { source: "shots/ok-a.png", mimeType: "image/png", alt: "Shot A" },
  { source: "shots/missing.png", mimeType: "image/png", alt: "Missing" },
  { source: "shots/ok-b.png", mimeType: "image/png", alt: "Shot B" },
];

const MULTI_DETAIL = {
  type: "unknown" as const,
  input: { target: "checkout" },
  output: "[image]\n[image]",
};

const SVG_READ_DETAIL = {
  type: "read" as const,
  filePath: "assets/logo.svg",
  content: '<svg viewBox="0 0 10 10"><circle r="4"/></svg>',
};

const PERMISSION_DETAIL = {
  type: "read" as const,
  filePath: "assets/secret.png",
  content: "Permission preview text",
};

const REAL_PERMISSION_REQUEST = {
  key: "perm-read-image",
  agentId: "agent-1",
  request: {
    id: "req-1",
    provider: "claude" as const,
    name: "read_file",
    kind: "tool" as const,
    title: "Read assets/secret.png",
    description: "Allow reading image file",
    detail: PERMISSION_DETAIL,
  },
};

const REMOTE_EXTENSIONLESS_IMAGES = [
  { source: "https://cdn.example.test/extensionless-svg" },
  { source: "https://cdn.example.test/signed-get-png?sig=1" },
];

const EMPTY_UNKNOWN_DETAIL = {
  type: "unknown" as const,
  input: null,
  output: null,
};

describe("Tool call image previews in the browser", () => {
  it("fetches zero images while collapsed, loads lazily on expand, suppresses Gemini status text, and opens AttachmentLightbox", async () => {
    const pngBytes = await createPngBytes(640, 400, "#2b6cb0");
    let releaseRead: (() => void) | null = null;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const client = createFakeClient({
      "assets/chart.png": { bytes: pngBytes, delay: readGate },
    });

    renderWithHost(
      client,
      <ToolCall
        itemId="call-gemini-read"
        serverId="srv_test"
        cwd="/repo"
        toolName="read_file"
        status="completed"
        detail={GEMINI_READ_DETAIL}
        occurrenceKey="agent-1:call-gemini-read"
        itemTimestampMs={1000}
      />,
    );

    // Option A (locked): zero image fetching while the tool call row is collapsed.
    expect(client.reads).toEqual([]);
    expect(document.querySelector('[data-testid="tool-call-image-previews"]')).toBeNull();

    // Expand the tool call row -> loading skeleton renders while fetch is in flight.
    const toggleButton = container.querySelector('[role="button"]') as HTMLElement;
    expect(toggleButton).not.toBeNull();
    await userEvent.click(toggleButton);

    await expect
      .poll(() => document.querySelector('[data-testid="tool-call-image-loading-0"]') !== null)
      .toBe(true);
    expect(client.reads).toEqual([{ cwd: "/repo", path: "assets/chart.png" }]);

    // Synthetic Gemini status line is suppressed.
    expect(container.textContent).not.toContain("Read image file:");

    // Complete the read -> image preview becomes ready and opens AttachmentLightbox on click.
    releaseRead!();
    await expect
      .poll(() => document.querySelector('[data-testid="tool-call-image-trigger-0"]') !== null)
      .toBe(true);

    const trigger = document.querySelector(
      '[data-testid="tool-call-image-trigger-0"]',
    ) as HTMLElement;
    await userEvent.click(trigger);

    await expect
      .poll(() => document.querySelector('[data-testid="attachment-lightbox-image"]') !== null)
      .toBe(true);

    // Close lightbox -> expanded tool call preview remains visible.
    const closeBtn = document.querySelector(
      '[data-testid="attachment-lightbox-close"]',
    ) as HTMLElement;
    await userEvent.click(closeBtn);

    await expect
      .poll(() => document.querySelector('[data-testid="attachment-lightbox-image"]') === null)
      .toBe(true);
    expect(document.querySelector('[data-testid="tool-call-image-trigger-0"]')).not.toBeNull();
  });

  it("renders multi-image previews alongside an unavailable sibling without hiding sibling images, real text, or errors", async () => {
    const pngA = await createPngBytes(480, 320, "#2f855a");
    const pngB = await createPngBytes(320, 480, "#805ad5");
    const client = createFakeClient({
      "shots/ok-a.png": { bytes: pngA },
      "shots/missing.png": { error: "ENOENT" },
      "shots/ok-b.png": { bytes: pngB },
    });

    renderWithHost(
      client,
      <ToolCallDetailsContent
        serverId="srv_test"
        cwd="/repo"
        status="completed"
        images={MULTI_IMAGES}
        detail={MULTI_DETAIL}
        errorText="Partial capture warning"
        occurrenceKey="agent-1:multi-call"
        fillAvailableHeight
      />,
    );

    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="tool-call-image-trigger-0"]') !== null &&
          document.querySelector('[data-testid="tool-call-image-unavailable-1"]') !== null &&
          document.querySelector('[data-testid="tool-call-image-trigger-2"]') !== null,
      )
      .toBe(true);

    const unavailable = document.querySelector('[data-testid="tool-call-image-unavailable-1"]');
    expect(unavailable?.textContent).toContain("Image unavailable");
    expect(unavailable?.textContent).toContain("missing.png");

    // Legacy [image] output is suppressed while structured input and error remain visible.
    expect(container.textContent).not.toContain("[image]");
    expect(container.textContent).toContain("checkout");
    expect(container.textContent).toContain("Partial capture warning");
  });

  it("keeps .svg reads as XML text with zero image fetches and disables previews on real PermissionRequestCard", async () => {
    const pngBytes = await createPngBytes(200, 200, "#d69e2e");
    const client = createFakeClient({
      "assets/logo.svg": { bytes: pngBytes, mime: "image/svg+xml" },
      "assets/secret.png": { bytes: pngBytes },
    });

    renderWithHost(
      client,
      <>
        <ToolCallDetailsContent
          serverId="srv_test"
          cwd="/repo"
          status="completed"
          detail={SVG_READ_DETAIL}
        />
        <PermissionRequestCard permission={REAL_PERMISSION_REQUEST} client={null} />
      </>,
    );

    expect(document.querySelector('[data-testid="tool-call-image-previews"]')).toBeNull();
    expect(container.textContent).toContain("<svg");
    expect(container.textContent).toContain("Permission preview text");
    expect(client.reads).toEqual([]);
  });

  it("rejects extensionless remote HTTPS SVG responses and renders signed GET-only remote PNGs through verified local attachments", async () => {
    const pngBytes = await createPngBytes(240, 160, "#3182ce");
    const client = createFakeClient({});
    const fetchCalls: Array<{ url: string; method: string }> = [];
    const originalFetch = globalThis.fetch.bind(globalThis);

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      let url: string;
      if (typeof input === "string") {
        url = input;
      } else if (input instanceof URL) {
        url = input.href;
      } else {
        url = input.url;
      }
      if (!url.startsWith("https://cdn.example.test/")) {
        return originalFetch(input, init);
      }
      const method = init?.method ?? "GET";
      fetchCalls.push({ url, method });
      if (url.endsWith("/extensionless-svg")) {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        });
      }
      return new Response(new Uint8Array(pngBytes).buffer, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    });

    renderWithHost(
      client,
      <ToolCallDetailsContent
        serverId="srv_test"
        cwd="/repo"
        status="completed"
        images={REMOTE_EXTENSIONLESS_IMAGES}
        detail={EMPTY_UNKNOWN_DETAIL}
      />,
    );

    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="tool-call-image-unavailable-0"]') !== null &&
          document.querySelector('[data-testid="tool-call-image-trigger-1"]') !== null,
      )
      .toBe(true);
    expect(document.querySelector('[data-testid="tool-call-image-trigger-0"]')).toBeNull();
    expect(fetchCalls).toEqual([
      { url: "https://cdn.example.test/extensionless-svg", method: "GET" },
      { url: "https://cdn.example.test/signed-get-png?sig=1", method: "GET" },
    ]);
  });
});
