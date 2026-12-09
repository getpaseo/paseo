import React, { useCallback, useMemo } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cdp } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type {
  AgentOptionControl,
  AgentProviderNotice,
  ProviderOptions,
} from "@getpaseo/protocol/agent-types";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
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

describe("live agent settings sheet (browser geometry & races)", () => {
  it("holds the slider thumb at exact pixel coordinates across in-flight ticks and late sync", async () => {
    const calls = setupSession();
    renderSheet();
    await nextPaint();

    const slider = screen.getByTestId("agent-controls-thinking");
    const thumb = screen.getByTestId("agent-controls-thinking-thumb");
    const initialLeft = Math.round(thumb.getBoundingClientRect().left);

    fireEvent.click(screen.getByTestId("agent-controls-thinking-high"));
    await nextPaint();
    const targetLeft = Math.round(thumb.getBoundingClientRect().left);
    expect(targetLeft).toBeGreaterThan(initialLeft);
    expect(getComputedStyle(slider).opacity).toBe("1");

    // Running agent emits unrelated usage tick with old thinkingOptionId ("low").
    act(() => pushServerUpdate({ lastUsage: { inputTokens: 2000, outputTokens: 500 } }));
    await nextPaint();
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(targetLeft);

    // RPC resolves before confirming agent_update arrives (old daemon timing).
    await act(async () => {
      calls[0].gate.resolve(null);
      await Promise.resolve();
    });
    await nextPaint();
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(targetLeft);

    // Confirming agent_update lands -> exact same pixel.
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
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(targetLeft);
  });

  it("coalesces rapid taps without snapping backwards and rolls back on error", async () => {
    const calls = setupSession();
    const toast = renderSheet();
    await nextPaint();

    const thumb = screen.getByTestId("agent-controls-thinking-thumb");
    const lowLeft = Math.round(thumb.getBoundingClientRect().left);

    fireEvent.click(screen.getByTestId("agent-controls-thinking-medium"));
    fireEvent.click(screen.getByTestId("agent-controls-thinking-high"));
    fireEvent.click(screen.getByTestId("agent-controls-thinking-max"));
    await nextPaint();

    const maxLeft = Math.round(thumb.getBoundingClientRect().left);
    expect(maxLeft).toBeGreaterThan(lowLeft);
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
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(maxLeft);
    expect(calls.map((c) => c.value)).toEqual(["medium", "max"]);

    await act(async () => {
      calls[1].gate.reject(new Error("Max effort unavailable"));
      await Promise.resolve();
    });
    await nextPaint();

    const rolledBackLeft = Math.round(thumb.getBoundingClientRect().left);
    expect(rolledBackLeft).toBeGreaterThan(lowLeft);
    expect(rolledBackLeft).toBeLessThan(maxLeft);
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

    const thumb = screen.getByTestId("agent-controls-thinking-thumb");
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
    const initialLeft = Math.round(thumb.getBoundingClientRect().left);
    const browserCdp = cdp();

    // Pointer-down alone (before horizontal intent wins) must not jump the thumb.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: start.x,
      y: start.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await nextPaint();
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(initialLeft);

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
    const draggedLeft = Math.round(thumb.getBoundingClientRect().left);
    expect(draggedLeft).toBeGreaterThan(initialLeft);

    // Release commits exactly one write ("high") and holds the thumb position without snapping back.
    await browserCdp.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: end.x,
      y: end.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
    await nextPaint();
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(draggedLeft);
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
    expect(Math.round(thumb.getBoundingClientRect().left)).toBe(draggedLeft);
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
    const mediumLeft = Math.round(thumb.getBoundingClientRect().left);
    expect(mediumLeft).toBeGreaterThan(initialLeft);
    expect(mediumLeft).toBeLessThan(draggedLeft);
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
    const firstPill = screen.getByTestId("agent-feature-service_tier-default");
    const lastPill = screen.getByTestId("agent-feature-service_tier-opt-7");
    await nextPaint();

    // All seven pills sit on one horizontal line inside the recessed track.
    expect(Math.round(firstPill.getBoundingClientRect().top)).toBe(
      Math.round(lastPill.getBoundingClientRect().top),
    );

    const horizontalScroller = track.parentElement?.parentElement;
    expect(horizontalScroller).toBeTruthy();
    if (!horizontalScroller) throw new Error("Missing horizontal scroller around pills control");
    expect(horizontalScroller.scrollWidth).toBeGreaterThan(horizontalScroller.clientWidth);
    expect(lastPill.getBoundingClientRect().right).toBeGreaterThan(
      horizontalScroller.getBoundingClientRect().right,
    );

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
    expect(horizontalScroller.scrollLeft).toBeGreaterThan(0);
    expect(lastPill.getBoundingClientRect().right).toBeLessThanOrEqual(
      horizontalScroller.getBoundingClientRect().right + 2,
    );

    fireEvent.click(lastPill);
    expect(calls.map((call) => [call.kind, call.value])).toEqual([
      ["options", { service_tier: "opt-7" }],
    ]);

    // Vertical wheel input over the pills row scrolls the outer sheet to reveal controls below it.
    const sheetScroller = screen.getByTestId("agent-controls-settings-list");
    expect(sheetScroller.scrollHeight).toBeGreaterThan(sheetScroller.clientHeight);
    const modeCard = screen.getByTestId("mode-control");
    const modeTopBefore = modeCard.getBoundingClientRect().top;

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
    expect(modeCard.getBoundingClientRect().top).toBeLessThan(modeTopBefore);
  });

  it("styles compact mode rows by isUnattended rather than colorTier", async () => {
    setupSession();
    pushServerUpdate({
      currentModeId: "default",
      availableModes: [
        { id: "default", label: "Default", colorTier: "safe" },
        { id: "auto", label: "Auto", colorTier: "dangerous", isUnattended: false },
        { id: "full-access", label: "Full access", colorTier: "moderate", isUnattended: true },
      ],
    });
    renderSheet();

    const defaultRow = await screen.findByTestId("mode-option-default");
    const autoRow = screen.getByTestId("mode-option-auto");
    const fullAccessRow = screen.getByTestId("mode-option-full-access");
    await nextPaint();

    const labelColor = (row: HTMLElement) => {
      const label = Array.from(row.querySelectorAll<HTMLElement>("*")).find(
        (el) => el.children.length === 0 && el.textContent?.trim().length,
      );
      if (!label) throw new Error(`Missing label element inside ${row.dataset.testid}`);
      return getComputedStyle(label).color;
    };

    expect(labelColor(autoRow)).toBe(labelColor(defaultRow));
    expect(labelColor(fullAccessRow)).not.toBe(labelColor(defaultRow));
  });
});
