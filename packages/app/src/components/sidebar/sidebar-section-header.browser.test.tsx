import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { CompactViewportContext } from "@/shell-layout/viewport-context";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];
const noop = () => {};

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
});

async function mountHeader(props: {
  collapsed: boolean;
  compact?: boolean;
  onToggle?: () => void;
  testID: string;
}): Promise<HTMLDivElement> {
  const compact = props.compact ?? false;
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <CompactViewportContext.Provider value={compact}>
        <SidebarSectionHeader
          title="Workspaces"
          collapsed={props.collapsed}
          onToggle={props.onToggle ?? noop}
          ruled={false}
          showRule={false}
          testID={props.testID}
        />
      </CompactViewportContext.Provider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

describe("SidebarSectionHeader fold indicator", () => {
  it("reveals the fold chevron on pointer hover for expanded and collapsed states and toggles on click", async () => {
    for (const [collapsed, expectedIcon] of [
      [false, "ChevronDown"],
      [true, "ChevronRight"],
    ] as const) {
      const onToggle = vi.fn();
      const testID = `header-${collapsed ? "collapsed" : "expanded"}`;
      const container = await mountHeader({ collapsed, onToggle, testID });

      expect(container.querySelector(`[data-testid="${testID}-chevron"]`)).toBeNull();

      await page.getByTestId(testID).hover();
      const chevron = container.querySelector(`[data-testid="${testID}-chevron"]`);
      expect(chevron).not.toBeNull();
      expect(chevron!.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(expectedIcon);

      await page.getByTestId(testID).click();
      expect(onToggle).toHaveBeenCalledTimes(1);
    }
  });

  it("shows the fold chevron without hover on compact touch layouts", async () => {
    for (const [collapsed, expectedIcon] of [
      [false, "ChevronDown"],
      [true, "ChevronRight"],
    ] as const) {
      const testID = `header-compact-${collapsed ? "collapsed" : "expanded"}`;
      const container = await mountHeader({ collapsed, compact: true, testID });

      const chevron = container.querySelector(`[data-testid="${testID}-chevron"]`);
      expect(chevron).not.toBeNull();
      expect(chevron!.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(expectedIcon);
    }
  });
});
