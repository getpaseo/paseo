import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { Text, View, type LayoutChangeEvent } from "react-native";
import {
  unstable_ImmediatePriority as ImmediatePriority,
  unstable_scheduleCallback as scheduleTask,
} from "scheduler";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TailEllipsisText } from "@/components/ui/tail-ellipsis-text";
import { useAgentAttentionClear } from "@/hooks/use-agent-attention-clear";
import { useContainerWidthBelow } from "@/hooks/use-container-width";
import { useCombinedMeasuredWidthSelection, useMeasuredWidth } from "@/hooks/use-measured-width";
import { useWorkspaceExplorerGestureEnabled } from "@/mobile-panels/explorer-open-gesture";
import {
  createMemoryRouteLocationStore,
  RouteLocationProvider,
  useDeferredActiveWorkspaceSelection,
} from "@/navigation/route-location";
import { useDeckWorkspace } from "@/screens/workspace/use-deck-workspace";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { LayoutCommitDeferralProvider } from "@/utils/layout-commit-deferral";
import { workspaceRef, type WorkspaceRef } from "@/workspace/ref";

beforeEach(() => vi.stubGlobal("React", React));

let root: Root;
let host: HTMLDivElement;
let latestContainerLayout: ((event: LayoutChangeEvent) => void) | null = null;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  latestContainerLayout = null;
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  useSessionStore.setState({ sessions: {} });
});

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.addEventListener("message", () => resolve(), { once: true });
    channel.port1.start();
    channel.port2.postMessage(null);
  });
}

async function flushScheduler(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await nextTurn();
  }
}

/**
 * Schedules a marker at `ImmediatePriority` (higher than React's `NormalPriority` passive-effect
 * flush) after crossing scheduler's 5 ms yield slice so the browser finishes the commit macrotask
 * and drains its microtasks before the next scheduler turn.
 *
 * - Clean split: the commit task yields without flushing passive effects, microtasks find no
 *   `SyncLane` work, and this `ImmediatePriority` task runs BEFORE `NormalPriority` passive effects.
 * - Sync layout leak: React's post-commit microtask (`processRootScheduleInMicrotask`) sees the
 *   `SyncLane` update and flushes passive effects synchronously before the next scheduler turn,
 *   so passive effects run BEFORE this marker.
 */
function markCommitTaskEnd(events: string[], label: string): void {
  const yieldDeadline = performance.now() + 6;
  while (performance.now() < yieldDeadline) {
    // Exceed scheduler's 5 ms host-yield interval (matching a real destination commit).
  }
  scheduleTask(ImmediatePriority, () => {
    events.push(label);
  });
}

function layoutEvent(width: number): LayoutChangeEvent {
  return {
    nativeEvent: {
      layout: { width, height: 48, x: 0, y: 0 },
    },
  } as LayoutChangeEvent;
}

const WS_A = workspaceRef("srv", "ws-a");
const WS_A_CLONE: WorkspaceRef = { ...WS_A };
const WS_B = workspaceRef("srv", "ws-b");
const WS_C = workspaceRef("srv", "ws-c");
const LABEL_ROW_STYLE = { width: 90, flexDirection: "row" as const };
const LABEL_TEXT_STYLE = { fontSize: 16, fontFamily: "monospace" };
const FRAME_STYLE = { width: 120 };
const PILL_FIT_STYLE = { width: 60 };
const PILL_OVERFLOW_STYLE = { width: 180 };

function LeakProbe({
  workspace,
  forceSyncLeak,
  events,
}: {
  workspace: WorkspaceRef;
  forceSyncLeak: boolean;
  events: string[];
}) {
  const [leakedFor, setLeakedFor] = useState<string | null>(null);

  useLayoutEffect(() => {
    events.push(`layout:${workspace.workspaceId}`);
    markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
    if (forceSyncLeak && workspace.workspaceId === "ws-b" && leakedFor !== workspace.workspaceId) {
      setLeakedFor(workspace.workspaceId);
    }
  }, [events, forceSyncLeak, leakedFor, workspace.workspaceId]);

  useEffect(() => {
    events.push(`passive-mount:${workspace.workspaceId}`);
    return () => {
      events.push(`passive-unmount:${workspace.workspaceId}`);
    };
  }, [events, workspace.workspaceId]);

  return <Text>{`${workspace.workspaceId}:${leakedFor ?? ""}`}</Text>;
}

