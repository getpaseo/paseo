import React, { useCallback, useMemo } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp, page } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentOptionControl,
  AgentProviderNotice,
  ProviderOptions,
} from "@getpaseo/protocol/agent-types";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { DirectorySync } from "@/runtime/directory-sync";
import { ReplicaCache } from "@/runtime/replica-cache";
import { createIndexedDbReplicaRowStore } from "@/runtime/replica-cache/row-store.web";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  clearLiveAgentMutationsForServer,
  setLiveAgentOptions,
  setLiveAgentThinkingOption,
} from "@/composer/agent-mutations";
import { useAgentControlItems } from "./control-items";
import { resolveComposerControlPresentation } from "./layout";
import { useLiveAgentModeControl } from "./mode-control";
import { AgentSheetHome, type AgentSheetControls } from "./sheet-home";

const SERVER_ID = "srv-live-settings";
const AGENT_ID = "agent-1";
const SHEET_FRAME_WIDTH = 390;
const SHEET_FRAME_HEIGHT = 640;
const GESTURE_ROOT_STYLE = { flex: 1 } as const;
const PRESENTATION = resolveComposerControlPresentation("compact");
const ignoreOpenSelect = () => undefined;

const THINKING_OPTIONS = [
  { id: "off", label: "Off" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "max", label: "Max" },
] as const;

const CONTROLS: AgentOptionControl[] = [
  { type: "toggle", key: "fast_mode", label: "Fast", defaultValue: false },
  {
    type: "select",
    key: "service_tier",
    label: "Speed",
    defaultValue: "default",
    choices: [
      { value: "default", label: "Normal" },
      { value: "fast", label: "Fast" },
      { value: "flex", label: "Flex" },
    ],
  },
];

function deferred<T = AgentProviderNotice | null>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function createAgent(): Agent {
  const now = new Date("2026-12-01T12:00:00.000Z");
  return {
    serverId: SERVER_ID,
    id: AGENT_ID,
    provider: "claude",
    status: "running",
    turn: { phase: "open", turnId: "t1", startedAt: now, cancellationRequestId: null },
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: now,
    lastActivityAt: now,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: false,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: "default",
    availableModes: [
      { id: "default", label: "Default" },
      { id: "plan", label: "Plan" },
    ],
    pendingPermissions: [],
    persistence: null,
    title: "Running agent",
    cwd: "/repo",
    workspaceId: "ws-1",
    model: "claude-sonnet-4",
    thinkingOptionId: "low",
    runtimeInfo: {
      provider: "claude",
      sessionId: "s1",
      model: "claude-sonnet-4",
      modeId: "default",
      thinkingOptionId: "low",
    },
    options: { fast_mode: false, service_tier: "default" },
    controls: CONTROLS,
    parentAgentId: null,
    labels: {},
  };
}

function pushServerUpdate(patch: Partial<Agent>): void {
  useSessionStore.getState().setAgents(SERVER_ID, (current) => {
    const existing = current.get(AGENT_ID);
    return existing ? new Map(current).set(AGENT_ID, { ...existing, ...patch }) : current;
  });
}

function setupSession() {
  const calls: Array<{
    kind: string;
    value: unknown;
    gate: ReturnType<typeof deferred<AgentProviderNotice | null>>;
  }> = [];
  const record = (kind: string) => (_id: string, value: unknown) => {
    const gate = deferred<AgentProviderNotice | null>();
    calls.push({ kind, value, gate });
    return gate.promise;
  };
  const client = {
    setAgentThinkingOption: vi.fn(record("thinking")),
    setAgentMode: vi.fn(record("mode")),
    setAgentOptions: vi.fn(record("options")),
    setAgentModel: vi.fn(async () => undefined),
    applyAgentConfig: vi.fn(async () => null),
  };
  const store = useSessionStore.getState();
  store.initializeSession(SERVER_ID, client as unknown as DaemonClient);
  store.setAgents(SERVER_ID, new Map([[AGENT_ID, createAgent()]]));
  return calls;
}

