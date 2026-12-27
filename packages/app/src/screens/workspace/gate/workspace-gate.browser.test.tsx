import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, {
  act,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactElement,
} from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { afterEach, describe, expect, it } from "vitest";
import { EndPinnedScrollView } from "@/agent-stream/native-end-pin";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import type { FirstContent, SwitchDestination } from "@/mobile-panels/switch-cover";
import { createWorkspaceSwitch, type SwitchCoverCommand } from "@/mobile-panels/workspace-switch";
import { coverWorkspace, WorkspaceGate, type WorkspaceGateState } from "@/screens/workspace/gate";
import {
  resolveGateSwitchContent,
  resolveRetainedGateSwitchMount,
} from "@/screens/workspace/gate/workspace-gate";
import type { WorkspaceRouteState } from "@/screens/workspace/workspace-route-state";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { flushScheduler } from "@/test/scheduler-split";
import { WorkspaceProvider } from "@/workspace/context";
import { workspaceRef } from "@/workspace/ref";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const WORKSPACE = workspaceRef("srv-gate", "ws-gate");
const noop = () => {};
const CHAT_SCROLL_STYLE = { width: 390, height: 400 } as const;
const CHAT_ROW_STYLE = { width: 390, height: 120 } as const;
const queryClient = new QueryClient();
const core = createCoreRegistries();

let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** The gate as `useWorkspaceGate` describes it for a route, on a focused screen. */
function gateState(routeState: WorkspaceRouteState, isHoldingHandoff = false): WorkspaceGateState {
  return {
    ...coverWorkspace({ routeState, isHoldingHandoff }),
    isPaneRouteFocused: !isHoldingHandoff,
    paneFocusSuspended: isHoldingHandoff,
    visibleAgentIds: [],
    actions: {
      onRetryHost: noop,
      onManageHost: noop,
      onDismissMissingWorkspace: noop,
      onUnarchiveWorkspace: noop,
      onRetryRecoveryInspection: noop,
    },
  };
}

function Content() {
  return <div data-testid="workspace-content" />;
}

function stepLog() {
  const order: string[] = [];
  return { order, log: (step: string) => order.push(step) };
}

/** Content that logs its commit, the end of the task that committed it, and its deferred effects. */
function LoggedContent({ log }: { log: (step: string) => void }) {
  useLayoutEffect(() => {
    log("commit");
    queueMicrotask(() => log("task end"));
  }, [log]);
  useEffect(() => {
    log("effects");
  }, [log]);
  return <Content />;
}

function render(
  gate: WorkspaceGateState,
  input: {
    workspace?: typeof WORKSPACE;
    switchDestination?: SwitchDestination;
    content?: ReactElement;
    commit?: (update: () => void) => void;
  } = {},
) {
  const { workspace = WORKSPACE, switchDestination = null, content = <Content /> } = input;
  const { commit = act } = input;
  if (!root) {
    container = document.createElement("div");
    Object.assign(container.style, { display: "flex", width: "400px", height: "400px" });
    document.body.append(container);
    root = createRoot(container);
  }
  commit(() =>
    root?.render(
      <QueryClientProvider client={queryClient}>
        <CoreRegistriesProvider registries={core}>
          <WorkspaceProvider workspace={workspace}>
            <WorkspaceGate gate={gate} isFocused switchDestination={switchDestination}>
              {content}
            </WorkspaceGate>
          </WorkspaceProvider>
        </CoreRegistriesProvider>
      </QueryClientProvider>,
    ),
  );
}

function query(testId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
}

afterEach(unmount);

const READY: WorkspaceRouteState = { kind: "ready" };
const LOADING: WorkspaceRouteState = { kind: "loading", hostName: "Laptop", waitingFor: "cache" };
/** What the route shows through a post-unarchive handoff. */
const UNARCHIVING: WorkspaceRouteState = {
  kind: "archived",
  hostName: "Laptop",
  recovery: {
    kind: "recoverable",
    phase: "unarchiving",
    error: null,
    recovery: {
      kind: "recoverable",
      workspaceId: WORKSPACE.workspaceId,
      workspaceName: "Gate",
      action: "unarchive",
      branch: null,
    },
  },
};

