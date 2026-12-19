import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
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
    isActive: id === activeId,
    isClosing: false,
  };
}

const container = document.createElement("div");
container.style.width = "600px";
document.body.appendChild(container);
const root = createRoot(container);
// The browser keeps one real mouse across tests; this is where it waits, clear of the strip.
const restingPlace = document.createElement("div");
restingPlace.style.cssText = "position:fixed;right:0;bottom:0;width:40px;height:40px";
restingPlace.dataset.testid = "resting-place";
document.body.appendChild(restingPlace);

afterEach(async () => {
  await userEvent.hover(restingPlace);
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
/** The close control is always mounted; its overlay is what shows and hides it. */
const closeControlOpacity = (id: string) =>
  getComputedStyle(closeButton(id).element().parentElement!).opacity;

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
    await expect.poll(() => closeControlOpacity("a")).toBe("1");
    expect(closeControlOpacity("b")).toBe("0");

    await userEvent.hover(closeButton("a"));
    await expect.poll(() => closeControlOpacity("a")).toBe("1");

    await userEvent.hover(chip("b"));
    await expect.poll(() => closeControlOpacity("b")).toBe("1");
    expect(closeControlOpacity("a")).toBe("0");
  });

  it("gives the tab that moves under a still pointer the close control", async () => {
    await renderStrip(["a", "b", "c"]);
    const { x, y, width, height } = closeButton("a").element().getBoundingClientRect();
    const clientX = x + width / 2;
    const clientY = y + height / 2;
    // A real mouse move lets Chromium synthesize a second pointerover on layout.
    // Send only the events before the close to reproduce a missed boundary event.
    const pointer = { bubbles: true, pointerType: "mouse", clientX, clientY };
    await act(async () => {
      chip("a").element().dispatchEvent(new PointerEvent("pointerover", pointer));
      chip("a").element().dispatchEvent(new PointerEvent("pointermove", pointer));
    });
    await expect.poll(() => closeControlOpacity("a")).toBe("1");

    await renderStrip(["b", "c"]);
    await expect
      .poll(() => closeButton("b").element().contains(document.elementFromPoint(clientX, clientY)))
      .toBe(true);
    expect(closeControlOpacity("b")).toBe("1");
    expect(closeControlOpacity("c")).toBe("0");
  });
});
