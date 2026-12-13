import React from "react";
import { View } from "react-native";
import { I18nextProvider } from "react-i18next";
import { cleanup, render } from "@testing-library/react";
import Archive from "lucide-react-native/icons/archive";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { HardwareKeyboardPresenceProvider } from "@/keyboard";
import { CommandCenterResultRow } from "./command-center";
import { getCommandCenterIcon } from "./icon";
import type {
  CommandCenterResult,
  CommandCenterShowAllResult,
  CommandCenterWorkspaceResult,
} from "./results";

const WIDE_CONTAINER_STYLE = { width: 640 };
const NARROW_CONTAINER_STYLE = { width: 320 };
const ARCHIVED_WORKSPACE_RESULT: CommandCenterWorkspaceResult = {
  kind: "workspace",
  id: "workspace:srv-1:ws-archived",
  serverId: "srv-1",
  workspaceId: "ws-archived",
  title: "Billing cleanup",
  subtitle: "paseo · main",
  project: { viewKey: "srv-1:prj-1", name: "paseo", iconDataUri: null },
  changeRequestNumber: null,
  activityAt: new Date("2026-12-01T10:00:00.000Z"),
  agents: [],
  matchedAgent: null,
  archived: true,
  background: false,
  run: () => {},
  openAgent: () => {},
  unarchive: async () => {},
};

const SHOW_ALL_ARCHIVED: CommandCenterShowAllResult = {
  kind: "show-all",
  id: "show-all-archived",
  title: "Show all archived",
  icon: getCommandCenterIcon(Archive),
  shortcutKeys: [["mod", "Y"]],
  testId: "command-center-show-all-archived",
  run: () => {},
};

function keyboard(present: boolean) {
  return { getSnapshot: () => present, subscribe: () => () => {} };
}

afterEach(cleanup);

function makeActionResult(overrides: {
  id: string;
  title: string;
  value?: string;
  shortcutKeys?: string[][];
  withSublist?: boolean;
  testId?: string;
}): CommandCenterResult {
  const presentation = {
    kind: "action" as const,
    title: overrides.title,
    value: overrides.value,
    shortcutKeys: overrides.shortcutKeys,
    testId: overrides.testId,
  };
  return {
    kind: "contribution",
    id: overrides.id,
    contribution: overrides.withSublist
      ? {
          id: overrides.id,
          group: "actions",
          groupRank: 0,
          rank: 0,
          keywords: [],
          visibility: "always",
          presentation,
          sublist: {
            kind: "items",
            id: `${overrides.id}-sublist`,
            title: overrides.title,
            placeholder: "Search...",
            items: [],
          },
        }
      : {
          id: overrides.id,
          group: "actions",
          groupRank: 0,
          rank: 0,
          keywords: [],
          visibility: "always",
          presentation,
          run: () => {},
        },
  };
}

