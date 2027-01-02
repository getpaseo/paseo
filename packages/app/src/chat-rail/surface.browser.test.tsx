import React, { act, Profiler, useMemo } from "react";
import { createRoot, type Root } from "react-dom/client";
import { View } from "react-native";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToastApi } from "@/components/toast-host";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { queryClient } from "@/data/query-client";
import {
  APP_SETTINGS_QUERY_KEY,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
} from "@/hooks/use-settings/storage";
import { useSessionStore } from "@/stores/session-store";
import { nextFrames, resizeTo } from "@/test/resize";
import type { ChatColumnRailSurfaceProps } from "./index";
import { ChatColumnRailSurface as WebChatColumnRailSurface } from "./index.web";
import { MeasuredChatColumnRailSurface } from "./measured-surface";
import {
  useChatColumnRailCssPadding,
  useChatColumnRailPadding,
  useChatOutlineRail,
} from "./rail-state";

const SERVER_ID = "measured-rail-server";

const OWN_PADDING = { padding: 12 };
const OWN_DOM_PADDING = { paddingLeft: 12, paddingRight: 12 };
const SILENT_TOAST: ToastApi = { show: () => () => undefined, copied() {}, error() {} };

let root: Root | null = null;
let pane: HTMLDivElement | null = null;

function LaneProbe() {
  const { enabled, inset } = useChatOutlineRail();
  const padding = useChatColumnRailPadding();
  const cssPadding = useChatColumnRailCssPadding();
  const domStyle = useMemo(() => ({ ...OWN_DOM_PADDING, ...cssPadding }), [cssPadding]);
  return (
    <>
      <View testID="lane-probe">
        {JSON.stringify({ enabled, inset, padding: padding ?? null })}
      </View>
      <View testID="lane-column" style={[OWN_PADDING, padding]} />
      <div data-testid="lane-element" data-keys={Object.keys(domStyle).join()} style={domStyle} />
    </>
  );
}

/** The left and right padding the browser actually gave a surface in the column. */
function columnPadding(testId = "lane-column"): string {
  const column = pane?.querySelector(`[data-testid="${testId}"]`);
  if (!column) return "";
  const { paddingLeft, paddingRight } = getComputedStyle(column);
  return `${paddingLeft} ${paddingRight}`;
}

function lane(): unknown {
  return JSON.parse(pane?.querySelector('[data-testid="lane-probe"]')?.textContent ?? "null");
}

const noopRender = () => {};

function mountPane(
  width: number,
  Surface: (props: ChatColumnRailSurfaceProps) => React.ReactNode = MeasuredChatColumnRailSurface,
  onCommit: () => void = noopRender,
): HTMLDivElement {
  const container = document.createElement("div");
  container.style.cssText = `display:flex;width:${width}px;height:400px`;
  document.body.appendChild(container);
  pane = container;
  root = createRoot(container);
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={SILENT_TOAST}>
          <Profiler id="chat-column-rail" onRender={onCommit}>
            <Surface serverId={SERVER_ID}>
              <LaneProbe />
            </Surface>
          </Profiler>
        </ToastApiProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}

function setAppSettings(overrides: Partial<AppSettings>): void {
  act(() => {
    queryClient.setQueryData<AppSettings>(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_APP_SETTINGS,
      ...overrides,
    });
  });
}

function connectHost(features: { agentTimelinePromptIndex: boolean }): void {
  act(() => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "host",
      version: "1.0.0",
      features,
    });
  });
}

beforeEach(() => {
  vi.stubGlobal("React", React);
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  act(() => root?.unmount());
  pane?.remove();
  root = null;
  pane = null;
  queryClient.removeQueries({ queryKey: APP_SETTINGS_QUERY_KEY });
  useSessionStore.getState().clearSession(SERVER_ID);
  vi.unstubAllGlobals();
});

