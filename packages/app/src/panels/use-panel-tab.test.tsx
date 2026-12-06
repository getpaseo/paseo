/**
 * @vitest-environment jsdom
 */
import { act } from "@testing-library/react";
import React from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PluginTab } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PaneProvider, type PaneContextValue } from "@/panels/pane-context";
import { usePanelTab } from "@/panels/panel-instance-attributes";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const noop = () => {};

function buildPaneContext(overrides: Partial<PaneContextValue>): PaneContextValue {
  return {
    serverId: "server",
    workspaceId: "workspace",
    host: "main",
    tabId: "tab",
    target: { kind: "draft", draftId: "draft" },
    openTab: noop,
    openPreferredTarget: noop,
    closeCurrentTab: noop,
    retargetCurrentTab: noop,
    setCurrentTabState: noop,
    openFileInWorkspace: noop,
    openImportSheet: noop,
    ...overrides,
  };
}

let root: Root | null = null;
const container = document.createElement("div");

function renderTabs(): { tabs: PluginTab[]; rerender: (context: PaneContextValue) => void } {
  const tabs: PluginTab[] = [];
  function Probe() {
    tabs.push(usePanelTab());
    return null;
  }
  root = createRoot(container);
  return {
    tabs,
    rerender(context) {
      act(() => {
        root?.render(
          <PaneProvider value={context}>
            <Probe />
          </PaneProvider>,
        );
      });
    },
  };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

describe("usePanelTab", () => {
  it("keeps the same tab object across renders while state and tab id are unchanged", () => {
    const { tabs, rerender } = renderTabs();
    const state = { page: 1 };
    rerender(buildPaneContext({ state }));
    const first = tabs.at(-1);
    rerender(buildPaneContext({ state }));
    expect(tabs.at(-1)).toBe(first);
  });

  it("changes tab when state changes and keeps setTitle, setModified, and setState identical", () => {
    const { tabs, rerender } = renderTabs();
    rerender(buildPaneContext({ state: { page: 1 }, setCurrentTabState: () => {} }));
    const before = tabs.at(-1);
    // A host may hand over a new write function every render; the tab must not expose that churn.
    rerender(buildPaneContext({ state: { page: 2 }, setCurrentTabState: () => {} }));
    const after = tabs.at(-1);

    expect(after).not.toBe(before);
    expect(after?.state).toEqual({ page: 2 });
    expect(after?.setTitle).toBe(before?.setTitle);
    expect(after?.setModified).toBe(before?.setModified);
    expect(after?.setState).toBe(before?.setState);
  });

  it("routes setState to the host's latest write function", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { tabs, rerender } = renderTabs();
    rerender(buildPaneContext({ setCurrentTabState: first }));
    const setState = tabs.at(-1)?.setState;
    rerender(buildPaneContext({ setCurrentTabState: second }));

    setState?.({ page: 3 });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ page: 3 });
  });
});