function DestinationWidgets({ workspace, events }: { workspace: WorkspaceRef; events: string[] }) {
  const isB = workspace.workspaceId === "ws-b";
  const modelLabel = isB ? "Claude Opus 4.6 Extended Thinking" : "opus-4-6";
  const { onLayout } = useContainerWidthBelow(700);
  latestContainerLayout = onLayout;

  const frameRef = useRef<View>(null);
  const pillRef = useRef<View>(null);
  const frame = useMeasuredWidth(frameRef);
  const pill = useMeasuredWidth(pillRef);
  const fits = useCombinedMeasuredWidthSelection(frame, pill, (frameWidth, pillWidth) =>
    frameWidth === null || pillWidth === null ? true : pillWidth <= frameWidth,
  );

  useLayoutEffect(() => {
    events.push(`layout:${workspace.workspaceId}`);
    markCommitTaskEnd(events, `task-end:${workspace.workspaceId}`);
  }, [events, workspace.workspaceId]);

  useEffect(() => {
    events.push(`passive-mount:${workspace.workspaceId}`);
    return () => {
      events.push(`passive-unmount:${workspace.workspaceId}`);
    };
  }, [events, workspace.workspaceId]);

  return (
    <View>
      <View style={LABEL_ROW_STYLE}>
        <TailEllipsisText text={modelLabel} style={LABEL_TEXT_STYLE} testID="model-label" />
      </View>
      <View ref={frameRef} style={FRAME_STYLE}>
        <View
          ref={pillRef}
          style={isB ? PILL_OVERFLOW_STYLE : PILL_FIT_STYLE}
          testID="measured-fit"
          accessibilityLabel={fits ? "fits" : "compact"}
        />
      </View>
    </View>
  );
}

