import React, { act, useCallback, useMemo, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { createStreamPresentation } from "@/agent-stream/presentation";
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
import {
  resolveLiveToolCallFromPresentation,
  ToolCallRunRow,
} from "@/tool-calls/detail-level/overview/view";
import type { StreamItem, ToolCallItem } from "@/types/stream";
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

function makeReadToolCallItem(input: {
  id: string;
  filePath: string;
  status: "running" | "completed";
  content?: string;
}): ToolCallItem {
  return {
    kind: "tool_call",
    id: input.id,
    timestamp: new Date(5000),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: input.id,
        name: "read_file",
        status: input.status,
        error: null,
        detail: {
          type: "read",
          filePath: input.filePath,
          ...(input.content !== undefined ? { content: input.content } : {}),
        },
      },
    },
  };
}

const noopGroupExpandedChange = () => {};
const EMPTY_HOST_SET: ReadonlySet<string> = new Set();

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
  it("keeps an open mobile sheet live across lone-to-group projection, coordinates Escape vs composer dismissal, and closes on panel deactivation", async () => {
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
    const projectStream = createStreamPresentation();

    let triggerDismissAll: (() => Promise<void>) | null = null;
    let setPanelActive!: (active: boolean) => void;
    let setHeadItems!: (next: StreamItem[]) => void;

    function ComposerDismissButton() {
      triggerDismissAll = useDismissOverlays();
      return null;
    }

    function CompactOverviewScope({ active, head }: { active: boolean; head: StreamItem[] }) {
      const presentation = useMemo(
        () =>
          projectStream({
            tail: [],
            head,
            transform: undefined,
            display: "collapseToolCalls",
            autoExpandReasoning: false,
            expandedTurnHostIds: EMPTY_HOST_SET,
            isTurnActive: true,
          }),
        [head],
      );
      const resolveLiveToolCall = useCallback(
        (itemId: string) =>
          resolveLiveToolCallFromPresentation({
            presentation,
            itemId,
            agentId: "agent-1",
            cwd: "/repo",
            serverId: "srv_portal",
          }),
        [presentation],
      );

      const visibleHost = presentation.head[0] as ToolCallItem;
      const group = presentation.groupsByHostId.get(visibleHost.id);

      return (
        <OverlayDismissalScope>
          <RetainedPanelActivity active={active}>
            <ToolCallSheetProvider resolveLiveToolCall={resolveLiveToolCall}>
              <ToolCallExpansionContext.Provider value={expansion}>
                <ComposerDismissButton />
                <ToolCallRunRow
                  item={visibleHost}
                  group={group}
                  isGroupExpanded={false}
                  isLastInSequence={true}
                  agentId="agent-1"
                  cwd="/repo"
                  serverId="srv_portal"
                  autoExpandReasoning={false}
                  onGroupExpandedChange={noopGroupExpandedChange}
                />
              </ToolCallExpansionContext.Provider>
            </ToolCallSheetProvider>
          </RetainedPanelActivity>
        </OverlayDismissalScope>
      );
    }

    function CompactOverviewHost() {
      const [active, updateActive] = useState(true);
      const [head, updateHead] = useState<StreamItem[]>([
        makeReadToolCallItem({
          id: "call-live-sheet",
          filePath: "shots/portal.png",
          status: "running",
        }),
      ]);
      setPanelActive = updateActive;
      setHeadItems = updateHead;

      return (
        <QueryClientProvider client={queryClient}>
          <HostRuntimeStoreProvider store={runtime}>
            <CoreRegistriesProvider>
              <SafeAreaProvider>
                <WindowLayoutProvider>
                  <CompactOverviewScope active={active} head={head} />
                  <PortalProbe />
                </WindowLayoutProvider>
              </SafeAreaProvider>
            </CoreRegistriesProvider>
          </HostRuntimeStoreProvider>
        </QueryClientProvider>
      );
    }

    act(() => {
      root.render(<CompactOverviewHost />);
    });

    // Open the sheet on compact Overview while the lone PNG read is still running.
    const rowButton = container.querySelector('[role="button"]') as HTMLElement;
    expect(rowButton).not.toBeNull();
    await userEvent.click(rowButton);

    await expect
      .poll(() => document.querySelector('[data-testid="tool-call-sheet-close"]') !== null)
      .toBe(true);
    // Path-only fallback must NOT fetch while running.
    expect(reads).toEqual([]);
    expect(document.querySelector('[data-testid="tool-call-image-previews"]')).toBeNull();

    // A second parallel call arrives in the live head (projecting the lone row into an unexpanded
    // group) and the first call completes. The open sheet resolves live via createStreamPresentation.
    act(() => {
      setHeadItems([
        makeReadToolCallItem({
          id: "call-live-sheet",
          filePath: "shots/portal.png",
          status: "completed",
          content: "Read image file: shots/portal.png",
        }),
        makeReadToolCallItem({
          id: "call-parallel-2",
          filePath: "README.md",
          status: "running",
        }),
      ]);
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

    // Re-open lightbox and invoke scope-wide dismissOverlays() (composer focus) ->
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

    // Verify dismissal closed both lightbox and sheet BEFORE emitting Gorhom's onDismiss callback.
    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="attachment-lightbox-image"]') === null &&
          document.querySelector('[data-testid="tool-call-sheet-close"]') === null,
      )
      .toBe(true);
    act(() => {
      sheetRecorder.emitDismiss();
    });

    // Return to lone completed call, re-open sheet + lightbox, and deactivate RetainedPanelActivity.
    act(() => {
      setHeadItems([
        makeReadToolCallItem({
          id: "call-live-sheet",
          filePath: "shots/portal.png",
          status: "completed",
          content: "Read image file: shots/portal.png",
        }),
      ]);
    });
    await userEvent.click(container.querySelector('[role="button"]') as HTMLElement);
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
    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="attachment-lightbox-image"]') === null &&
          document.querySelector('[data-testid="tool-call-sheet-close"]') === null,
      )
      .toBe(true);
    act(() => {
      sheetRecorder.emitDismiss();
    });
  });

  it("preserves projected legacy agent_finished notifications when resolving live sheet data", () => {
    const projectStream = createStreamPresentation();
    const legacyFinished: ToolCallItem = {
      kind: "tool_call",
      id: "legacy-notif-1",
      timestamp: new Date(9000),
      payload: {
        source: "agent",
        data: {
          provider: "claude",
          callId: "legacy-notif-1",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "unknown", input: null, output: null },
          agentMessage: {
            event: "finished",
            sender: { id: "child-1", title: "Worker" },
            text: "Done",
          },
        },
      },
    };
    const presentation = projectStream({
      tail: [legacyFinished],
      head: [],
      transform: undefined,
      display: "collapseToolCalls",
      autoExpandReasoning: false,
      expandedTurnHostIds: EMPTY_HOST_SET,
      isTurnActive: false,
    });
    const resolved = resolveLiveToolCallFromPresentation({
      presentation,
      itemId: "legacy-notif-1",
      agentId: "agent-1",
      cwd: "/repo",
      serverId: "srv_portal",
    });
    expect(resolved?.toolName).toBe("agent_finished");
    expect(resolved?.displayName).toBe("Agent finished");
  });
});