// Reads strictly from session-store — zero overlay merging in the view.
function LiveSheet({ toast, height = SHEET_FRAME_HEIGHT }: { toast: ToastApi; height?: number }) {
  const agent = useSessionStore((state) => state.sessions[SERVER_ID]?.agents.get(AGENT_ID) ?? null);
  const modeControl = useLiveAgentModeControl(SERVER_ID, AGENT_ID);

  const onSelectThinking = useCallback(
    (thinkingOptionId: string) => {
      void setLiveAgentThinkingOption({
        serverId: SERVER_ID,
        agentId: AGENT_ID,
        thinkingOptionId,
        expectedProvider: "claude",
      }).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [toast],
  );

  const onSetOption = useCallback(
    (key: string, value: unknown) => {
      void setLiveAgentOptions({
        serverId: SERVER_ID,
        agentId: AGENT_ID,
        patch: { [key]: value },
        expectedProvider: "claude",
      }).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [toast],
  );

  const selectedThinkingId =
    agent?.runtimeInfo?.thinkingOptionId ?? agent?.thinkingOptionId ?? undefined;
  const thinking = useMemo(
    () => ({
      options: THINKING_OPTIONS,
      selectedId: selectedThinkingId,
      onSelect: onSelectThinking,
      displayLabel:
        THINKING_OPTIONS.find((option) => option.id === selectedThinkingId)?.label ?? "Low",
    }),
    [onSelectThinking, selectedThinkingId],
  );
  const optionControls = useMemo(
    () => ({ controls: agent?.controls ?? [], options: agent?.options ?? {}, onSetOption }),
    [agent?.controls, agent?.options, onSetOption],
  );
  const items = useAgentControlItems({
    surface: "sheet",
    presentation: PRESENTATION,
    thinking,
    optionControls,
  });
  const controls = useMemo<AgentSheetControls>(
    () => ({ thinkingItems: items.thinking, featureItems: items.features, modeControl }),
    [items.features, items.thinking, modeControl],
  );

  const frameStyle = useMemo(
    () => ({ width: SHEET_FRAME_WIDTH, height, display: "flex" as const }),
    [height],
  );

  return (
    <div style={frameStyle}>
      <AgentSheetHome
        controls={controls}
        disabled={false}
        topCard={null}
        onOpenSelect={ignoreOpenSelect}
      />
    </div>
  );
}

function createToast() {
  return { error: vi.fn(), info: vi.fn() } as unknown as ToastApi & {
    error: ReturnType<typeof vi.fn>;
  };
}

function renderSheet(height = SHEET_FRAME_HEIGHT) {
  const toast = createToast();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <GestureHandlerRootView style={GESTURE_ROOT_STYLE}>
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <LiveSheet toast={toast} height={height} />
        </ToastApiProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>,
  );
  return toast;
}

function toViewportPoint(x: number, y: number): { x: number; y: number } {
  const frameRect = window.frameElement?.getBoundingClientRect();
  const scaleX = frameRect ? frameRect.width / window.innerWidth : 1;
  const scaleY = frameRect ? frameRect.height / window.innerHeight : 1;
  return {
    x: Math.round((frameRect?.left ?? 0) + x * scaleX),
    y: Math.round((frameRect?.top ?? 0) + y * scaleY),
  };
}

beforeEach(() => vi.stubGlobal("React", React));
afterEach(() => {
  cleanup();
  clearLiveAgentMutationsForServer(SERVER_ID);
  useSessionStore.getState().clearSession(SERVER_ID);
});

describe("live agent settings sheet (state & races)", () => {
  it("holds the selected thinking level across in-flight ticks and late sync", async () => {
    const calls = setupSession();
    renderSheet();
    await nextPaint();

    const lowStop = screen.getByTestId("agent-controls-thinking-low");
    const highStop = screen.getByTestId("agent-controls-thinking-high");
    expect(lowStop.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(highStop);
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");
    expect(lowStop.getAttribute("aria-selected")).toBe("false");

    // Running agent emits unrelated usage tick with old thinkingOptionId ("low").
    act(() => pushServerUpdate({ lastUsage: { inputTokens: 2000, outputTokens: 500 } }));
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");

    // RPC resolves before confirming agent_update arrives (old daemon timing).
    await act(async () => {
      calls[0].gate.resolve(null);
      await Promise.resolve();
    });
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");

    // Confirming agent_update lands -> selection holds.
    act(() =>
      pushServerUpdate({
        thinkingOptionId: "high",
        runtimeInfo: {
          provider: "claude",
          sessionId: "s1",
          model: "claude-sonnet-4",
          modeId: "default",
          thinkingOptionId: "high",
        },
      }),
    );
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");
  });

  it("coalesces rapid taps without snapping backwards and rolls back on error", async () => {
    const calls = setupSession();
    const toast = renderSheet();
    await nextPaint();

    const mediumStop = screen.getByTestId("agent-controls-thinking-medium");
    const maxStop = screen.getByTestId("agent-controls-thinking-max");

    fireEvent.click(mediumStop);
    fireEvent.click(screen.getByTestId("agent-controls-thinking-high"));
    fireEvent.click(maxStop);
    await nextPaint();

    expect(maxStop.getAttribute("aria-selected")).toBe("true");
    expect(calls.map((c) => c.value)).toEqual(["medium"]);

    await act(async () => {
      pushServerUpdate({
        thinkingOptionId: "medium",
        runtimeInfo: {
          provider: "claude",
          sessionId: "s1",
          model: "claude-sonnet-4",
          modeId: "default",
          thinkingOptionId: "medium",
        },
      });
      calls[0].gate.resolve(null);
      await Promise.resolve();
      await Promise.resolve();
    });
    await nextPaint();
    expect(maxStop.getAttribute("aria-selected")).toBe("true");
    expect(calls.map((c) => c.value)).toEqual(["medium", "max"]);

    await act(async () => {
      calls[1].gate.reject(new Error("Max effort unavailable"));
      await Promise.resolve();
    });
    await nextPaint();

    expect(mediumStop.getAttribute("aria-selected")).toBe("true");
    expect(maxStop.getAttribute("aria-selected")).toBe("false");
    expect(toast.error).toHaveBeenCalledWith("Max effort unavailable");
  });

  it("updates switch, pills, and mode optimistically through session-store", async () => {
    const calls = setupSession();
    renderSheet();
    await nextPaint();

    const fastSwitch = screen.getByRole("switch", { name: "Fast" });
    const flexPill = screen.getByTestId("agent-feature-service_tier-flex");
    const planRow = screen.getByTestId("mode-option-plan");

    fireEvent.click(fastSwitch);
    expect(fastSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(fastSwitch);
    expect(fastSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(flexPill);
    expect(flexPill.getAttribute("aria-selected")).toBe("true");
    fireEvent.click(planRow);
    expect(planRow.getAttribute("aria-checked")).toBe("true");

    // Unrelated update does not revert any field.
    act(() => pushServerUpdate({ lastUsage: { inputTokens: 3000, outputTokens: 800 } }));
    expect(fastSwitch.getAttribute("aria-checked")).toBe("false");
    expect(flexPill.getAttribute("aria-selected")).toBe("true");
    expect(planRow.getAttribute("aria-checked")).toBe("true");
    expect(calls.map((c) => [c.kind, c.value] as [string, ProviderOptions | string])).toEqual([
      ["options", { fast_mode: true }],
    ]);
  });

  it("completes a horizontal drag across stops during live usage ticks, accepts a tap after, and ignores vertical drags", async () => {
    const calls = setupSession();
    renderSheet();
    await nextPaint();

    const lowStop = screen.getByTestId("agent-controls-thinking-low");
    const highStop = screen.getByTestId("agent-controls-thinking-high");
    const mediumStop = screen.getByTestId("agent-controls-thinking-medium");
    const lowRect = lowStop.getBoundingClientRect();
    const highRect = highStop.getBoundingClientRect();
    const start = toViewportPoint(
      lowRect.left + lowRect.width / 2,
      lowRect.top + lowRect.height / 2,
    );
    const end = toViewportPoint(
      highRect.left + highRect.width / 2,
      highRect.top + highRect.height / 2,
    );
    const browserCdp = cdp();

    // Pointer-down alone (before horizontal intent wins) must not change the selection.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: start.x,
      y: start.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await nextPaint();
    expect(lowStop.getAttribute("aria-selected")).toBe("true");

    // Drag past activeOffsetX across stops while running-agent usage ticks arrive mid-drag.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: start.x + 24,
      y: start.y,
      button: "left",
      buttons: 1,
    });
    act(() => pushServerUpdate({ lastUsage: { inputTokens: 5000, outputTokens: 1200 } }));
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: end.x,
      y: end.y,
      button: "left",
      buttons: 1,
    });
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");

    // Release commits exactly one write ("high") and holds the selection without snapping back.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: end.x,
      y: end.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");
    expect(calls.map((c) => [c.kind, c.value])).toEqual([["thinking", "high"]]);

    // A vertical drag starting on the slider fails pan and sends no write.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: end.x,
      y: end.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: end.x,
      y: end.y + 24,
      button: "left",
      buttons: 1,
    });
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: end.x,
      y: end.y + 24,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await nextPaint();
    expect(highStop.getAttribute("aria-selected")).toBe("true");
    expect(calls).toHaveLength(1);

    // A plain tap after the drag still selects immediately.
    const medRect = mediumStop.getBoundingClientRect();
    const med = toViewportPoint(medRect.left + medRect.width / 2, medRect.top + medRect.height / 2);
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: med.x,
      y: med.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: med.x,
      y: med.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await nextPaint();
    expect(mediumStop.getAttribute("aria-selected")).toBe("true");
    expect(highStop.getAttribute("aria-selected")).toBe("false");
  });

  it("scrolls an overflowing pills row horizontally inside the sheet and selects a clipped option while keeping vertical sheet scroll", async () => {
    const calls = setupSession();
    const sevenChoices = [
      { value: "default", label: "Option One" },
      { value: "opt-2", label: "Option Two" },
      { value: "opt-3", label: "Option Three" },
      { value: "opt-4", label: "Option Four" },
      { value: "opt-5", label: "Option Five" },
      { value: "opt-6", label: "Option Six" },
      { value: "opt-7", label: "Option Seven" },
    ];
    pushServerUpdate({
      controls: [
        CONTROLS[0],
        {
          type: "select",
          key: "service_tier",
          label: "Speed",
          defaultValue: "default",
          choices: sevenChoices,
        },
      ],
    });
    renderSheet(240);

    const track = await screen.findByTestId("agent-feature-service_tier");
    const lastPill = screen.getByTestId("agent-feature-service_tier-opt-7");
    await nextPaint();

    const horizontalScroller = track.parentElement?.parentElement;
    expect(horizontalScroller).toBeTruthy();
    if (!horizontalScroller) throw new Error("Missing horizontal scroller around pills control");

    const scrollerRect = horizontalScroller.getBoundingClientRect();
    const pillsCenter = toViewportPoint(
      scrollerRect.left + scrollerRect.width / 2,
      scrollerRect.top + scrollerRect.height / 2,
    );
    const browserCdp = cdp();

    // Wheel horizontally over the pills row to reveal the clipped trailing option and select it.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: pillsCenter.x,
      y: pillsCenter.y,
      deltaX: horizontalScroller.scrollWidth,
      deltaY: 0,
    });
    await nextPaint();
    await nextPaint();
    await expect.poll(() => horizontalScroller.scrollLeft).toBeGreaterThan(0);
    await expect
      .poll(() => {
        const pillRect = lastPill.getBoundingClientRect();
        const viewRect = horizontalScroller.getBoundingClientRect();
        return pillRect.right <= viewRect.right + 2 && pillRect.left >= viewRect.left - 2;
      })
      .toBe(true);

    await page.getByTestId("agent-feature-service_tier-opt-7").click();
    expect(calls.map((call) => [call.kind, call.value])).toEqual([
      ["options", { service_tier: "opt-7" }],
    ]);

    // Vertical wheel input over the pills row scrolls the outer sheet.
    const sheetScroller = screen.getByTestId("agent-controls-settings-list");
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: pillsCenter.x,
      y: pillsCenter.y,
      deltaX: 0,
      deltaY: 160,
    });
    await nextPaint();
    await nextPaint();
    expect(sheetScroller.scrollTop).toBeGreaterThan(0);
  });

  it("renders cached OpenCode Plan/Build mode, controls, model/thinking, and rewind capabilities before live sync arrives", async () => {
    const databaseName = `replica-opencode-frame1-${crypto.randomUUID()}`;
    const openCache = () => {
      const store = createIndexedDbReplicaRowStore({ databaseName, schemaVersion: 1 });
      const cache = new ReplicaCache(store, { clearLegacyCache: async () => undefined });
      cache.setHosts([SERVER_ID]);
      return cache;
    };

    const cachedAgent: Agent = {
      ...createAgent(),
      provider: "opencode",
      status: "idle",
      turn: { phase: "idle", cancellationRequestId: null },
      currentModeId: "plan",
      availableModes: [
        { id: "plan", label: "Plan" },
        { id: "build", label: "Build" },
      ],
      capabilities: {
        ...createAgent().capabilities,
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
      },
      model: "anthropic/claude-sonnet-4-5",
      thinkingOptionId: "high",
      runtimeInfo: {
        provider: "opencode",
        sessionId: "opencode-sess-1",
        model: "anthropic/claude-sonnet-4-5",
        modeId: "plan",
        thinkingOptionId: "high",
      },
      options: { fast_mode: true, service_tier: "fast" },
      controls: CONTROLS,
    };

    const writer = openCache();
    writer.replaceDirectoryBaseline(SERVER_ID, {
      agents: new Map([[AGENT_ID, cachedAgent]]),
      workspaces: new Map(),
      projects: new Map(),
      checkpoint: { agents: { generation: "g", afterSeq: 1 } },
    });
    await writer.flush();

    // Simulate an app restart with live sync delayed (client is null, no live directory response).
    const reader = openCache();
    const directory = new DirectorySync(
      SERVER_ID,
      {
        markAgentLoading: () => undefined,
        markAgentReady: () => undefined,
        markAgentError: () => undefined,
      },
      reader,
    );
    try {
      useSessionStore.getState().initializeSession(SERVER_ID, null, 1);
      await directory.restoreCachedDirectory();

      renderSheet();
      await nextPaint();

      const planRow = screen.getByTestId("mode-option-plan");
      const buildRow = screen.getByTestId("mode-option-build");
      const fastSwitch = screen.getByRole("switch", { name: "Fast" });
      const fastPill = screen.getByTestId("agent-feature-service_tier-fast");
      const highStop = screen.getByTestId("agent-controls-thinking-high");

      expect(planRow.getAttribute("aria-checked")).toBe("true");
      expect(buildRow.getAttribute("aria-checked")).toBe("false");
      expect(fastSwitch.getAttribute("aria-checked")).toBe("true");
      expect(fastPill.getAttribute("aria-selected")).toBe("true");
      expect(highStop.getAttribute("aria-selected")).toBe("true");

      const hydrated = useSessionStore.getState().sessions[SERVER_ID]?.agents.get(AGENT_ID);
      expect(hydrated?.model).toBe("anthropic/claude-sonnet-4-5");
      expect(hydrated?.runtimeInfo).toEqual(cachedAgent.runtimeInfo);
      expect(hydrated?.capabilities).toMatchObject({
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
      });
    } finally {
      directory.dispose();
    }
  });
});
