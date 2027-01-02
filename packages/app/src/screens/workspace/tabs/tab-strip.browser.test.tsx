import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { WorkspaceTabDragScope } from "@/components/workspace-tab-drag-scope";
import { CoreActionsProvider } from "@/core-actions";
import { DragProvider } from "@/dnd";
import { holdTouch } from "@/dnd/testing";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { ensurePanelsRegistered } from "@/panels/register-panels";
import { TabStrip, type TabStripProps } from "@/screens/workspace/tabs/tab-strip";
import {
  createTestTabPresentationResolver,
  createTestTabStripItem,
  DEFAULT_TEST_TAB_STRIP_PROPS,
} from "@/screens/workspace/tabs/tab-strip-test-fixture";
import { FINE_POINTER_SOURCE, TOUCH_POINTER_SOURCE } from "@/test/toolbar-chrome";
import type { WorkspaceLayout } from "@/stores/workspace-layout-store";
import { workspaceRef } from "@/workspace/ref";
import type { WorkspaceTab } from "@/workspace-tabs/model";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
ensurePanelsRegistered();

// The strip reads no data; the shortcut hints on its buttons need the app keybindings.
const queryClient = new QueryClient();

const resolveTestPresentation = createTestTabPresentationResolver();

const container = document.createElement("div");
container.style.width = "600px";
document.body.appendChild(container);
const root = createRoot(container);
afterEach(async () => {
  container.style.width = "600px";
  await act(async () => root.render(null));
});

const NOOP = () => {};
const renderTestMenu: TabStripProps["renderMenu"] = (tab) => (
  <ContextMenuContent testID={`tab-menu-${tab.tabId}`}>
    <ContextMenuItem onSelect={NOOP}>Copy agent id</ContextMenuItem>
  </ContextMenuContent>
);

interface DragCallbacks {
  onReorderTabsInPane?: (paneId: string, tabIds: string[]) => void;
  onMoveTabToPane?: (tabId: string, paneId: string) => void;
  onSplitPane?: (input: {
    tabId: string;
    targetPaneId: string;
    position: "left" | "right" | "top" | "bottom";
  }) => void;
}

function makeLayout(paneId: string, ids: string[]): WorkspaceLayout {
  return {
    focusedPaneId: paneId,
    root: {
      kind: "pane",
      pane: { id: paneId, tabIds: ids, focusedTabId: ids[0] ?? null },
    },
  };
}

function makeUiTabs(ids: string[]): WorkspaceTab[] {
  return ids.map((id) => ({ tabId: id, target: { kind: "new_tab" }, createdAt: 0 }));
}

