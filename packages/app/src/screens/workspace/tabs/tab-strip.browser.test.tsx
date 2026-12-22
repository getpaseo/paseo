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
  type TabPresentationResolver,
  type TabStripItem,
  type TabStripProps,
} from "@/screens/workspace/tabs/tab-strip";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOOP = () => {};
const NO_MENU = () => null;
// The strip reads no data; the shortcut hints on its buttons need the app keybindings.
const queryClient = new QueryClient();

function EmptyIcon() {
  return null;
}

function item(id: string, activeId: string): TabStripItem {
  return {
    tab: { key: id, tabId: id, kind: "new_tab", target: { kind: "new_tab" } },
    isActive: id === activeId,
    isClosing: false,
  };
}

const resolveTestPresentation: TabPresentationResolver = (tab, render) =>
  render(
    {
      key: tab.key,
      kind: tab.kind,
      label: `Tab ${tab.tabId}`,
      subtitle: "",
      tooltip: `Tab ${tab.tabId}`,
      modified: false,
      showCloseButton: true,
      titleState: "ready",
      icon: EmptyIcon,
      statusBucket: null,
    },
    `Tab ${tab.tabId}`,
  );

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
                resolvePresentation={resolveTestPresentation}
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
});