/** A switch cover's destination that counts how often it was told the screen is laid out. */
function switchDestinationProbe(id: number) {
  const probe = {
    id,
    laidOutCount: 0,
    laidOut: () => {
      probe.laidOutCount += 1;
    },
    present: noop,
    relinquish: noop,
  };
  return probe;
}

describe("WorkspaceGate", () => {
  it("shows the workspace once the route is ready", () => {
    const gate = gateState(READY);
    render(gate);
    expect(query("workspace-content")).not.toBeNull();
    expect(query("workspace-loading")).toBeNull();
  });

  it("shows the gate instead of the workspace while the route cannot be used", () => {
    render(gateState(LOADING));
    expect(query("workspace-loading")).not.toBeNull();
    expect(query("workspace-content")).toBeNull();
  });

  it.each([
    { waitingFor: "cache", content: { kind: "waiting", reason: "local" } },
    { waitingFor: "connection", content: { kind: "fallthrough", view: "host-wait" } },
    { waitingFor: "workspace", content: { kind: "fallthrough", view: "host-wait" } },
  ] as const)(
    "tells a switch cover whether a route waiting for $waitingFor needs the host",
    ({ waitingFor, content }) => {
      const presented: FirstContent[] = [];
      render(gateState({ kind: "loading", hostName: "Laptop", waitingFor }), {
        switchDestination: {
          ...switchDestinationProbe(1),
          present: (next) => presented.push(next),
        },
      });
      expect(presented).toEqual([content]);
    },
  );

  it("answers a switch for a rebound workspace with that workspace's own layout", async () => {
    const first = switchDestinationProbe(1);
    render(gateState(READY), { switchDestination: first });
    await expect.poll(() => first.laidOutCount).toBeGreaterThan(0);

    const second = switchDestinationProbe(2);
    render(gateState(READY), {
      workspace: workspaceRef("srv-gate", "ws-next"),
      switchDestination: second,
    });
    // Not from the layout the previous workspace left behind.
    expect(second.laidOutCount).toBe(0);
    await expect.poll(() => second.laidOutCount).toBeGreaterThan(0);
  });

  it("reports the layout after the commit, ahead of the effects that commit deferred", async () => {
    const { order, log } = stepLog();
    // Outside `act`, which runs the effects inside the commit's own task.
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    try {
      render(gateState(READY), {
        commit: (update) => update(),
        content: <LoggedContent log={log} />,
        switchDestination: {
          ...switchDestinationProbe(1),
          laidOut: () => log("laid out"),
        },
      });
      await expect.poll(() => order).toContain("effects");
    } finally {
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    }
    // SwitchLaidOutProbe runs in a post-commit microtask: strictly after commit layout effects
    // finish and strictly before deferred passive effects.
    expect(order.slice(0, 4)).toEqual(["commit", "laid out", "task end", "effects"]);
  });

  it("leaves nothing of a covered workspace behind when rebound", async () => {
    const next = workspaceRef("srv-gate", "ws-next");
    render(gateState(READY), { workspace: next });
    const mountedForNext = container?.innerHTML;
    unmount();

    render(gateState(LOADING));
    const destination = switchDestinationProbe(1);
    render(gateState(READY), { workspace: next, switchDestination: destination });

    expect(container?.innerHTML).toBe(mountedForNext);
    await expect.poll(() => destination.laidOutCount).toBeGreaterThan(0);
  });

  it("mounts the workspace hidden under the gate through a handoff, then reveals the same node", () => {
    render(gateState(UNARCHIVING, true));
    const content = query("workspace-content");
    if (!content) throw new Error("content is not mounted behind the gate");
    expect(getComputedStyle(content).visibility).toBe("hidden");
    expect(query("workspace-recovery-action")).not.toBeNull();

    render(gateState(READY));
    // The same node is revealed, not mounted again.
    expect(query("workspace-content")).toBe(content);
    expect(getComputedStyle(content).visibility).toBe("visible");
    expect(query("workspace-recovery-action")).toBeNull();
  });

  it("retains the switch mount identity across post-finish commits on the same workspace and resets on rebind", () => {
    const idle = resolveRetainedGateSwitchMount(null, {
      workspaceKey: "srv:ws-1",
      switchDestination: null,
      isFocused: true,
      cover: null,
    });
    expect(idle).toEqual({ workspaceKey: "srv:ws-1", switchId: 0, liftOnMount: false });

    // Commit 1: destination opens for switch 42.
    const commit1 = resolveRetainedGateSwitchMount(idle, {
      workspaceKey: "srv:ws-2",
      switchDestination: switchDestinationProbe(42),
      isFocused: true,
      cover: null,
    });
    expect(commit1).toEqual({ workspaceKey: "srv:ws-2", switchId: 42, liftOnMount: false });

    // Commit 2: finishIfReady clears switchDestination before native pulls Commit 1.
    // The marker must retain switchId=42 so a coalesced Fabric transaction still mounts it.
    const commit2 = resolveRetainedGateSwitchMount(commit1, {
      workspaceKey: "srv:ws-2",
      switchDestination: null,
      isFocused: true,
      cover: null,
    });
    expect(commit2).toEqual({ workspaceKey: "srv:ws-2", switchId: 42, liftOnMount: false });

    // Rebinding to another workspace without an active switch clears the retained switchId.
    const rebound = resolveRetainedGateSwitchMount(commit2, {
      workspaceKey: "srv:ws-3",
      switchDestination: null,
      isFocused: true,
      cover: null,
    });
    expect(rebound).toEqual({ workspaceKey: "srv:ws-3", switchId: 0, liftOnMount: false });
  });

  it("derives gate readiness and native liftOnMount from one FirstContent mapping", () => {
    expect(resolveGateSwitchContent(null)).toBeNull();
    expect(resolveGateSwitchContent(LOADING)).toEqual({ kind: "waiting", reason: "local" });
    expect(
      resolveGateSwitchContent({ kind: "loading", hostName: "Laptop", waitingFor: "connection" }),
    ).toEqual({ kind: "fallthrough", view: "host-wait" });
    expect(
      resolveGateSwitchContent({ kind: "loading", hostName: "Laptop", waitingFor: "workspace" }),
    ).toEqual({ kind: "fallthrough", view: "host-wait" });
    expect(resolveGateSwitchContent(UNARCHIVING)).toEqual({
      kind: "fallthrough",
      view: "recovery",
    });

    const hostWaitMount = resolveRetainedGateSwitchMount(null, {
      workspaceKey: "srv:ws-2",
      switchDestination: switchDestinationProbe(7),
      isFocused: true,
      cover: { kind: "loading", hostName: "Laptop", waitingFor: "workspace" },
    });
    expect(hostWaitMount.liftOnMount).toBe(true);

    const cacheWaitMount = resolveRetainedGateSwitchMount(null, {
      workspaceKey: "srv:ws-2",
      switchDestination: switchDestinationProbe(8),
      isFocused: true,
      cover: LOADING,
    });
    expect(cacheWaitMount.liftOnMount).toBe(false);
  });

  it("arms native cover uncover in a post-commit microtask ahead of queued inbound updates and passive effects without leaking SyncLane work", async () => {
    const order: string[] = [];
    const commands: SwitchCoverCommand[] = [];
    const afterPaint = createManualAfterPaintScheduler();
    const controller = createWorkspaceSwitch({
      present: (state) => order.push(`present:${state.covering}`),
      onCoverCommand: (command) => {
        commands.push(command);
        order.push(`command:${command.kind}:${command.switchId}`);
      },
      prepare: () => () => {},
      navigate: () => {},
      afterPaint,
    });

    let triggerInboundWsUpdate: (() => void) | null = null;
    const inboundChannel = new MessageChannel();
    const handleInboundMessage = () => {
      order.push("inbound-ws-macrotask");
      flushSync(() => {
        triggerInboundWsUpdate?.();
      });
    };
    inboundChannel.port1.addEventListener("message", handleInboundMessage, { once: true });
    inboundChannel.port1.start();

    function ChatDestination({ workspace }: { workspace: typeof WORKSPACE }) {
      const destination = useSyncExternalStore(
        controller.subscribe,
        () => controller.getOpeningDestination(workspace.serverId, workspace.workspaceId),
        () => controller.getOpeningDestination(workspace.serverId, workspace.workspaceId),
      );
      const [wsTick, setWsTick] = useState(0);
      triggerInboundWsUpdate = () => setWsTick((n) => n + 1);

      const handleContentSizeChange = useCallback(() => {
        order.push("content-size-ready");
        destination?.present({ kind: "fallthrough", view: "chat" });
      }, [destination]);

      useLayoutEffect(() => {
        order.push(`layout:${wsTick}:${destination ? destination.id : "idle"}`);
        if (wsTick === 0 && destination) {
          inboundChannel.port2.postMessage(null);
        }
      }, [destination, wsTick]);

      useEffect(() => {
        order.push(`passive-mount:${wsTick}`);
      }, [wsTick]);

      return (
        <WorkspaceGate gate={gateState(READY)} isFocused switchDestination={destination}>
          <EndPinnedScrollView
            endPinMode="initial"
            style={CHAT_SCROLL_STYLE}
            onContentSizeChange={handleContentSizeChange}
          >
            <View style={CHAT_ROW_STYLE} />
          </EndPinnedScrollView>
        </WorkspaceGate>
      );
    }

    // Run outside `act` so React defers passive effects to a macrotask (matching production).
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
    try {
      const switchId = controller.begin(WORKSPACE, noop);
      expect(switchId).toBe(1);
      order.length = 0;
      commands.length = 0;

      container = document.createElement("div");
      Object.assign(container.style, { display: "flex", width: "400px", height: "400px" });
      document.body.append(container);
      root = createRoot(container);

      // Render Commit 1 outside `flushSync` / `act` so passive effects defer to a macrotask
      // (matching production Commit 1). Queue an inbound WS macrotask right when Commit 1's
      // layout effects run, reproducing sw 6 / sw 24 where an inbound agent_update preempts
      // ImmediatePriority macrotasks and triggers flushPassiveEffects.
      root.render(
        <QueryClientProvider client={queryClient}>
          <CoreRegistriesProvider registries={core}>
            <WorkspaceProvider workspace={WORKSPACE}>
              <ChatDestination workspace={WORKSPACE} />
            </WorkspaceProvider>
          </CoreRegistriesProvider>
        </QueryClientProvider>,
      );

      await flushScheduler();
      await expect.poll(() => order).toContain("present:false");
      await expect.poll(() => order).toContain("inbound-ws-macrotask");

      const layoutIdx = order.indexOf("layout:0:1");
      const contentReadyIdx = order.indexOf("content-size-ready");
      const uncoverIdx = order.indexOf("command:uncover:1");
      const inboundWsIdx = order.indexOf("inbound-ws-macrotask");
      const passiveMountIdx = order.indexOf("passive-mount:0");
      const presentFalseIdx = order.indexOf("present:false");

      expect(layoutIdx).toBeGreaterThanOrEqual(0);
      expect(contentReadyIdx).toBeGreaterThan(layoutIdx);
      expect(uncoverIdx).toBeGreaterThan(layoutIdx);
      expect(inboundWsIdx).toBeGreaterThan(0);
      expect(passiveMountIdx).toBeGreaterThan(0);
      // Core sw 6 / sw 24 invariant: native uncover MUST be armed in the post-commit microtask
      // strictly BEFORE the queued inbound WS macrotask AND strictly BEFORE passive effects flush.
      expect(uncoverIdx).toBeLessThan(inboundWsIdx);
      expect(uncoverIdx).toBeLessThan(passiveMountIdx);
      // JS presentation + useSyncExternalStore emit stay deferred out of the microtask checkpoint.
      expect(presentFalseIdx).toBeGreaterThan(uncoverIdx);
      expect(commands).toContainEqual({ kind: "uncover", switchId: 1, force: false });
      expect(controller.getSnapshot()).toBeNull();
      expect(controller.getPresentation()).toEqual({ covering: false });
    } finally {
      inboundChannel.port1.close();
      inboundChannel.port2.close();
      Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    }
  });
});