async function renderStrip(
  ids: string[],
  overrides: Partial<TabStripProps> = {},
  drag?: DragCallbacks,
  pointerSource: PointerCapabilitiesSource = FINE_POINTER_SOURCE,
) {
  const width = overrides.availableWidth ?? 600;
  const paneId = overrides.paneId;
  container.style.width = `${width}px`;
  const strip = (
    <TabStrip
      {...DEFAULT_TEST_TAB_STRIP_PROPS}
      tabs={ids.map((id) => createTestTabStripItem(id, id === "c"))}
      resolvePresentation={resolveTestPresentation}
      availableWidth={width}
      {...overrides}
    />
  );

  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <PointerCapabilitiesProvider value={pointerSource}>
            <CoreActionsProvider>
              <PortalProvider>
                <DragProvider>
                  {paneId ? (
                    <WorkspaceTabDragScope
                      layout={makeLayout(paneId, ids)}
                      explorerSidebarPaneId={null}
                      allowCrossPane
                      workspace={workspaceRef("server-a", "workspace-a")}
                      uiTabs={makeUiTabs(ids)}
                      onMoveTabToPane={drag?.onMoveTabToPane ?? NOOP}
                      onReorderTabsInPane={drag?.onReorderTabsInPane ?? NOOP}
                      onSplitPane={drag?.onSplitPane ?? NOOP}
                    >
                      {strip}
                    </WorkspaceTabDragScope>
                  ) : (
                    strip
                  )}
                </DragProvider>
              </PortalProvider>
            </CoreActionsProvider>
          </PointerCapabilitiesProvider>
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

const closeScrim = (id: string) =>
  document.querySelector(`[data-testid="tab-trailing-scrim-${id}"]`);

function labelRect(id: string): { element: HTMLElement; rect: DOMRect } {
  const chipElement = chip(id).element() as HTMLElement;
  const walker = document.createTreeWalker(chipElement, NodeFilter.SHOW_TEXT);
  const textNode = walker.nextNode();
  if (!textNode || !textNode.parentElement) {
    throw new Error(`No label text node found in tab ${id}`);
  }
  const range = document.createRange();
  range.selectNodeContents(textNode);
  return { element: textNode.parentElement, rect: range.getBoundingClientRect() };
}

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

  it("renders only the affected tabs when the active tab changes in a shared drag scope", async () => {
    const ids = ["a", "b", "c"];
    const tabs = ids.map((id) => createTestTabStripItem(id, false).tab);
    const withActive = (activeId: string) =>
      tabs.map((tab) => ({ tab, isActive: tab.tabId === activeId, isClosing: false }));
    const rendered: string[] = [];
    const resolvePresentation: TabStripProps["resolvePresentation"] = (tab, render) => {
      rendered.push(tab.tabId);
      return resolveTestPresentation(tab, render);
    };
    const overrides = { paneId: "pane", resolvePresentation };
    await renderStrip(ids, { ...overrides, tabs: withActive("c") });

    rendered.length = 0;
    await renderStrip(ids, { ...overrides, tabs: withActive("b") });
    await expect.element(chip("b")).toHaveAttribute("aria-selected", "true");
    expect(rendered.sort()).toEqual(["b", "c"]);
  });

  it("caps long titles at 160px, shrinks mixed titles within a fitting pane, and scrolls below the minimum fit boundary", async () => {
    const resolvePresentation = createTestTabPresentationResolver({
      short: "Hi",
      longA: "Performance Lead workspace switching blank frame investigation",
      longB: "Security Lead workspace audit and verification notes",
    });
    const ids = ["short", "longA", "longB"];
    const row = () => page.getByTestId("workspace-tabs-row").element();
    const scroll = () => page.getByTestId("workspace-tabs-scroll").element();
    const addButton = () => page.getByTestId("workspace-new-tab-button").element();

    // 1. Wide pane: short chip stays near its natural width (>= 64, < 160), long chips cap at 160,
    // and the inline add button fits inside the row with zero horizontal overflow.
    await renderStrip(ids, { resolvePresentation, availableWidth: 600 });
    const wideShort = chip("short").element().getBoundingClientRect().width;
    const wideLongA = chip("longA").element().getBoundingClientRect().width;
    const wideLongB = chip("longB").element().getBoundingClientRect().width;
    expect(wideShort).toBeGreaterThanOrEqual(63.5);
    expect(wideShort).toBeLessThan(120);
    expect(wideLongA).toBeLessThanOrEqual(160.5);
    expect(wideLongA).toBeGreaterThanOrEqual(155);
    expect(wideLongB).toBeLessThanOrEqual(160.5);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);

    // 2. Tight fitting pane (3 tabs >= 64px each + gaps + inline add): long chips shrink
    // proportionally while staying >= 64px, and the inline add button stays inside the row.
    await renderStrip(ids, { resolvePresentation, availableWidth: 320 });
    const tightShort = chip("short").element().getBoundingClientRect().width;
    const tightLongA = chip("longA").element().getBoundingClientRect().width;
    const tightLongB = chip("longB").element().getBoundingClientRect().width;
    expect(tightShort).toBeGreaterThanOrEqual(63.5);
    expect(tightLongA).toBeGreaterThanOrEqual(63.5);
    expect(tightLongA).toBeLessThan(150);
    expect(tightLongB).toBeGreaterThanOrEqual(63.5);
    expect(tightLongB).toBeLessThan(150);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);

    // 3. Below minimum fit boundary (200px for 3 tabs): switches to horizontal scroll at natural
    // widths and keeps the add button reachable in the toolbar.
    await renderStrip(ids, { resolvePresentation, availableWidth: 200 });
    expect(scroll().scrollWidth).toBeGreaterThan(scroll().clientWidth);
    expect(chip("longA").element().getBoundingClientRect().width).toBeGreaterThanOrEqual(155);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    await expect.element(page.getByTestId("workspace-new-tab-button")).toBeVisible();
  });

  it("drops a dragged tab past its neighbor after resizing the rail", async () => {
    const ids = ["a", "b", "c"];
    const resolvePresentation = createTestTabPresentationResolver({
      a: "A long tab title to shrink",
      b: "Another long tab title to shrink",
    });
    const reorders: Array<{ paneId: string; tabIds: string[] }> = [];
    const render = (availableWidth: number) =>
      renderStrip(
        ids,
        { paneId: "pane", resolvePresentation, availableWidth },
        { onReorderTabsInPane: (paneId, tabIds) => reorders.push({ paneId, tabIds }) },
      );

    await render(800);
    const chipARect = chip("a").element().getBoundingClientRect();
    const pointerY = chipARect.top + chipARect.height / 2;
    const pointer = (target: EventTarget, type: string, x: number) =>
      act(() => {
        target.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerId: 1,
            pointerType: "mouse",
            button: 0,
            clientX: x,
            clientY: pointerY,
          }),
        );
      });

    pointer(chip("a").element(), "pointerdown", chipARect.left + 12);
    pointer(window, "pointermove", chipARect.left + 24);
    await expect.element(page.getByTestId("workspace-tab-drag-ghost")).toBeVisible();

    const left = () => chip("b").element().getBoundingClientRect().left;
    const before = left();
    await render(280);
    expect(left()).toBeLessThan(before);

    // Wait for the resized chip's layout update to propagate, then drop past b's midpoint.
    const bRect = chip("b").element().getBoundingClientRect();
    const dropX = bRect.left + bRect.width * 0.75;
    await expect
      .poll(() => {
        pointer(window, "pointermove", dropX);
        return (
          document.querySelector('[data-testid="workspace-tabs-scroll-insertion-indicator"]') !==
          null
        );
      })
      .toBe(true);
    pointer(window, "pointerup", dropX);
    expect(reorders).toEqual([{ paneId: "pane", tabIds: ["b", "a", "c"] }]);
  });

  describe("holding a tab with a finger", () => {
    const menu = () => page.getByTestId("tab-menu-a");
    const ghost = () => page.getByTestId("workspace-tab-drag-ghost");

    async function holdTabA() {
      const reorders: string[][] = [];
      await renderStrip(
        ["a", "b", "c"],
        { paneId: "pane", renderMenu: renderTestMenu },
        { onReorderTabsInPane: (_paneId, tabIds) => reorders.push(tabIds) },
        TOUCH_POINTER_SOURCE,
      );
      const finger = await holdTouch(chip("a").element(), 1);
      return { finger, reorders };
    }

    it("opens the tab menu when the finger stays still or trembles, and never lifts the tab", async () => {
      const { finger, reorders } = await holdTabA();
      finger.moveBy(1, 2);
      await expect.element(ghost()).not.toBeInTheDocument();
      finger.longPress();
      await expect.element(menu()).toBeVisible();

      finger.release();
      await expect.element(menu()).toBeVisible();
      expect(reorders).toEqual([]);
    });

    it("drags the tab when the finger moves before the menu opens, and keeps the menu closed", async () => {
      const { finger, reorders } = await holdTabA();
      const past = chip("b").element().getBoundingClientRect().width * 1.3;
      finger.moveBy(12, 0);
      await expect.element(ghost()).toBeVisible();
      finger.longPress();
      await expect.element(menu()).not.toBeInTheDocument();

      finger.moveBy(past, 0);
      finger.release();
      expect(reorders).toEqual([["b", "a", "c"]]);
    });

    it("closes the open menu and drags the tab once the finger moves on", async () => {
      const { finger, reorders } = await holdTabA();
      const past = chip("b").element().getBoundingClientRect().width * 1.3;
      finger.longPress();
      await expect.element(menu()).toBeVisible();

      finger.moveBy(12, 0);
      await expect.element(ghost()).not.toBeInTheDocument();
      finger.moveBy(31, 0);
      await expect.element(ghost()).toBeVisible();
      await expect.element(menu()).not.toBeInTheDocument();

      finger.moveBy(past, 0);
      finger.release();
      expect(reorders).toEqual([["b", "a", "c"]]);
    });
  });

  it("activates chip on Enter, closes from Close button on Enter/Space without lifting, and reorders on Space/Arrow/Enter/Escape", async () => {
    const reorders: Array<{ paneId: string; tabIds: string[] }> = [];
    const onSelect = vi.fn();
    const onClose = vi.fn();
    await renderStrip(
      ["a", "b", "c"],
      { paneId: "pane", availableWidth: 800, onSelect, onClose },
      { onReorderTabsInPane: (paneId, tabIds) => reorders.push({ paneId, tabIds }) },
    );

    // Focusing an unselected tab chip and pressing Enter activates it without lifting.
    act(() => (chip("b").element() as HTMLElement).focus());
    await userEvent.keyboard("[Enter]");
    expect(onSelect).toHaveBeenCalledWith("b");
    expect(
      document.querySelector('[data-testid="workspace-tabs-scroll-insertion-indicator"]'),
    ).toBeNull();

    // Focusing the tab Close button and pressing Enter or Space closes without lifting.
    const closeA = page.getByTestId("workspace-new-tab-close-a").element() as HTMLElement;
    act(() => closeA.focus());
    await userEvent.keyboard("[Enter]");
    await userEvent.keyboard("[Space]");
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledWith("a");
    expect(
      document.querySelector('[data-testid="workspace-tabs-scroll-insertion-indicator"]'),
    ).toBeNull();
    expect(reorders).toEqual([]);

    // Space on the tab chip lifts it; ArrowRight previews; Escape cancels without reordering.
    act(() => (chip("a").element() as HTMLElement).focus());
    await userEvent.keyboard("[Space]");
    await userEvent.keyboard("[ArrowRight]");
    await expect
      .poll(
        () =>
          document.querySelector('[data-testid="workspace-tabs-scroll-insertion-indicator"]') !==
          null,
      )
      .toBe(true);
    await userEvent.keyboard("[Escape]");
    expect(
      document.querySelector('[data-testid="workspace-tabs-scroll-insertion-indicator"]'),
    ).toBeNull();
    expect(reorders).toEqual([]);

    // Space -> ArrowRight -> Enter commits the reorder.
    await userEvent.keyboard("[Space]");
    await userEvent.keyboard("[ArrowRight]");
    await userEvent.keyboard("[Enter]");
    expect(reorders).toEqual([{ paneId: "pane", tabIds: ["b", "a", "c"] }]);
  });

  it("reserves space for the always-visible close button on touch so short labels do not clip or overlap", async () => {
    const labels: Record<string, string> = {
      zsh: "zsh",
      diff: "Diff",
      chat: "Chat",
      newTab: "New tab",
      modified: "Diff",
      long: "Performance Lead workspace switching blank frame investigation",
    };
    const ids = Object.keys(labels);
    const baseResolve = createTestTabPresentationResolver(labels);
    const resolvePresentation: TabStripProps["resolvePresentation"] = (tab, render) =>
      baseResolve(tab, (presentation, name) =>
        render({ ...presentation, modified: tab.tabId === "modified" }, name),
      );

    await renderStrip(
      ids,
      { resolvePresentation, availableWidth: 900 },
      undefined,
      TOUCH_POINTER_SOURCE,
    );

    for (const id of ids) {
      expect(isCloseShown(id)).toBe(true);
      const chipBox = chip(id).element().getBoundingClientRect();
      const closeBox = closeButton(id).element().getBoundingClientRect();
      const { element: labelEl, rect: textBox } = labelRect(id);

      // The close button stays inside its chip.
      expect(closeBox.left).toBeGreaterThanOrEqual(chipBox.left);
      expect(closeBox.right).toBeLessThanOrEqual(chipBox.right + 0.5);
      // The rendered label container never extends under the always-visible close button.
      expect(labelEl.getBoundingClientRect().right).toBeLessThanOrEqual(closeBox.left + 0.5);

      if (id === "modified") {
        const modifiedDot = page.getByTestId(`workspace-tab-modified-${id}`).element();
        expect(modifiedDot.getBoundingClientRect().right).toBeLessThanOrEqual(closeBox.left + 0.5);
      }

      if (id !== "long") {
        // Short labels fit completely without overlap or ellipsis truncation.
        expect(textBox.right).toBeLessThanOrEqual(closeBox.left + 0.5);
        expect(labelEl.scrollWidth).toBeLessThanOrEqual(labelEl.clientWidth + 0.5);
        expect(chipBox.width).toBeLessThan(160);
      } else {
        // Long labels still cap at 160px and truncate cleanly before the close button.
        expect(chipBox.width).toBeLessThanOrEqual(160.5);
        expect(labelEl.scrollWidth).toBeGreaterThan(labelEl.clientWidth);
      }

      // No scrim overlay should fade over the label when the close button has reserved space.
      expect(closeScrim(id)).toBeNull();
    }

    // Even in a tight split pane that caps tabs near the minimum width, text stops before close.
    await renderStrip(
      ["zsh", "diff", "chat", "newTab"],
      { resolvePresentation, availableWidth: 320 },
      undefined,
      TOUCH_POINTER_SOURCE,
    );
    for (const id of ["zsh", "diff", "chat", "newTab"]) {
      const chipBox = chip(id).element().getBoundingClientRect();
      const closeBox = closeButton(id).element().getBoundingClientRect();
      const { element: labelEl } = labelRect(id);
      expect(closeBox.right).toBeLessThanOrEqual(chipBox.right + 0.5);
      expect(labelEl.getBoundingClientRect().right).toBeLessThanOrEqual(closeBox.left + 0.5);
    }
  });

  it("keeps desktop pointer short tab sizing compact without permanently reserving close-button space", async () => {
    const labels: Record<string, string> = {
      zsh: "zsh",
      diff: "Diff",
    };
    const resolvePresentation = createTestTabPresentationResolver(labels);

    // Move any pointer left over from an earlier test away from the tab strip.
    await userEvent.hover(document.body, {
      position: { x: 800, y: 400 },
    });
    await renderStrip(
      ["zsh", "diff"],
      { resolvePresentation, availableWidth: 600 },
      undefined,
      FINE_POINTER_SOURCE,
    );

    expect(isCloseShown("zsh")).toBe(false);
    expect(isCloseShown("diff")).toBe(false);
    expect(getComputedStyle(chip("zsh").element()).paddingRight).toBe("8px");
    expect(getComputedStyle(chip("diff").element()).paddingRight).toBe("8px");

    await userEvent.hover(chip("zsh"));
    await expect.poll(() => isCloseShown("zsh")).toBe(true);
    expect(getComputedStyle(chip("zsh").element()).paddingRight).toBe("8px");
    expect(closeScrim("zsh")).not.toBeNull();
  });

  it("switches a crowded wide touch tab rail to horizontal scroll instead of crushing labels under the reserved close slot", async () => {
    const labels: Record<string, string> = {
      t1: "Project overview notes",
      t2: "onboarding-notes-and-checklist",
      t3: "Refactor",
      t4: "release",
      t5: "status-ring",
      t6: "Deploy audit",
      t7: "workspace-layout-review-notes",
      t8: "router-config",
      t9: "build-metrics",
      t10: "storage-audit-notes",
      t11: "export-script",
    };
    const ids = Object.keys(labels);
    const resolvePresentation = createTestTabPresentationResolver(labels);
    const row = () => page.getByTestId("workspace-tabs-row").element();
    const scroll = () => page.getByTestId("workspace-tabs-scroll").element();
    const addButton = () => page.getByTestId("workspace-new-tab-button").element();

    // 11 closable tabs in a 900px tablet/foldable rail: each chip reserves 26px on the right for
    // the always-visible close button (52px fixed chrome total), so squeezing all 11 into ~73px
    // chips would leave ~21px (~1 character) for every label. It must overflow into horizontal
    // scrolling so labels keep readable natural widths up to 160px.
    await renderStrip(
      ids,
      { resolvePresentation, availableWidth: 900 },
      undefined,
      TOUCH_POINTER_SOURCE,
    );

    expect(scroll().scrollWidth).toBeGreaterThan(scroll().clientWidth);
    expect(scroll().contains(addButton())).toBe(false);
    expect(addButton().getBoundingClientRect().right).toBeLessThanOrEqual(
      row().getBoundingClientRect().right + 1,
    );
    // Short-to-medium labels fit completely untruncated at their natural content width.
    for (const id of ["t3", "t4", "t5"]) {
      const { element: labelEl } = labelRect(id);
      expect(labelEl.scrollWidth).toBeLessThanOrEqual(labelEl.clientWidth + 0.5);
    }
    // Long labels expand up to the 160px cap instead of being crushed to ~1 character.
    for (const id of ["t1", "t2", "t7"]) {
      const chipBox = chip(id).element().getBoundingClientRect();
      const { element: labelEl } = labelRect(id);
      expect(chipBox.width).toBeGreaterThanOrEqual(155);
      expect(chipBox.width).toBeLessThanOrEqual(160.5);
      expect(labelEl.getBoundingClientRect().width).toBeGreaterThanOrEqual(95);
    }

    // With fewer tabs (6 tabs in 900px), equal share stays >= 112px so the rail still fits without
    // horizontal scrolling while short chips stay content-sized.
    const mixedLabels: Record<string, string> = {
      zsh: "zsh",
      diff: "Diff",
      a: "Project overview summary",
      b: "Release checklist and notes",
      c: "Router diagnostics report",
      d: "Storage migration verification",
    };
    await renderStrip(
      Object.keys(mixedLabels),
      {
        resolvePresentation: createTestTabPresentationResolver(mixedLabels),
        availableWidth: 900,
      },
      undefined,
      TOUCH_POINTER_SOURCE,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);
    expect(scroll().contains(addButton())).toBe(true);
    expect(chip("zsh").element().getBoundingClientRect().width).toBeLessThan(112);
    expect(labelRect("a").element.getBoundingClientRect().width).toBeGreaterThanOrEqual(60);

    // Desktop pointer keeps its existing 64px minimum fit boundary unchanged.
    await renderStrip(
      ids,
      { resolvePresentation, availableWidth: 900 },
      undefined,
      FINE_POINTER_SOURCE,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);
    expect(scroll().contains(addButton())).toBe(true);
  });

  it("keeps the 64px minimum fit boundary on touch when no tab in the rail shows a close button", async () => {
    const filesTab = {
      tab: {
        key: "files",
        tabId: "files",
        kind: "files" as const,
        target: { kind: "files" as const },
      },
      isActive: true,
      isClosing: false,
    };
    const changesTab = {
      tab: {
        key: "changes",
        tabId: "changes",
        kind: "changes_tree" as const,
        target: { kind: "changes_tree" as const },
      },
      isActive: false,
      isClosing: false,
    };
    const baseResolve = createTestTabPresentationResolver({
      files: "Files",
      changes: "Changes",
      closable: "Custom tab",
    });
    const resolvePresentation: TabStripProps["resolvePresentation"] = (tab, render) =>
      baseResolve(tab, (presentation, name) =>
        render(
          { ...presentation, showCloseButton: tab.kind !== "files" && tab.kind !== "changes_tree" },
          name,
        ),
      );
    const scroll = () => page.getByTestId("workspace-tabs-scroll").element();
    const addButton = () => page.getByTestId("workspace-new-tab-button").element();

    // 220px sidebar with 2 non-closable tabs (equal share ~82px): stays in fitting mode with the
    // inline add button inside the strip rather than switching to overflow scrolling.
    await renderStrip(
      ["files", "changes"],
      { tabs: [filesTab, changesTab], resolvePresentation, availableWidth: 220 },
      undefined,
      TOUCH_POINTER_SOURCE,
    );
    expect(scroll().scrollWidth).toBeLessThanOrEqual(scroll().clientWidth + 1);
    expect(scroll().contains(addButton())).toBe(true);

    // Adding one closable tab to a 320px sidebar (equal share ~88px < 112px) switches the rail
    // into overflow scrolling and moves the add button to the trailing toolbar.
    const closableTab = createTestTabStripItem("closable", false);
    await renderStrip(
      ["files", "changes", "closable"],
      { tabs: [filesTab, changesTab, closableTab], resolvePresentation, availableWidth: 320 },
      undefined,
      TOUCH_POINTER_SOURCE,
    );
    expect(scroll().contains(addButton())).toBe(false);
  });
});
