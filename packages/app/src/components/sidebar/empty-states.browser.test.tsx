import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getByRole } from "@testing-library/dom";
import { I18nextProvider } from "react-i18next";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import { i18n } from "@/i18n/i18next";
import { DEFAULT_SIDEBAR_WIDTH } from "@/stores/panel-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { SidebarFilterEmptyState, SidebarProjectEmptyState } from "./empty-states";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const noop = () => {};

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSidebarViewStore.getState().clearLabelFilter();
  useSidebarViewStore.getState().clearProjectFilters();
});

function mountInSidebar(
  width: number,
  node: React.ReactElement,
  testId: string,
): { container: HTMLDivElement; rootEl: HTMLElement } {
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <SidebarSectionHeader
          title="Workspaces"
          collapsed={false}
          onToggle={noop}
          ruled={false}
          showRule={false}
          testID="sidebar-workspaces-section-header"
        />
        <SidebarSectionBody first="row">{node}</SidebarSectionBody>
      </I18nextProvider>,
    ),
  );
  mounted.push({ root, container });

  const rootEl = container.querySelector(`[data-testid="${testId}"]`);
  if (!(rootEl instanceof HTMLElement)) {
    throw new Error(`${testId} did not render`);
  }
  return { container, rootEl };
}

describe("SidebarProjectEmptyState", () => {
  it("invokes onAddProject and onImportSession on click", () => {
    const onAddProject = vi.fn();
    const onImportSession = vi.fn();
    const { rootEl } = mountInSidebar(
      DEFAULT_SIDEBAR_WIDTH,
      <SidebarProjectEmptyState onAddProject={onAddProject} onImportSession={onImportSession} />,
      "sidebar-project-empty-state",
    );

    act(() => {
      getByRole(rootEl, "button", { name: "Add project" }).click();
    });
    expect(onAddProject).toHaveBeenCalledTimes(1);

    act(() => {
      getByRole(rootEl, "button", { name: "Import session" }).click();
    });
    expect(onImportSession).toHaveBeenCalledTimes(1);
  });
});

describe("SidebarFilterEmptyState", () => {
  it("clears both label and project filters when clicked", () => {
    useSidebarViewStore.getState().toggleLabelFilter("bug");
    useSidebarViewStore.getState().toggleProjectFilter("project-1");
    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual(["bug"]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual(["project-1"]);

    const { rootEl } = mountInSidebar(
      DEFAULT_SIDEBAR_WIDTH,
      <SidebarFilterEmptyState />,
      "sidebar-filter-empty-state",
    );

    act(() => {
      getByRole(rootEl, "button", { name: "Clear filters" }).click();
    });

    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual([]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual([]);
  });
});
