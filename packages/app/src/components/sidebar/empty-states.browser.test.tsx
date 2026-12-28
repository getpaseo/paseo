import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nextProvider } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import { SidebarFilterEmptyState, SidebarProjectEmptyState } from "./empty-states";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

afterEach(() => {
  cleanup();
  useSidebarViewStore.getState().clearLabelFilter();
  useSidebarViewStore.getState().clearProjectFilters();
});

function renderEmptyState(node: React.ReactElement) {
  return render(<I18nextProvider i18n={i18n}>{node}</I18nextProvider>);
}

describe("SidebarProjectEmptyState", () => {
  it("invokes onAddProject and onImportSession on click", () => {
    const onAddProject = vi.fn();
    const onImportSession = vi.fn();
    const { getByRole } = renderEmptyState(
      <SidebarProjectEmptyState onAddProject={onAddProject} onImportSession={onImportSession} />,
    );

    getByRole("button", { name: "Add project" }).click();
    expect(onAddProject).toHaveBeenCalledTimes(1);

    getByRole("button", { name: "Import session" }).click();
    expect(onImportSession).toHaveBeenCalledTimes(1);
  });
});

describe("SidebarFilterEmptyState", () => {
  it("clears both label and project filters when clicked", () => {
    const placement = { serverId: "host-1", projectId: "project-1" };
    useSidebarViewStore.getState().toggleLabelFilter("bug");
    useSidebarViewStore
      .getState()
      .toggleProjectFilter({ viewKey: "project-1", hosts: [placement] });
    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual(["bug"]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual([placement]);

    const { getByRole } = renderEmptyState(<SidebarFilterEmptyState />);

    getByRole("button", { name: "Clear filters" }).click();

    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual([]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual([]);
  });
});