describe("useDeckWorkspace", () => {
  it("keeps passive effects out of the destination commit task and catches sync layout leaks", async () => {
    const events: string[] = [];

    function Harness({
      routeWorkspace,
      forceSyncLeak,
    }: {
      routeWorkspace: WorkspaceRef | null;
      forceSyncLeak: boolean;
    }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
          {deckWorkspace ? (
            <LeakProbe workspace={deckWorkspace} forceSyncLeak={forceSyncLeak} events={events} />
          ) : null}
        </LayoutCommitDeferralProvider>
      );
    }

    // 1. Clean switch: passive effects run AFTER the destination commit task yields.
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} forceSyncLeak={false} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} forceSyncLeak={false} />);
    });
    // Route commit left the deck on WS_A until the split task runs.
    expect(events).toEqual([]);

    await flushScheduler();
    const layoutIdx = events.indexOf("layout:ws-b");
    const taskEndIdx = events.indexOf("task-end:ws-b");
    const unmountIdx = events.indexOf("passive-unmount:ws-a");
    const mountIdx = events.indexOf("passive-mount:ws-b");
    expect(layoutIdx).toBeGreaterThanOrEqual(0);
    expect(taskEndIdx).toBeGreaterThan(layoutIdx);
    expect(unmountIdx).toBeGreaterThan(taskEndIdx);
    expect(mountIdx).toBeGreaterThan(taskEndIdx);

    // 2. Negative control: a synchronous useLayoutEffect setState pulls passive effects into
    // the destination commit task (before the next scheduler turn).
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} forceSyncLeak={false} />);
    });
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} forceSyncLeak={true} />);
    });
    await flushScheduler();

    const leakTaskEndIdx = events.indexOf("task-end:ws-b");
    const leakUnmountIdx = events.indexOf("passive-unmount:ws-a");
    expect(leakTaskEndIdx).toBeGreaterThanOrEqual(0);
    expect(leakUnmountIdx).toBeGreaterThanOrEqual(0);
    expect(leakUnmountIdx).toBeLessThan(leakTaskEndIdx);
  });

  it("keeps passive effects out of the destination commit task when TailEllipsisText truncates, measured widths change, and onLayout fired unchanged beforehand", async () => {
    const events: string[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      return (
        <LayoutCommitDeferralProvider value={deckWorkspace?.key ?? null}>
          {deckWorkspace ? <DestinationWidgets workspace={deckWorkspace} events={events} /> : null}
        </LayoutCommitDeferralProvider>
      );
    }

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    // Simulate cold-boot onLayout reporting an unchanged threshold bucket before first switch.
    latestContainerLayout?.(layoutEvent(412));
    await flushScheduler();
    events.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    await flushScheduler();

    const taskEndIdx = events.indexOf("task-end:ws-b");
    const unmountIdx = events.indexOf("passive-unmount:ws-a");
    const mountIdx = events.indexOf("passive-mount:ws-b");
    expect(taskEndIdx).toBeGreaterThanOrEqual(0);
    expect(unmountIdx).toBeGreaterThan(taskEndIdx);
    expect(mountIdx).toBeGreaterThan(taskEndIdx);

    // Deferred layout measurement still settles to the truncated label and compact fit state.
    const labelEl = host.querySelector<HTMLElement>('[data-testid="model-label"]');
    expect(labelEl?.textContent).toContain("…");
    const fitEl = host.querySelector<HTMLElement>('[data-testid="measured-fit"]');
    expect(fitEl?.getAttribute("aria-label")).toBe("compact");
  });

  it("cancels the first pending workspace on double-tap within the split window and jumps straight to the second", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    // Rapid double-tap: WS_A -> WS_B, then WS_B -> WS_C before WS_B's task runs.
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_C} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).not.toContain("ws-b");
    expect(renderedDeckIds.at(-1)).toBe("ws-c");
  });

  it("cancels a pending switch when bouncing back to the original workspace within the split window", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).toEqual(["ws-a", "ws-a"]);
  });

  it("synchronizes immediately when leaving or returning to the workspace route and cancels pending switches on leave", async () => {
    const renderedDeckIds: (string | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      renderedDeckIds.push(deckWorkspace?.workspaceId ?? null);
      return null;
    }

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    await flushScheduler();
    renderedDeckIds.length = 0;

    // Leave route immediately (no stale WS_A after route commit).
    flushSync(() => {
      root.render(<Harness routeWorkspace={null} />);
    });
    expect(renderedDeckIds.at(-1)).toBeNull();

    // Return to route immediately (no empty deck frame on return).
    renderedDeckIds.length = 0;
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_B} />);
    });
    expect(renderedDeckIds.at(-1)).toBe("ws-b");

    // Start switching WS_B -> WS_C, then leave the route before WS_C's split task fires.
    renderedDeckIds.length = 0;
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_C} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={null} />);
    });
    await flushScheduler();

    expect(renderedDeckIds).not.toContain("ws-c");
    expect(renderedDeckIds.at(-1)).toBeNull();
  });

  it("updates immediately when given a fresh WorkspaceRef object for the same workspace", async () => {
    const observedRefs: (WorkspaceRef | null)[] = [];

    function Harness({ routeWorkspace }: { routeWorkspace: WorkspaceRef | null }) {
      const deckWorkspace = useDeckWorkspace(routeWorkspace);
      observedRefs.push(deckWorkspace);
      return null;
    }

    expect(WS_A_CLONE).not.toBe(WS_A);

    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A} />);
    });
    flushSync(() => {
      root.render(<Harness routeWorkspace={WS_A_CLONE} />);
    });

    expect(observedRefs.at(-1)).toBe(WS_A_CLONE);
  });
});

function makeWorkspace(id: string): WorkspaceDescriptor {
  return {
    id,
    name: id,
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/tmp/paseo",
    workspaceDirectory: `/tmp/paseo/${id}`,
    worktreeSlug: id,
    projectKind: "git",
    workspaceKind: "local_checkout",
    status: "done",
    diffStat: null,
    scripts: [],
    createdAt: null,
    lastUserMessageAt: null,
    statusEnteredAt: new Date("2026-12-01T00:00:00.000Z"),
    archivingAt: null,
    background: false,
  };
}

