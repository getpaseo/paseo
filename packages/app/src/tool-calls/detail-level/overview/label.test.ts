import {
  getPaseoToolCompletedLabel,
  PASEO_TOOL_NAMES,
} from "@getpaseo/protocol/paseo-tool-presentation/index";
import { describe, expect, it } from "vitest";
import { i18n, loadLocale } from "@/i18n/i18next";
import { LANGUAGE_OPTIONS, type SupportedLocale } from "@/i18n/locales";
import { formatOverviewSummaryLabel } from "./label";
import type { OverviewSummary } from "./model";

const EMPTY_SUMMARY: OverviewSummary = {
  thoughtCount: 0,
  editedFileCount: 0,
  commandCount: 0,
  readFileCount: 0,
  searchCount: 0,
  otherToolCount: 0,
  paseoActions: [],
};

const NON_ENGLISH_LOCALES = LANGUAGE_OPTIONS.map((option) => option.value).filter(
  (value): value is Exclude<SupportedLocale, "en"> => value !== "system" && value !== "en",
);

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
      ...EMPTY_SUMMARY,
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
        ...EMPTY_SUMMARY,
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

  it("falls back to lowercase raw labels for unknown Paseo tools without colliding with known tools", async () => {
    await loadLocale("zh-CN");
    const t = i18n.getFixedT("zh-CN");
    const result = formatOverviewSummaryLabel(
      {
        ...EMPTY_SUMMARY,
        readFileCount: 1,
        paseoActions: [
          { kind: "unknown", label: "List worktrees", count: 1 },
          { kind: "unknown", label: "toString", count: 2 },
        ],
      },
      t,
    );

    expect(result).toBe("读取了 1 个文件, list worktrees, 并 tostring ×2");
  });

  it("returns the localized thought label when only reasoning is present", async () => {
    await loadLocale("zh-CN");
    const t = i18n.getFixedT("zh-CN");
    expect(formatOverviewSummaryLabel({ ...EMPTY_SUMMARY, thoughtCount: 2 }, t)).toBe("已思考");
  });
});
