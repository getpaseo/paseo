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
  useSidebarViewStore.getState().clearWorkspaceFilters();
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
  it("clears label, project and child workspace filters when clicked", () => {
    useSidebarViewStore.getState().toggleLabelFilter("bug");
    useSidebarViewStore.getState().toggleProjectFilter("project-1");
    useSidebarViewStore.getState().toggleHideChildWorkspaces();
    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual(["bug"]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual(["project-1"]);
    expect(useSidebarViewStore.getState().hideChildWorkspaces).toBe(true);

    const { getByRole } = renderEmptyState(<SidebarFilterEmptyState />);

    getByRole("button", { name: "Clear filters" }).click();

    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual([]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual([]);
    expect(useSidebarViewStore.getState().hideChildWorkspaces).toBe(false);
  });
});