describe("narrowed route-commit subscribers", () => {
  it("avoids synchronous re-renders in explorer gesture gate and deferred chrome observers on live-to-live workspace switch", async () => {
    seedSessionWorkspaces(
      "srv",
      new Map([
        ["ws-a", makeWorkspace("ws-a")],
        ["ws-b", makeWorkspace("ws-b")],
      ]),
    );

    const store = createMemoryRouteLocationStore("/h/srv/workspace/ws-a");
    const committed: string[] = [];
    const onCommit = vi.fn((selection: { workspaceId: string }) => {
      committed.push(selection.workspaceId);
    });
    let gestureRenders = 0;
    let deferredRenders = 0;
    let latestDeferredId: string | null = null;

    function GestureProbe() {
      gestureRenders += 1;
      const enabled = useWorkspaceExplorerGestureEnabled(true);
      return <Text testID="gesture">{String(enabled)}</Text>;
    }

    function DeferredChromeProbe() {
      deferredRenders += 1;
      const selection = useDeferredActiveWorkspaceSelection();
      latestDeferredId = selection?.workspaceId ?? null;
      return <Text testID="deferred">{latestDeferredId ?? "none"}</Text>;
    }

    flushSync(() => {
      root.render(
        <RouteLocationProvider store={store} onCommitActiveWorkspace={onCommit}>
          <GestureProbe />
          <DeferredChromeProbe />
        </RouteLocationProvider>,
      );
    });
    await flushScheduler();

    expect(committed).toEqual(["ws-a"]);
    expect(latestDeferredId).toBe("ws-a");
    gestureRenders = 0;
    deferredRenders = 0;

    // Synchronous route change ws-a -> ws-b:
    // - onCommitActiveWorkspace fires immediately via non-rendering store subscription
    // - explorer gesture stays true with 0 re-renders
    // - deferred chrome does not re-render synchronously inside the route commit
    flushSync(() => {
      store.setPathname("/h/srv/workspace/ws-b");
    });

    expect(committed).toEqual(["ws-a", "ws-b"]);
    expect(gestureRenders).toBe(0);
    expect(deferredRenders).toBe(0);

    // After the NormalPriority task runs, deferred chrome catches up to ws-b.
    await flushScheduler();
    expect(deferredRenders).toBe(1);
    expect(latestDeferredId).toBe("ws-b");
    expect(gestureRenders).toBe(0);
  });

  it("does not re-render outgoing chat attention hook when focusWorkspace moves focusRequest to another workspace", async () => {
    let probeRenders = 0;
    const clearAgentAttention = vi.fn(async () => {});
    const fakeClient = { clearAgentAttention } as unknown as Parameters<
      typeof useAgentAttentionClear
    >[0]["client"];
    const onError = vi.fn();

    function OutgoingChatProbe() {
      probeRenders += 1;
      useAgentAttentionClear({
        agentId: "agent-a",
        client: fakeClient,
        isConnected: true,
        isAgentDataReady: true,
        requiresAttention: false,
        attentionReason: null,
        isScreenFocused: true,
        workspaceKey: WS_A.key,
        tabId: "tab-a",
        onError,
      });
      return null;
    }

    useWorkspaceLayoutStore.setState({
      focusRequest: { workspaceKey: WS_A.key, tabId: "tab-a" },
    });

    flushSync(() => {
      root.render(<OutgoingChatProbe />);
    });
    await flushScheduler();
    probeRenders = 0;

    // Switching to WS_B moves focusRequest to WS_B: outgoing WS_A chat must not re-render.
    flushSync(() => {
      useWorkspaceLayoutStore.setState({
        focusRequest: { workspaceKey: WS_B.key, tabId: "tab-b" },
      });
    });

    expect(probeRenders).toBe(0);
    useWorkspaceLayoutStore.setState({ focusRequest: null });
  });
});
