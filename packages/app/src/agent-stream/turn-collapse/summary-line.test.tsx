// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { ar } from "@/i18n/resources/ar";
import { en } from "@/i18n/resources/en";
import { zhCN } from "@/i18n/resources/zh-CN";
import type { OverviewSummary } from "@/tool-calls/detail-level/overview/model";
import type { TurnSummaryItem } from "@/types/stream";
import { TurnSummaryLine } from "./summary-line";

function summaryItem(
  tools: Partial<OverviewSummary>,
  overrides: Partial<TurnSummaryItem> = {},
): TurnSummaryItem {
  return {
    kind: "turn_summary",
    id: "turn-summary:turn:t1",
    hostId: "turn:t1",
    turnId: "t1",
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    expanded: false,
    tools: {
      editedFileCount: 0,
      commandCount: 0,
      readFileCount: 0,
      searchCount: 0,
      otherToolCount: 0,
      thoughtCount: 0,
      paseoActions: [],
      ...tools,
    },
    ...overrides,
  };
}

const noop = () => {};

describe("TurnSummaryLine", () => {
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("en");
  });

  it("renders plain counts alongside a separate partial badge without appending + to counts", () => {
    const onExpandedChange = vi.fn();
    const { getByTestId, rerender } = render(
      <TurnSummaryLine
        item={summaryItem({ commandCount: 1 }, { isPartial: true })}
        onExpandedChange={onExpandedChange}
      />,
    );

    const row = getByTestId("turn-summary");
    expect(row.textContent).toContain("Ran 1 command");
    expect(row.textContent).not.toContain("1+");
    expect(getByTestId("turn-summary-partial").textContent).toBe(en.turnSummary.partial);

    fireEvent.click(row.querySelector('[role="button"]')!);
    expect(onExpandedChange).toHaveBeenCalledWith("turn:t1", true);

    rerender(
      <TurnSummaryLine
        item={summaryItem(
          { paseoActions: [{ kind: "known", toolName: "create_agent", count: 1 }] },
          { isPartial: true },
        )}
        onExpandedChange={onExpandedChange}
      />,
    );
    expect(row.textContent).toContain("Created agent");
    expect(row.textContent).not.toContain("+");
    expect(getByTestId("turn-summary-partial").textContent).toBe(en.turnSummary.partial);
  });

  it("omits the partial badge for complete turns", () => {
    const { queryByTestId, getByTestId } = render(
      <TurnSummaryLine item={summaryItem({ commandCount: 4 })} onExpandedChange={noop} />,
    );

    expect(getByTestId("turn-summary").textContent).toContain("Ran 4 commands");
    expect(queryByTestId("turn-summary-partial")).toBeNull();
  });

  it("renders Arabic RTL partial summaries without glued + suffixes", async () => {
    await i18n.changeLanguage("ar");
    const { getByTestId } = render(
      <TurnSummaryLine
        item={summaryItem({ commandCount: 1 }, { isPartial: true })}
        onExpandedChange={noop}
      />,
    );

    const row = getByTestId("turn-summary");
    expect(row.textContent).not.toContain("+");
    expect(getByTestId("turn-summary-partial").textContent).toBe(ar.turnSummary.partial);
  });

  it("localizes Paseo tool action labels in non-English locales", async () => {
    await i18n.changeLanguage("zh-CN");
    const { getByTestId } = render(
      <TurnSummaryLine
        item={summaryItem({
          readFileCount: 1,
          paseoActions: [
            { kind: "known", toolName: "get_agent_status", count: 1 },
            { kind: "known", toolName: "get_agent_activity", count: 2 },
          ],
        })}
        onExpandedChange={noop}
      />,
    );

    const text = getByTestId("turn-summary").textContent ?? "";
    expect(text).not.toContain("checked agent");
    expect(text).not.toContain("read agent activity");
    expect(text).toContain(zhCN.toolCallGroup.paseoActions.get_agent_status);
    expect(text).toContain(`${zhCN.toolCallGroup.paseoActions.get_agent_activity} ×2`);
  });
});
