import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { it, expect } from "vitest";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { createWebStreamStrategy } from "./strategy-web";
import type { StreamRenderInput, StreamViewportHandle } from "./strategy";
import type { StreamItem } from "@/types/stream";
import { DEFAULT_CONTENT_MAX_WIDTH } from "@/styles/theme";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it.each([false, true])(
  "keeps the reading row across hidden virtualization (compact %s)",
  async (isMobileBreakpoint) => {
    const host = document.createElement("div");
    host.style.cssText = "display:flex;flex-direction:column;width:500px;height:600px";
    document.body.appendChild(host);
    const root = createRoot(host);
    const history = Array.from({ length: 400 }, (_, i) => ({
      kind: "user_message" as const,
      id: "message-" + i,
      text: String(100 + (i % 4) * 150),
      timestamp: new Date(0),
    }));
    const styles = new Map(history.map((item) => [item.id, { height: Number(item.text) }]));
    const renderRow = (item: StreamItem) => <div style={styles.get(item.id)} />;
    const strategy = createWebStreamStrategy({ isMobileBreakpoint });
    const viewportRef = React.createRef<StreamViewportHandle>();
    const settle = async () => {
      await act(async () => {
        for (let i = 0; i < 6; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
      });
    };
    const input: Omit<StreamRenderInput, "segments"> = {
      agentId: "agent",
      boundary: {
        hasVirtualizedHistory: true,
        hasMountedHistory: true,
        hasLiveHead: false,
      },
      renderers: {
        renderHistoryVirtualizedRow: renderRow,
        renderHistoryMountedRow: renderRow,
        renderLiveHeadRow: renderRow,
        renderLiveAuxiliary: () => null,
      },
      listEmptyComponent: null,
      viewportRef,
      routeBottomAnchorRequest: null,
      isAuthoritativeHistoryReady: true,
      onNearBottomChange: () => {},
      onNearHistoryStart: async () => true,
      isLoadingOlderHistory: false,
      hasOlderHistory: false,
      olderHistoryProgressKey: null,
      scrollEnabled: true,
      listStyle: null,
      baseListContentContainerStyle: null,
      forwardListContentContainerStyle: null,
      contentMaxWidth: DEFAULT_CONTENT_MAX_WIDTH,
    };

    const render = async (active: boolean, split: number) => {
      host.style.display = active ? "flex" : "none";
      const segments = {
        historyVirtualized: history.slice(0, split),
        historyMounted: history.slice(split),
        liveHead: [],
      };
      act(() =>
        root.render(
          <RetainedPanelActivity active={active}>
            {strategy.render({ ...input, segments })}
          </RetainedPanelActivity>,
        ),
      );
      await settle();
    };
    try {
      await render(true, 340);
      const viewport = host.querySelector<HTMLElement>('[data-testid="agent-chat-scroll"]')!;
      const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      const up = () =>
        act(() => {
          viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -300 }));
          viewport.scrollTop -= 300;
          viewport.dispatchEvent(new Event("scroll"));
        });
      up();
      await settle();
      expect(distance()).toBe(300);
      await render(false, 340);
      await render(false, 380);
      await render(true, 380);
      expect(distance()).toBe(300);
      up();
      await settle();
      expect(distance()).toBe(600);
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  },
);