describe("CommandCenterResultRow", () => {
  it("places the sub-list chevron next to the title so shortcuts and trailing values stay right-aligned", () => {
    const onSelect = vi.fn();
    const searchFiles = makeActionResult({
      id: "search-files",
      title: "Search files",
      shortcutKeys: [["mod", "P"]],
      withSublist: true,
      testId: "row-search-files",
    });
    const newAgent = makeActionResult({
      id: "new-agent",
      title: "New agent",
      shortcutKeys: [["mod", "shift", "A"]],
      testId: "row-new-agent",
    });
    const changeTheme = makeActionResult({
      id: "change-theme",
      title: "Change theme",
      value: "Dark",
      withSublist: true,
      testId: "row-change-theme",
    });

    const { getByTestId } = render(
      <View style={WIDE_CONTAINER_STYLE}>
        <CommandCenterResultRow result={newAgent} height={32} onSelect={onSelect} />
        <CommandCenterResultRow result={searchFiles} height={32} onSelect={onSelect} />
        <CommandCenterResultRow result={changeTheme} height={32} onSelect={onSelect} />
      </View>,
    );

    const searchRow = getByTestId("row-search-files");
    const chevron = searchRow.querySelector('[data-testid="command-center-sublist-chevron"]');
    const searchTrailing = searchRow.querySelector('[data-testid="command-center-row-trailing"]');
    expect(chevron).not.toBeNull();
    expect(searchTrailing).not.toBeNull();
    // Chevron sits beside the title in rowMain, not inside rowTrailing.
    expect(searchTrailing?.contains(chevron)).toBe(false);
    expect(chevron?.querySelector('[data-icon="ChevronRight"]')).not.toBeNull();

    const newAgentTrailing = getByTestId("row-new-agent").querySelector(
      '[data-testid="command-center-row-trailing"]',
    );
    const themeTrailing = getByTestId("row-change-theme").querySelector(
      '[data-testid="command-center-row-trailing"]',
    );
    expect(newAgentTrailing).not.toBeNull();
    expect(themeTrailing).not.toBeNull();

    const searchRect = searchTrailing!.getBoundingClientRect();
    const newAgentRect = newAgentTrailing!.getBoundingClientRect();
    const themeRect = themeTrailing!.getBoundingClientRect();
    expect(Math.abs(searchRect.right - newAgentRect.right)).toBeLessThanOrEqual(1);
    expect(Math.abs(themeRect.right - newAgentRect.right)).toBeLessThanOrEqual(1);

    // Chevron sits after the title text and before the trailing column.
    const chevronRect = chevron!.getBoundingClientRect();
    expect(chevronRect.right).toBeLessThan(searchRect.left);
  });

  it("ellipsizes long drill-down titles without pushing the chevron into the trailing column", () => {
    const longRow = makeActionResult({
      id: "long-sublist",
      title:
        "Very long drill-down command center action title that must truncate cleanly before the chevron",
      value: "Selected value",
      withSublist: true,
      testId: "row-long-sublist",
    });

    const { getByTestId } = render(
      <View style={NARROW_CONTAINER_STYLE}>
        <CommandCenterResultRow result={longRow} height={32} onSelect={vi.fn()} />
      </View>,
    );

    const row = getByTestId("row-long-sublist");
    const titleEl = row.querySelector<HTMLElement>('[dir="auto"]');
    const chevron = row.querySelector<HTMLElement>(
      '[data-testid="command-center-sublist-chevron"]',
    );
    const trailing = row.querySelector<HTMLElement>('[data-testid="command-center-row-trailing"]');
    expect(titleEl).not.toBeNull();
    expect(chevron).not.toBeNull();
    expect(trailing).not.toBeNull();

    const titleStyle = getComputedStyle(titleEl!);
    expect(titleStyle.textOverflow).toBe("ellipsis");
    expect(titleStyle.overflow).toBe("hidden");
    expect(titleEl!.scrollWidth).toBeGreaterThan(titleEl!.clientWidth);

    const titleRect = titleEl!.getBoundingClientRect();
    const chevronRect = chevron!.getBoundingClientRect();
    const trailingRect = trailing!.getBoundingClientRect();
    expect(chevronRect.width).toBe(14);
    expect(titleRect.right).toBeLessThan(chevronRect.left);
    expect(chevronRect.right).toBeLessThanOrEqual(trailingRect.left);
  });

  it("lays out ArchivedRowFrame pressRowMain as a centered row matching PlainResultRow rowContent", () => {
    const { getByTestId } = render(
      <I18nextProvider i18n={i18n}>
        <View style={NARROW_CONTAINER_STYLE}>
          <CommandCenterResultRow
            result={ARCHIVED_WORKSPACE_RESULT}
            height={58}
            onSelect={vi.fn()}
          />
        </View>
      </I18nextProvider>,
    );

    const row = getByTestId("command-center-workspace-srv-1:ws-archived");
    const titleEl = row.querySelector<HTMLElement>('[dir="auto"]');
    expect(titleEl).not.toBeNull();
    // Walk up from title text to the PressRow content wrapper (direct child of the PressRow root).
    let contentWrapper: HTMLElement | null = titleEl;
    while (contentWrapper && contentWrapper.parentElement !== row) {
      contentWrapper = contentWrapper.parentElement;
    }
    expect(contentWrapper).not.toBeNull();
    const contentStyle = getComputedStyle(contentWrapper!);
    // Must be flexDirection: "row" + alignItems: "center" so Yoga (React Native native) does not
    // stretch the flex: 1 child vertically and pin the title to the top edge of the 58pt row.
    expect(contentStyle.flexDirection).toBe("row");
    expect(contentStyle.alignItems).toBe("center");
  });

  describe.each([
    { layout: "wide desktop", style: WIDE_CONTAINER_STYLE },
    { layout: "narrow desktop", style: NARROW_CONTAINER_STYLE },
    { layout: "phone", style: { width: 390 } },
  ])("Show all archived on a $layout", ({ style }) => {
    function renderShowAll(present: boolean) {
      return render(
        <HardwareKeyboardPresenceProvider value={keyboard(present)}>
          <View style={style}>
            <CommandCenterResultRow result={SHOW_ALL_ARCHIVED} height={32} onSelect={vi.fn()} />
          </View>
        </HardwareKeyboardPresenceProvider>,
      );
    }

    it("shows the Cmd+Y hint when a hardware keyboard is present", () => {
      const row = renderShowAll(true).getByTestId("command-center-show-all-archived");
      const trailing = row.querySelector('[data-testid="command-center-row-trailing"]');
      expect(row.textContent).toContain("Show all archived");
      expect(trailing?.textContent).toContain("Y");
    });

    it("hides the hint without a hardware keyboard", () => {
      const row = renderShowAll(false).getByTestId("command-center-show-all-archived");
      expect(row.textContent).toContain("Show all archived");
      expect(row.querySelector('[data-testid="command-center-row-trailing"]')).toBeNull();
    });
  });
});
