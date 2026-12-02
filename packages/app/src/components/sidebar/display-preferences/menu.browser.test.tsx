import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n as testI18n } from "@/i18n/i18next";
import { SidebarDisplayPreferencesMenu } from "./menu";

// Load translations so the rows expose their real labels.
void testI18n;

const mocks = vi.hoisted(() => {
  const projects = Array.from({ length: 40 }, (_, index) => ({
    viewKey: `project-${index}`,
    projectName: `Project ${String(index).padStart(2, "0")}`,
    projectKind: "git" as const,
    iconWorkingDir: "",
    hosts: [],
    workspaces: [],
  }));

  const preferences = {
    showBackground: true,
    toggleBackground: () => {},
    grouping: "project" as const,
    workspaceSort: "manual" as const,
    setWorkspaceSort: () => {},
    setGrouping: () => {},
    titleSource: "title" as const,
    setTitleSource: () => {},
    rowItems: {
      branch: false,
      project: false,
      host: true,
      changeRequest: true,
      services: true,
      labels: true,
    },
    toggleRowItem: () => {},
    pluginRowBadgeItems: [],
    isPluginRowBadgeItemVisible: () => false,
    togglePluginRowBadgeItem: () => {},
    checksDisplay: "iconAndText" as const,
    setChecksDisplay: () => {},
    trailing: "none" as const,
    toggleTrailing: () => {},
    hostFilters: [],
    toggleHostFilter: () => {},
    clearHostFilters: () => {},
    projectFilters: [],
    toggleProjectFilter: () => {},
    clearProjectFilters: () => {},
    labelFilter: { labels: [] },
    toggleLabelFilter: () => {},
    clearLabelFilter: () => {},
  };

  return { projects, preferences };
});

vi.mock("./model", () => ({ useSidebarDisplayPreferences: () => mocks.preferences }));
vi.mock("@/runtime/host-runtime", () => ({ useHosts: () => [] }));
vi.mock("@/components/sidebar/sidebar-model", () => ({
  useSidebarModel: () => ({
    allProjects: mocks.projects,
    resolvedProjectFilters: [],
    workspaceSortSupported: true,
  }),
}));
vi.mock("@/workspace-labels", () => ({ useWorkspaceLabelProjection: () => ({ labels: [] }) }));
vi.mock("@/workspace-labels/manager-modal", () => ({ WorkspaceLabelManagerModal: () => null }));
vi.mock("@/projects/icons", () => ({ useProjectIcons: () => new Map() }));
vi.mock("@/components/project-icon-view", () => ({ ProjectIconView: () => null }));
vi.mock("@/components/hosts/host-menu-item", () => ({ HostMenuItem: () => null }));

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

let mounted: Mounted | null = null;

afterEach(() => {
  if (!mounted) return;
  act(() => mounted?.root.unmount());
  mounted.container.remove();
  mounted = null;
});

function mountMenu(): void {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<SidebarDisplayPreferencesMenu />));
  mounted = { root, container };
}

function element(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`${testID} did not render`);
  return found;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Waits until the surface has been measured and moved off its off-screen first frame. */
async function waitForPlaced(testID: string): Promise<HTMLElement> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const found = document.querySelector(`[data-testid="${testID}"]`);
    if (found instanceof HTMLElement) {
      const rect = found.getBoundingClientRect();
      if (rect.height > 0 && rect.top > -1000) return found;
    }
    await wait(50);
  }
  throw new Error(`${testID} never settled into the viewport`);
}

function scrollerInside(root: HTMLElement): HTMLElement {
  const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  const scroller = candidates.find((candidate) => {
    const overflowY = getComputedStyle(candidate).overflowY;
    return (
      (overflowY === "auto" || overflowY === "scroll") &&
      candidate.scrollHeight > candidate.clientHeight + 1
    );
  });
  if (!scroller) throw new Error("The project page has no scrolling viewport");
  return scroller;
}

describe("sidebar display preferences", () => {
  beforeEach(async () => {
    await page.viewport(1280, 720);
  });

  it("keeps the project page inside the window and scrollable", async () => {
    mountMenu();
    act(() => element("sidebar-display-preferences-menu").click());
    act(() => element("sidebar-display-project-filter").click());

    const flyout = await waitForPlaced("sidebar-display-preferences-content-projectFilter");
    const flyoutRect = flyout.getBoundingClientRect();
    expect(flyoutRect.top).toBeGreaterThanOrEqual(0);
    expect(flyoutRect.bottom).toBeLessThanOrEqual(window.innerHeight);
    expect(flyoutRect.height).toBeLessThan(window.innerHeight);

    // The menu focuses its first item on the frame after placement, and that focus scrolls the
    // page. Wait for it before reading or scrolling the list, or it resets the scroll under us.
    await expect
      .poll(() => document.activeElement?.getAttribute("data-testid"))
      .toBe("sidebar-project-filter-all");

    // The last project is below the fold until the page scrolls, which is the bug: before the
    // surface scrolled, every row past the window edge rendered outside it and could not be hit.
    const lastRow = element(`sidebar-project-filter-project-${mocks.projects.length - 1}`);
    expect(lastRow.getBoundingClientRect().bottom).toBeGreaterThan(window.innerHeight);

    // The flyout's height came from the window it opened in. Shrinking the window has to shrink
    // and reposition it too, or it stays clipped at the new bottom edge.
    await page.viewport(1280, 540);
    await expect.poll(() => flyout.getBoundingClientRect().bottom).toBeLessThanOrEqual(540);

    const scroller = scrollerInside(flyout);
    act(() => {
      scroller.scrollTop = scroller.scrollHeight;
    });
    await expect
      .poll(() => {
        const row = lastRow.getBoundingClientRect();
        const surface = flyout.getBoundingClientRect();
        return row.top >= surface.top && row.bottom <= surface.bottom + 1;
      })
      .toBe(true);
  });
});
