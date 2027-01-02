import {
  getPaseoToolCompletedLabel,
  PASEO_TOOL_NAMES,
} from "@getpaseo/protocol/paseo-tool-presentation/index";
import { describe, expect, it } from "vitest";
import { i18n, loadLocale } from "@/i18n/i18next";
import { LANGUAGE_OPTIONS, type SupportedLocale } from "@/i18n/locales";
import type { ToolCallItem } from "@/types/stream";
import { formatOverviewSummaryLabel } from "./label";
import { EMPTY_OVERVIEW_SUMMARY, type OverviewSummary, summarizeToolCalls } from "./model";

const NON_ENGLISH_LOCALES = LANGUAGE_OPTIONS.map((option) => option.value).filter(
  (value): value is Exclude<SupportedLocale, "en"> => value !== "system" && value !== "en",
);

function paseoToolCall(id: string, name: string): ToolCallItem {
  return {
    kind: "tool_call",
    id,
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: id,
        name,
        status: "completed",
        error: null,
        detail: { type: "unknown", input: null, output: null },
      },
    },
  };
}

describe("formatOverviewSummaryLabel", () => {
  it("derives English Paseo action labels directly from the protocol catalog", () => {
    const t = i18n.getFixedT("en");
    for (const toolName of PASEO_TOOL_NAMES) {
      expect(t(`toolCallGroup.paseoActions.${toolName}`)).toBe(
        getPaseoToolCompletedLabel(toolName).toLowerCase(),
      );
    }
  });

  it("localizes Paseo action labels across every supported non-English locale", async () => {
    const summary: OverviewSummary = {
      ...EMPTY_OVERVIEW_SUMMARY,
      readFileCount: 1,
      paseoActions: [
        { kind: "known", toolName: "get_agent_status", count: 1 },
        { kind: "known", toolName: "get_agent_activity", count: 2 },
      ],
    };

    for (const locale of NON_ENGLISH_LOCALES) {
      await loadLocale(locale);
      const t = i18n.getFixedT(locale);
      const result = formatOverviewSummaryLabel(summary, t);
      const expectedStatus = t("toolCallGroup.paseoActions.get_agent_status");
      const expectedActivity = t("toolCallGroup.paseoActions.get_agent_activity");
      expect(expectedStatus, locale).not.toBe("checked agent");
      expect(expectedActivity, locale).not.toBe("read agent activity");
      expect(result, locale).not.toContain("checked agent");
      expect(result, locale).not.toContain("read agent activity");
      expect(result, locale).toContain(expectedStatus);
      expect(result, locale).toContain(`${expectedActivity} ×2`);
    }
  });

  it("keeps English formatting identical to the previous behavior", () => {
    const t = i18n.getFixedT("en");
    const result = formatOverviewSummaryLabel(
      {
        ...EMPTY_OVERVIEW_SUMMARY,
        readFileCount: 1,
        paseoActions: [
          { kind: "known", toolName: "get_agent_status", count: 1 },
          { kind: "known", toolName: "get_agent_activity", count: 2 },
        ],
      },
      t,
    );

    expect(result).toBe("Read 1 file, checked agent, and read agent activity ×2");
  });

  it("keeps known catalog tools separate from unknown tools that share the same English label", async () => {
    await loadLocale("zh-CN");
    const t = i18n.getFixedT("zh-CN");
    const summary = summarizeToolCalls([
      paseoToolCall("1", "mcp__paseo__list_agents"),
      paseoToolCall("2", "mcp__paseo__listed_agents"),
      paseoToolCall("3", "mcp__paseo__listed_agents"),
      paseoToolCall("4", "mcp__paseo__toString"),
    ]);

    expect(summary.paseoActions).toEqual([
      { kind: "known", toolName: "list_agents", count: 1 },
      { kind: "unknown", label: "Listed agents", count: 2 },
      { kind: "unknown", label: "Tostring", count: 1 },
    ]);

    expect(formatOverviewSummaryLabel(summary, t)).toBe(
      `${t("toolCallGroup.paseoActions.list_agents")}, listed agents ×2, 并 tostring`,
    );
  });

  it("returns the localized thought label when only reasoning is present", async () => {
    await loadLocale("zh-CN");
    const t = i18n.getFixedT("zh-CN");
    expect(formatOverviewSummaryLabel({ ...EMPTY_OVERVIEW_SUMMARY, thoughtCount: 2 }, t)).toBe(
      "已思考",
    );
  });
});
