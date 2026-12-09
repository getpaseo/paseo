import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { usePanelStore } from "@/stores/panel-store";
import { MobilePanelsProvider, useIsMobilePanelActive, useSettledMobilePanel } from "./provider";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("renders a panel subscriber only when that panel settles or stops being settled", async () => {
  const initial = usePanelStore.getState();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const explorerStates: boolean[] = [];

  function ExplorerSubscriber() {
    explorerStates.push(useIsMobilePanelActive("file-explorer"));
    return null;
  }

  function AgentSubscriber() {
    const active = useIsMobilePanelActive("agent");
    return <span>{active ? "Agent settled" : "Agent covered"}</span>;
  }

  async function showPanel(target: "agent" | "agent-list" | "file-explorer") {
    await act(async () => {
      usePanelStore.setState((state) => ({
        mobilePanel: { target, revision: state.mobilePanel.revision + 1 },
      }));
    });
  }

  try {
    await showPanel("agent-list");
    await act(async () => {
      root.render(
        <MobilePanelsProvider>
          <ExplorerSubscriber />
          <AgentSubscriber />
        </MobilePanelsProvider>,
      );
    });

    await showPanel("agent");
    expect(host.textContent).toBe("Agent covered");
    await expect.poll(() => host.textContent).toBe("Agent settled");
    expect(explorerStates).toEqual([false]);

    await showPanel("file-explorer");
    expect(explorerStates).toEqual([false]);
    await expect.poll(() => explorerStates).toEqual([false, true]);
    await showPanel("agent");
    await expect.poll(() => explorerStates).toEqual([false, true, false]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    usePanelStore.setState(initial, true);
  }
});

it("publishes the latest settled target and revision, including mid-slide reversals", async () => {
  const initial = usePanelStore.getState();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  function SettledSubscriber() {
    const settled = useSettledMobilePanel();
    return <span>{`${settled.target}:${settled.revision}`}</span>;
  }

  async function showPanel(target: "agent" | "agent-list" | "file-explorer") {
    await act(async () => {
      usePanelStore.setState((state) => ({
        mobilePanel: { target, revision: state.mobilePanel.revision + 1 },
      }));
    });
  }

  try {
    await showPanel("agent-list");
    const listRevision = usePanelStore.getState().mobilePanel.revision;
    await act(async () => {
      root.render(
        <MobilePanelsProvider>
          <SettledSubscriber />
        </MobilePanelsProvider>,
      );
    });

    expect(host.textContent).toBe(`agent-list:${listRevision}`);

    await showPanel("agent");
    // Reverse back to agent-list before the 220ms slide to agent settles.
    await showPanel("agent-list");
    const reversalRevision = usePanelStore.getState().mobilePanel.revision;

    await expect.poll(() => host.textContent).toBe(`agent-list:${reversalRevision}`);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    usePanelStore.setState(initial, true);
  }
});