describe("measured chat column rail", () => {
  it("reserves a balanced lane in a 1400px pane", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    mountPane(1400);

    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });
  });

  it("follows the pane across the 918px threshold", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    const container = mountPane(917);
    await expect.poll(lane).toEqual({ enabled: true, inset: 0, padding: null });

    container.style.width = "918px";
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 38 },
    });

    container.style.width = "600px";
    await expect.poll(lane).toEqual({ enabled: true, inset: 0, padding: null });
  });

  it("keeps the last real width while a retained tab is hidden at width 0", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    const container = mountPane(1400);
    await expect.poll(lane).toMatchObject({ inset: 44 });

    container.style.display = "none";
    // Give the layout observer its frames to report the hidden pane.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    expect(lane()).toMatchObject({ inset: 44, padding: { paddingLeft: 60, paddingRight: 60 } });

    container.style.display = "flex";
    container.style.width = "700px";
    await expect.poll(lane).toMatchObject({ inset: 0, padding: null });
  });

  it("reserves nothing on a host without the prompt index", async () => {
    connectHost({ agentTimelinePromptIndex: false });
    mountPane(1400);

    await expect.poll(lane).toEqual({ enabled: false, inset: 0, padding: null });
  });

  it("does not re-render when dragging width outside the slack band", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    let surfaceCommits = 0;
    const container = mountPane(1400, MeasuredChatColumnRailSurface, () => {
      surfaceCommits += 1;
    });
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });
    // Wait for initial async settings hydration and first layout pass to settle.
    await nextFrames();

    surfaceCommits = 0;
    for (const width of [1380, 1320, 1200, 1050]) {
      await resizeTo(container, width);
    }
    expect(surfaceCommits).toBe(0);
    expect(lane()).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });

    // Crossing below the 918px threshold updates once, then narrower drags stay idle.
    await resizeTo(container, 917);
    await expect.poll(lane).toEqual({ enabled: true, inset: 0, padding: null });
    surfaceCommits = 0;
    for (const width of [850, 720, 600]) {
      await resizeTo(container, width);
    }
    expect(surfaceCommits).toBe(0);
  });

  it("updates gutters immediately when contentWidth or chatOutlineEnabled changes without resizing", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    setAppSettings({ contentWidth: "default", chatOutlineEnabled: true });
    mountPane(1100);

    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });

    setAppSettings({ contentWidth: "wide", chatOutlineEnabled: true });
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 16 },
    });

    // Return to Default (60px right) before selecting Full so the 60 -> 16 transition proves Full took effect.
    setAppSettings({ contentWidth: "default", chatOutlineEnabled: true });
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });

    setAppSettings({ contentWidth: "full", chatOutlineEnabled: true });
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 16 },
    });

    setAppSettings({ contentWidth: "default", chatOutlineEnabled: true });
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });

    setAppSettings({ contentWidth: "default", chatOutlineEnabled: false });
    await expect.poll(lane).toEqual({
      enabled: false,
      inset: 0,
      padding: null,
    });

    setAppSettings({ contentWidth: "default", chatOutlineEnabled: true });
    await expect.poll(lane).toEqual({
      enabled: true,
      inset: 44,
      padding: { paddingLeft: 60, paddingRight: 60 },
    });
  });
});

describe.each([
  ["web", WebChatColumnRailSurface],
  ["measured", MeasuredChatColumnRailSurface],
])("%s chat column rail layout", (_name, Surface) => {
  it("overrides a surface's own padding only while the lane is reserved", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    const container = mountPane(1400, Surface);
    await expect.poll(columnPadding).toBe("60px 60px");

    container.style.width = "918px";
    await expect.poll(columnPadding).toBe("60px 38px");

    container.style.width = "917px";
    await expect.poll(columnPadding).toBe("12px 12px");
  });
});

describe("web chat column rail CSS padding", () => {
  it("is plain CSS a DOM element can spread into its own style", async () => {
    connectHost({ agentTimelinePromptIndex: true });
    mountPane(1400, WebChatColumnRailSurface);

    await expect.poll(() => columnPadding("lane-element")).toBe("60px 60px");
    const element = pane?.querySelector('[data-testid="lane-element"]');
    expect(element?.getAttribute("data-keys")).toBe("paddingLeft,paddingRight");
  });
});
