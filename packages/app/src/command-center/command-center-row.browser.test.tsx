import React from "react";
import { View } from "react-native";
import { cleanup, fireEvent, render } from "@testing-library/react";
import Archive from "lucide-react-native/icons/archive";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HardwareKeyboardPresenceProvider } from "@/keyboard";
import { CommandCenterResultRow } from "./command-center";
import { getCommandCenterIcon } from "./icon";
import type { CommandCenterResult, CommandCenterShowAllResult } from "./results";

const WIDE_CONTAINER_STYLE = { width: 640 };
const NARROW_CONTAINER_STYLE = { width: 320 };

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
  it("places the sub-list chevron beside the title rather than in the trailing column and invokes onSelect on click", () => {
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

    fireEvent.click(searchRow);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(searchFiles);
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
