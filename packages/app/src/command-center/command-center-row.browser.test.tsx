import React from "react";
import { View } from "react-native";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandCenterResultRow } from "./command-center";
import type { CommandCenterResult } from "./results";

const WIDE_CONTAINER_STYLE = { width: 640 };
const NARROW_CONTAINER_STYLE = { width: 320 };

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
        <CommandCenterResultRow
          result={newAgent}
          height={32}
          query=""
          active={false}
          pointerHoverEnabled={false}
          onSelect={onSelect}
        />
        <CommandCenterResultRow
          result={searchFiles}
          height={32}
          query=""
          active={true}
          pointerHoverEnabled={false}
          onSelect={onSelect}
        />
        <CommandCenterResultRow
          result={changeTheme}
          height={32}
          query=""
          active={false}
          pointerHoverEnabled={false}
          onSelect={onSelect}
        />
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
        <CommandCenterResultRow
          result={longRow}
          height={32}
          query=""
          active={false}
          pointerHoverEnabled={false}
          onSelect={vi.fn()}
        />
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
});
