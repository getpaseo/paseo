import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { CompactViewportContext } from "@/shell-layout/viewport-context";
import { DEFAULT_SIDEBAR_WIDTH } from "@/stores/panel-store";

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
  chevron?: "afterTitle" | "trailing";
  compact?: boolean;
  testID: string;
}): Promise<HTMLDivElement> {
  const compact = props.compact ?? false;
  await page.viewport(compact ? 390 : 1280, compact ? 844 : 800);
  const container = document.createElement("div");
  container.style.width = compact ? "390px" : `${DEFAULT_SIDEBAR_WIDTH}px`;
  container.style.paddingInline = "8px";
  container.style.boxSizing = "border-box";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <CompactViewportContext.Provider value={compact}>
        <SidebarSectionHeader
          title="Workspaces"
          collapsed={props.collapsed}
          onToggle={noop}
          ruled={false}
          showRule={false}
          chevron={props.chevron}
          testID={props.testID}
        />
      </CompactViewportContext.Provider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function centerY(rect: DOMRect): number {
  return rect.top + rect.height / 2;
}

describe("SidebarSectionHeader chevron alignment", () => {
  it("applies the +1pt optical vertical nudge to the afterTitle chevron for both ChevronDown and ChevronRight", async () => {
    for (const [collapsed, expectedIcon] of [
      [false, "ChevronDown"],
      [true, "ChevronRight"],
    ] as const) {
      const testID = `header-${collapsed ? "collapsed" : "expanded"}`;
      const container = await mountHeader({ collapsed, testID });

      await page.getByTestId(testID).hover();

      const title = container.querySelector<HTMLElement>(`[data-testid="${testID}-title"]`);
      const chevron = container.querySelector<HTMLElement>(`[data-testid="${testID}-chevron"]`);
      expect(title).not.toBeNull();
      expect(chevron).not.toBeNull();
      expect(chevron!.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(expectedIcon);

      const titleRect = title!.getBoundingClientRect();
      const chevronRect = chevron!.getBoundingClientRect();
      expect(centerY(chevronRect) - centerY(titleRect)).toBeCloseTo(1, 2);
    }
  });

  it("keeps the trailing SidebarGroupChevron geometrically centered without the afterTitle nudge", async () => {
    const testID = "header-trailing";
    const container = await mountHeader({ collapsed: true, chevron: "trailing", testID });

    const title = container.querySelector<HTMLElement>(`[data-testid="${testID}-title"]`);
    const chevron = container.querySelector<HTMLElement>(`[data-testid="${testID}-chevron"]`);
    expect(title).not.toBeNull();
    expect(chevron).not.toBeNull();

    const titleRect = title!.getBoundingClientRect();
    const chevronRect = chevron!.getBoundingClientRect();
    expect(centerY(chevronRect) - centerY(titleRect)).toBeCloseTo(0, 2);
  });

  it("renders the afterTitle chevron inline and visible without hover on compact touch layouts", async () => {
    for (const [collapsed, expectedIcon] of [
      [false, "ChevronDown"],
      [true, "ChevronRight"],
    ] as const) {
      const testID = `header-compact-${collapsed ? "collapsed" : "expanded"}`;
      const container = await mountHeader({ collapsed, compact: true, testID });

      const title = container.querySelector<HTMLElement>(`[data-testid="${testID}-title"]`);
      const chevron = container.querySelector<HTMLElement>(`[data-testid="${testID}-chevron"]`);
      expect(title).not.toBeNull();
      expect(chevron).not.toBeNull();
      expect(chevron!.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe(expectedIcon);

      const titleRect = title!.getBoundingClientRect();
      const chevronRect = chevron!.getBoundingClientRect();
      // Inline after title rather than pushed to the trailing 368px rail.
      expect(chevronRect.left).toBeGreaterThanOrEqual(titleRect.right);
      expect(chevronRect.right).toBeLessThan(titleRect.right + 40);
      expect(centerY(chevronRect) - centerY(titleRect)).toBeCloseTo(1, 2);
    }
  });
});
