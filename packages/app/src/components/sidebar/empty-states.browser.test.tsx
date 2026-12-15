import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAllByRole, getByRole } from "@testing-library/dom";
import {
  SidebarSectionBody,
  SidebarSectionHeader,
} from "@/components/sidebar/sidebar-section-header";
import { i18n as testI18n } from "@/i18n/i18next";
import { DEFAULT_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH } from "@/stores/panel-store";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import {
  SidebarFilterEmptyState,
  SidebarOfflineEmptyState,
  SidebarProjectEmptyState,
} from "./empty-states";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const NARROW_DESKTOP_SIDEBAR_WIDTH = 240;
const noop = () => {};

const GERMAN_STRESS_BUNDLE = {
  sidebar: {
    actions: {
      addProject: "Projekt hinzufügen",
    },
    project: {
      empty: {
        addProjectDescription: "Ordner oder Repository öffnen",
        importSessionDescription: "Eine frühere Agentensitzung fortsetzen",
      },
    },
    filterEmpty: {
      clear: "Filter zurücksetzen",
      title: "Keine passenden Arbeitsbereiche",
    },
  },
  importSession: {
    title: "Sitzung importieren",
  },
};

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mounted: Mounted[] = [];

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSidebarViewStore.getState().clearLabelFilter();
  useSidebarViewStore.getState().clearProjectFilters();
  if (testI18n.hasResourceBundle("de", "translation")) {
    testI18n.removeResourceBundle("de", "translation");
  }
  await testI18n.changeLanguage("en");
});

async function mountInSidebar(
  language: string,
  width: number,
  node: React.ReactElement,
  testId: string,
): Promise<{ container: HTMLDivElement; rootEl: HTMLElement }> {
  if (language === "de" && !testI18n.hasResourceBundle("de", "translation")) {
    testI18n.addResourceBundle("de", "translation", GERMAN_STRESS_BUNDLE, true, true);
  }
  await testI18n.changeLanguage(language);

  const container = document.createElement("div");
  container.style.width = `${width}px`;
  // Match SidebarListScroll's horizontal inset around the rows (`theme.spacing[2]`).
  container.style.paddingInline = "8px";
  container.style.boxSizing = "border-box";
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <>
        <SidebarSectionHeader
          title="Workspaces"
          collapsed={false}
          onToggle={noop}
          ruled={false}
          showRule={false}
          testID="sidebar-workspaces-section-header"
        />
        <SidebarSectionBody first="row">{node}</SidebarSectionBody>
      </>,
    ),
  );
  mounted.push({ root, container });

  const rootEl = container.querySelector(`[data-testid="${testId}"]`);
  if (!(rootEl instanceof HTMLElement)) {
    throw new Error(`${testId} did not render`);
  }
  return { container, rootEl };
}

function expectRowsAlignedAndUnclipped(
  container: HTMLDivElement,
  rootEl: HTMLElement,
  expectedRowCount: number,
) {
  const containerRect = container.getBoundingClientRect();
  const contentLeft = containerRect.left + 8;
  const contentRight = containerRect.right - 8;
  const buttons = getAllByRole(rootEl, "button");
  expect(buttons).toHaveLength(expectedRowCount);

  for (const button of buttons) {
    const rect = button.getBoundingClientRect();
    expect(rect.left).toBeCloseTo(contentLeft, 0);
    expect(rect.right).toBeCloseTo(contentRight, 0);

    // Leading icon slot sits on x16 rail relative to sidebar container with 16pt pointer icon.
    const iconEl = button.querySelector("[data-icon]");
    expect(iconEl).not.toBeNull();
    expect(iconEl!.getAttribute("size")).toBe("16");
    const iconSlotRect = iconEl!.parentElement!.getBoundingClientRect();
    expect(iconSlotRect.left - containerRect.left).toBeCloseTo(16, 0);
    expect(iconSlotRect.width).toBeCloseTo(16, 0);

    // Title and description sit on x40 rail relative to sidebar container.
    const textNodes = button.querySelectorAll('[dir="auto"]');
    expect(textNodes.length).toBe(2);
    const [titleEl, descEl] = Array.from(textNodes) as HTMLElement[];
    expect(titleEl.getBoundingClientRect().left - containerRect.left).toBeCloseTo(40, 0);
    expect(descEl.getBoundingClientRect().left - containerRect.left).toBeCloseTo(40, 0);

    // Title must fit on one line without horizontal clipping or overflow.
    expect(titleEl.scrollWidth).toBeLessThanOrEqual(titleEl.clientWidth + 0.5);
    const titleRange = document.createRange();
    titleRange.selectNodeContents(titleEl);
    for (const fragment of Array.from(titleRange.getClientRects())) {
      expect(fragment.left).toBeGreaterThanOrEqual(rect.left);
      expect(fragment.right).toBeLessThanOrEqual(rect.right);
    }
  }
}

