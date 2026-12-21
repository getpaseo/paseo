import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { CoreActionsProvider } from "@/core-actions";
import { i18n } from "@/i18n/i18next";
import {
  TabStrip,
  type TabStripItem,
  type TabStripProps,
} from "@/screens/workspace/tabs/tab-strip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOOP = () => {};
const NO_MEASUREMENTS: TabStripProps["measurements"] = { read: () => new Map(), record: NOOP };
const NO_MENU = () => null;
// The strip reads no data; the shortcut hints on its buttons need the app keybindings.
const queryClient = new QueryClient();

function EmptyIcon() {
  return null;
}

function item(id: string, activeId: string): TabStripItem {
  return {
    tab: { key: id, tabId: id, kind: "new_tab", target: { kind: "new_tab" } },
    presentation: {
      key: id,
      kind: "new_tab",
      label: `Tab ${id}`,
      subtitle: "",
      tooltip: `Tab ${id}`,
      modified: false,
      showCloseButton: true,
      titleState: "ready",
      icon: EmptyIcon,
      statusBucket: null,
    },
    name: `Tab ${id}`,
    isActive: id === activeId,
    isClosing: false,
  };
}

const container = document.createElement("div");
container.style.width = "600px";
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  await act(async () => root.render(null));
});

async function renderStrip(ids: string[], overrides: Partial<TabStripProps> = {}) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <CoreActionsProvider>
            <PortalProvider>
              <TabStrip
                tabs={ids.map((id) => item(id, "c"))}
                measurements={NO_MEASUREMENTS}
                availableWidth={600}
                onSelect={NOOP}
                onClose={NOOP}
                onReorder={NOOP}
                renderMenu={NO_MENU}
                renderNewTabMenu={NO_MENU}
                focusModeEnabled={false}
                onExitFocusMode={NOOP}
                {...overrides}
              />
            </PortalProvider>
          </CoreActionsProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
  await expect.element(page.getByTestId(`workspace-tab-${ids[0]}`)).toBeVisible();
}

const chip = (id: string) => page.getByTestId(`workspace-tab-${id}`);
const closeButton = (id: string) => page.getByTestId(`workspace-new-tab-close-${id}`);
/** Whether the close button is drawn and takes the pointer; it stays mounted while hidden. */
function isCloseShown(id: string): boolean {
  const button = closeButton(id).element();
  const { x, y, width, height } = button.getBoundingClientRect();
  return (
    button.checkVisibility({ opacityProperty: true }) &&
    button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
  );
}

const INITIAL_BURST_IDS = Array.from({ length: 26 }, (_, i) => `t${i}`);
const BURST_SEED = new Map(INITIAL_BURST_IDS.map((id) => [id, { label: `Tab ${id}`, width: 64 }]));
const BURST_MEASUREMENTS: TabStripProps["measurements"] = {
  read: () => new Map(BURST_SEED),
  record: NOOP,
};

let burstUpdates = 0;
let burstNestedUpdates = 0;
const onBurstRender: React.ProfilerOnRenderCallback = (_id, phase) => {
  if (phase === "update") burstUpdates += 1;
  if (phase === "nested-update") burstNestedUpdates += 1;
};

describe("TabStrip", () => {
  it("draws the tabs it is given and reports selection and close by tab id", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    await renderStrip(["a", "b", "c"], { onSelect, onClose });

    await expect.element(chip("b")).toHaveTextContent("Tab b");
    await expect.element(chip("b")).toHaveAttribute("aria-selected", "false");
    await expect.element(chip("c")).toHaveAttribute("aria-selected", "true");

    await chip("b").click();
    expect(onSelect.mock.calls).toEqual([["b"]]);

    await userEvent.hover(chip("a"));
    await closeButton("a").click();
    expect(onClose.mock.calls).toEqual([["a"]]);
    expect(onSelect.mock.calls).toEqual([["b"]]);
  });

  it("shows the close control of the hovered tab, including while the pointer is on it", async () => {
    await renderStrip(["a", "b", "c"]);
    await userEvent.hover(chip("a"));
    await expect.poll(() => isCloseShown("a")).toBe(true);
    expect(isCloseShown("b")).toBe(false);

    await userEvent.hover(closeButton("a"));
    await expect.poll(() => isCloseShown("a")).toBe(true);

    await userEvent.hover(chip("b"));
    await expect.poll(() => isCloseShown("b")).toBe(true);
    expect(isCloseShown("a")).toBe(false);
  });

  it("does not accumulate React nested updates across a burst of 25 tab removals", async () => {
    const initialIds = INITIAL_BURST_IDS;
    burstUpdates = 0;
    burstNestedUpdates = 0;

    const createBurstStore = <T,>(initial: T) => {
      let value = initial;
      const listeners = new Set<() => void>();
      return {
        get: () => value,
        set: (next: T) => {
          value = next;
          listeners.forEach((listener) => listener());
        },
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    };

    const incomingStore = createBurstStore(0);
    const layoutStore = createBurstStore(initialIds);
    const effectStore = createBurstStore(0);

    function BurstHarness() {
      const incoming = useSyncExternalStore(incomingStore.subscribe, incomingStore.get);
      const ids = useSyncExternalStore(layoutStore.subscribe, layoutStore.get);
      const effectTick = useSyncExternalStore(effectStore.subscribe, effectStore.get);

      // Mirrors useReconcileWorkspaceTabs writing to useWorkspaceLayoutStore in useLayoutEffect.
      useLayoutEffect(() => {
        if (incoming === 0) return;
        layoutStore.set(initialIds.slice(incoming));
      }, [incoming]);

      // Mirrors CommandCenterWorkspaceActions / ChangesSurface emitting SyncLane in useEffect
      // when the reconciled layout/tabs change (Commit 2, not Commit 1).
      useEffect(() => {
        if (ids.length === initialIds.length) return;
        effectStore.set(initialIds.length - ids.length);
      }, [ids]);

      // Fresh tabs array identity on every render (matching WorkspaceTabs items useMemo).
      const tabs = ids.map((id) => item(id, ids[ids.length - 1] ?? ""));
      return (
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <CoreActionsProvider>
              <PortalProvider>
                <div data-effect-tick={effectTick}>
                  <TabStrip
                    tabs={tabs}
                    measurements={BURST_MEASUREMENTS}
                    availableWidth={600}
                    onSelect={NOOP}
                    onClose={NOOP}
                    onReorder={NOOP}
                    renderMenu={NO_MENU}
                    renderNewTabMenu={NO_MENU}
                    focusModeEnabled={false}
                    onExitFocusMode={NOOP}
                  />
                </div>
              </PortalProvider>
            </CoreActionsProvider>
          </I18nextProvider>
        </QueryClientProvider>
      );
    }

    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    await act(async () => {
      root.render(
        <React.Profiler id="strip" onRender={onBurstRender}>
          <BurstHarness />
        </React.Profiler>,
      );
    });

    const errors: unknown[] = [];
    const onWindowError = (event: ErrorEvent) => {
      errors.push(event.error ?? event.message);
    };
    window.addEventListener("error", onWindowError);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      for (let tick = 1; tick <= 25; tick += 1) {
        await new Promise<void>((resolve) => {
          queueMicrotask(() => {
            try {
              incomingStore.set(tick);
            } catch (error) {
              errors.push(error);
            }
            resolve();
          });
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
      window.removeEventListener("error", onWindowError);
    }

    expect(errors).toEqual([]);
    expect(burstUpdates).toBeGreaterThan(0);
    expect(burstNestedUpdates).toBeGreaterThan(0);
    expect(layoutStore.get()).toEqual(["t25"]);
  });
});
