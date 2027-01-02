import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { ToolCallDetail, ToolCallImage } from "@getpaseo/protocol/agent-types";
import { defaultWorkspaceImageReadCoordinator } from "@/assistant-image/file-acquisition";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { OverlayDismissalScope, useDismissOverlays } from "@/components/ui/overlay-dismissal";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { PortalProbe, sheetRecorder } from "@/test/recording-bottom-sheet";
import { createToolCallExpansion } from "@/tool-calls/expansion";
import { ToolCallExpansionContext } from "@/tool-calls/expansion-context";
import { WindowLayoutProvider } from "@/window-layout";

vi.mock("@gorhom/portal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gorhom/portal")>();
  const { portalModule } = await import("@/test/recording-bottom-sheet");
  return { ...actual, ...portalModule };
});
vi.mock("@gorhom/bottom-sheet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@gorhom/bottom-sheet")>();
  const { bottomSheetModule } = await import("@/test/recording-bottom-sheet");
  return { ...actual, ...bottomSheetModule };
});
vi.mock("@/constants/layout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/constants/layout")>();
  return {
    ...actual,
    useIsCompactFormFactor: () => true,
  };
});

import { ToolCall } from "./message";
import { ToolCallSheetProvider } from "./tool-call-sheet";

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

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  sheetRecorder.reset();
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  container.style.width = "390px";
  document.body.appendChild(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  act(() => root.unmount());
  sheetRecorder.reset();
  queryClient.clear();
  defaultWorkspaceImageReadCoordinator.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("ToolCallSheet portal wiring, live updates, and overlay coordination", () => {
  it("updates an open mobile sheet live when a running tool call completes, coordinates Escape vs scope-wide dismissal, and closes on panel deactivation", async () => {
    const pngBytes = await createPngBytes(400, 300, "#2b6cb0");
    const reads: Array<{ cwd: string; path: string }> = [];
    const client = {
      async readFileConditional(cwd: string, path: string) {
        reads.push({ cwd, path });
        return {
          status: "modified" as const,
          kind: "image" as const,
          path,
          mime: "image/png",
          size: pngBytes.byteLength,
          modifiedAt: "2026-12-20T00:00:00.000Z",
          revision: `rev:${path}`,
          bytes: pngBytes,
        };
      },
    };
    const runtime = fakeHostRuntime({ srv_portal: { client } });
    const expansion = createToolCallExpansion();

    let triggerDismissAll: (() => Promise<void>) | null = null;
    let setPanelActive!: (active: boolean) => void;
    let setToolState!: (next: {
      status: "running" | "completed";
      detail: ToolCallDetail;
      images?: ToolCallImage[];
    }) => void;

    function DismissalProbe() {
      triggerDismissAll = useDismissOverlays();
      return null;
    }

    function SheetScope({
      active,
      toolState,
    }: {
      active: boolean;
      toolState: {
        status: "running" | "completed";
        detail: ToolCallDetail;
        images?: ToolCallImage[];
      };
    }) {
      return (
        <OverlayDismissalScope>
          <RetainedPanelActivity active={active}>
            <ToolCallSheetProvider>
              <ToolCallExpansionContext.Provider value={expansion}>
                <DismissalProbe />
                <ToolCall
                  itemId="call-live-sheet"
                  serverId="srv_portal"
                  cwd="/repo"
                  toolName="read_file"
                  status={toolState.status}
                  detail={toolState.detail}
                  images={toolState.images}
                  occurrenceKey="agent-1:call-live-sheet"
                  itemTimestampMs={5000}
                />
              </ToolCallExpansionContext.Provider>
            </ToolCallSheetProvider>
          </RetainedPanelActivity>
        </OverlayDismissalScope>
      );
    }

    function Harness() {
      const [active, updateActive] = useState(true);
      const [toolState, updateToolState] = useState<{
        status: "running" | "completed";
        detail: ToolCallDetail;
        images?: ToolCallImage[];
      }>({
        status: "running",
        detail: { type: "read", filePath: "shots/portal.png" },
      });
      setPanelActive = updateActive;
      setToolState = updateToolState;

      return (
        <QueryClientProvider client={queryClient}>
          <HostRuntimeStoreProvider store={runtime}>
            <CoreRegistriesProvider>
              <SafeAreaProvider>
                <WindowLayoutProvider>
                  <SheetScope active={active} toolState={toolState} />
                  <PortalProbe />
                </WindowLayoutProvider>
              </SafeAreaProvider>
            </CoreRegistriesProvider>
          </HostRuntimeStoreProvider>
        </QueryClientProvider>
      );
    }

    act(() => {
      root.render(<Harness />);
    });

    // Open the sheet on compact form factor while the tool call is still running.
    const rowButton = container.querySelector('[role="button"]') as HTMLElement;
    expect(rowButton).not.toBeNull();
    await userEvent.click(rowButton);

    await expect
      .poll(() => document.querySelector('[data-testid="tool-call-sheet-close"]') !== null)
      .toBe(true);
    // Path-only fallback must NOT fetch while running.
    expect(reads).toEqual([]);
    expect(document.querySelector('[data-testid="tool-call-image-previews"]')).toBeNull();

    // Tool call finishes streaming -> already-open sheet receives live status/images and fetches.
    act(() => {
      setToolState({
        status: "completed",
        detail: {
          type: "read",
          filePath: "shots/portal.png",
          content: "Read image file: shots/portal.png",
        },
      });
    });

    await expect
      .poll(() => document.querySelector('[data-testid="tool-call-image-trigger-0"]') !== null)
      .toBe(true);
    expect(reads).toEqual([{ cwd: "/repo", path: "shots/portal.png" }]);

    // Click preview -> AttachmentLightbox opens inside the portal.
    const trigger = document.querySelector(
      '[data-testid="tool-call-image-trigger-0"]',
    ) as HTMLElement;
    await userEvent.click(trigger);
    await expect
      .poll(() => document.querySelector('[data-testid="attachment-lightbox-image"]') !== null)
      .toBe(true);

    // Pressing Escape once closes ONLY AttachmentLightbox and returns to ToolCallSheet.
    await userEvent.keyboard("{Escape}");
    await expect
      .poll(() => document.querySelector('[data-testid="attachment-lightbox-image"]') === null)
      .toBe(true);
    expect(document.querySelector('[data-testid="tool-call-sheet-close"]')).not.toBeNull();
    expect(sheetRecorder.stats.events).toEqual(["present"]);

    // Re-open lightbox and invoke scope-wide dismissOverlays() (e.g., composer focus) ->
    // BOTH lightbox AND ToolCallSheet dismiss so the composer is never covered.
    const reopenForScopeDismiss = document.querySelector(
      '[data-testid="tool-call-image-trigger-0"]',
    ) as HTMLElement;
    await userEvent.click(reopenForScopeDismiss);
    await expect
      .poll(() => document.querySelector('[data-testid="attachment-lightbox-image"]') !== null)
      .toBe(true);

    let dismissPromise: Promise<void> | undefined;
    act(() => {
      dismissPromise = triggerDismissAll?.();
    });
    await dismissPromise;
    act(() => {
      sheetRecorder.emitDismiss();
    });

    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="attachment-lightbox-image"]') === null &&
          document.querySelector('[data-testid="tool-call-sheet-close"]') === null,
      )
      .toBe(true);
    expect(sheetRecorder.stats.events).toEqual(["present", "dismiss"]);

    // Re-open sheet, open lightbox, and deactivate RetainedPanelActivity -> closes both.
    await userEvent.click(rowButton);
    await expect
      .poll(() => document.querySelector('[data-testid="tool-call-image-trigger-0"]') !== null)
      .toBe(true);
    await userEvent.click(
      document.querySelector('[data-testid="tool-call-image-trigger-0"]') as HTMLElement,
    );
    await expect
      .poll(() => document.querySelector('[data-testid="attachment-lightbox-image"]') !== null)
      .toBe(true);

    act(() => {
      setPanelActive(false);
    });
    act(() => {
      sheetRecorder.emitDismiss();
    });
    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="attachment-lightbox-image"]') === null &&
          document.querySelector('[data-testid="tool-call-sheet-close"]') === null,
      )
      .toBe(true);
    expect(sheetRecorder.stats.events).toEqual(["present", "dismiss", "present", "dismiss"]);
  });
});