const ALL_LOCALES = ["en", "de", "ru", "fr", "ja", "es", "pt-BR", "ar", "ko", "zh-CN"] as const;
const SUPPORTED_WIDTHS = [
  MIN_SIDEBAR_WIDTH,
  NARROW_DESKTOP_SIDEBAR_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
] as const;

describe("SidebarProjectEmptyState", () => {
  const cases = ALL_LOCALES.flatMap((language) =>
    SUPPORTED_WIDTHS.map((width) => ({ language, width })),
  );

  it.each(cases)(
    "aligns rails and keeps titles unclipped ($language, $width px sidebar)",
    async ({ language, width }) => {
      const { container, rootEl } = await mountInSidebar(
        language,
        width,
        <SidebarProjectEmptyState />,
        "sidebar-project-empty-state",
      );
      expectRowsAlignedAndUnclipped(container, rootEl, 2);
    },
  );

  it("matches the 21pt desktop lead from Workspaces title line to first icon glyph", async () => {
    const { container, rootEl } = await mountInSidebar(
      "en",
      DEFAULT_SIDEBAR_WIDTH,
      <SidebarProjectEmptyState />,
      "sidebar-project-empty-state",
    );
    const headerTitle = container.querySelector(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    ) as HTMLElement;
    const firstIconSlot = rootEl.querySelector("[data-icon]")!.parentElement!;
    // Icon is 16pt centered vertically inside the 20pt iconSlot -> +2pt from slot top.
    const iconGlyphTop = firstIconSlot.getBoundingClientRect().top + 2;
    const lead = iconGlyphTop - headerTitle.getBoundingClientRect().bottom;
    expect(lead).toBeCloseTo(21, 0);
  });

  it("invokes onAddProject and onImportSession on click", async () => {
    const onAddProject = vi.fn();
    const onImportSession = vi.fn();
    const { rootEl } = await mountInSidebar(
      "en",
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
  const cases = ALL_LOCALES.flatMap((language) =>
    SUPPORTED_WIDTHS.map((width) => ({ language, width })),
  );

  it.each(cases)(
    "aligns rails and keeps title unclipped ($language, $width px sidebar)",
    async ({ language, width }) => {
      const { container, rootEl } = await mountInSidebar(
        language,
        width,
        <SidebarFilterEmptyState />,
        "sidebar-filter-empty-state",
      );
      expectRowsAlignedAndUnclipped(container, rootEl, 1);
    },
  );

  it("matches the 21pt desktop lead from Workspaces title line to Clear filters icon glyph", async () => {
    const { container, rootEl } = await mountInSidebar(
      "en",
      DEFAULT_SIDEBAR_WIDTH,
      <SidebarFilterEmptyState />,
      "sidebar-filter-empty-state",
    );
    const headerTitle = container.querySelector(
      '[data-testid="sidebar-workspaces-section-header-title"]',
    ) as HTMLElement;
    const firstIconSlot = rootEl.querySelector("[data-icon]")!.parentElement!;
    const iconGlyphTop = firstIconSlot.getBoundingClientRect().top + 2;
    const lead = iconGlyphTop - headerTitle.getBoundingClientRect().bottom;
    expect(lead).toBeCloseTo(21, 0);
  });

  it("clears both label and project filters when clicked", async () => {
    useSidebarViewStore.getState().toggleLabelFilter("bug");
    useSidebarViewStore.getState().toggleProjectFilter("project-1");
    expect(useSidebarViewStore.getState().labelFilter.labels).toEqual(["bug"]);
    expect(useSidebarViewStore.getState().projectFilters).toEqual(["project-1"]);

    const { rootEl } = await mountInSidebar(
      "en",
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

describe("SidebarOfflineEmptyState", () => {
  it("invokes onManageHosts when clicking Hosts and clears host filters when active", async () => {
    const onManageHosts = vi.fn();
    useSidebarViewStore.getState().toggleHostFilter("srv-offline");

    const { container, rootEl } = await mountInSidebar(
      "en",
      DEFAULT_SIDEBAR_WIDTH,
      <SidebarOfflineEmptyState onManageHosts={onManageHosts} />,
      "sidebar-offline-empty-state",
    );

    expectRowsAlignedAndUnclipped(container, rootEl, 3);

    act(() => {
      getByRole(rootEl, "button", { name: "Hosts" }).click();
    });
    expect(onManageHosts).toHaveBeenCalledTimes(1);

    act(() => {
      getByRole(rootEl, "button", { name: "Clear filters" }).click();
    });
    expect(useSidebarViewStore.getState().hostFilters).toEqual([]);
  });
});
