import {
  getPaseoToolActionLabel,
  PASEO_TOOL_NAMES,
} from "@getpaseo/protocol/paseo-tool-presentation/index";
import { createInstance } from "i18next";
import { describe, expect, it } from "vitest";
import type { SupportedLocale } from "@/i18n/locales";
import { ar } from "@/i18n/resources/ar";
import { en } from "@/i18n/resources/en";
import { es } from "@/i18n/resources/es";
import { fr } from "@/i18n/resources/fr";
import { ja } from "@/i18n/resources/ja";
import { ko } from "@/i18n/resources/ko";
import { paseoToolActions } from "@/i18n/resources/paseo-tool-actions";
import { ptBR } from "@/i18n/resources/pt-BR";
import { ru } from "@/i18n/resources/ru";
import { zhCN } from "@/i18n/resources/zh-CN";
import { formatOverviewSummaryLabel } from "./label";
import type { OverviewSummary } from "./model";

const EMPTY_SUMMARY: OverviewSummary = {
  thoughtCount: 0,
  editedFileCount: 0,
  commandCount: 0,
  readFileCount: 0,
  searchCount: 0,
  otherToolCount: 0,
  paseoActions: {},
};

const ALL_RESOURCES: Record<SupportedLocale, object> = {
  en,
  ar,
  es,
  fr,
  ja,
  ko,
  "pt-BR": ptBR,
  ru,
  "zh-CN": zhCN,
};

async function createTranslator(locale: SupportedLocale) {
  const instance = createInstance();
  await instance.init({
    compatibilityJSON: "v4",
    lng: locale,
    fallbackLng: "en",
    resources: {
      [locale]: { translation: ALL_RESOURCES[locale] },
      en: { translation: en },
    },
    interpolation: { escapeValue: false },
  });
  return instance.getFixedT(locale);
}

describe("formatOverviewSummaryLabel", () => {
  it("keeps every Paseo tool completed label unique and matched to English resource strings", () => {
    const seen = new Set<string>();
    for (const toolName of PASEO_TOOL_NAMES) {
      const completedLabel = getPaseoToolActionLabel(`paseo.${toolName}`);
      expect(completedLabel, `missing action label for ${toolName}`).toBeTruthy();
      if (!completedLabel) continue;
      expect(seen.has(completedLabel), `duplicate completedLabel: ${completedLabel}`).toBe(false);
      seen.add(completedLabel);
      expect(paseoToolActions.en[toolName]).toBe(completedLabel.toLowerCase());
    }
  });

  it("localizes Paseo action labels across every supported non-English locale", async () => {
    const summary: OverviewSummary = {
      ...EMPTY_SUMMARY,
      readFileCount: 1,
      paseoActions: {
        "Checked agent": 1,
        "Read agent activity": 2,
      },
    };

    const nonEnglishLocales = Object.keys(ALL_RESOURCES).filter(
      (locale): locale is Exclude<SupportedLocale, "en"> => locale !== "en",
    );

    for (const locale of nonEnglishLocales) {
      const t = await createTranslator(locale);
      const result = formatOverviewSummaryLabel(summary, t);
      expect(result, locale).not.toContain("checked agent");
      expect(result, locale).not.toContain("read agent activity");
      expect(result, locale).toContain(paseoToolActions[locale].get_agent_status);
      expect(result, locale).toContain(`${paseoToolActions[locale].get_agent_activity} ×2`);
    }
  });

  it("keeps English formatting identical to the previous behavior", async () => {
    const t = await createTranslator("en");
    const result = formatOverviewSummaryLabel(
      {
        ...EMPTY_SUMMARY,
        readFileCount: 1,
        paseoActions: {
          "Checked agent": 1,
          "Read agent activity": 2,
        },
      },
      t,
    );

    expect(result).toBe("Read 1 file, checked agent, and read agent activity ×2");
  });

  it("falls back to lowercase raw labels for unknown Paseo tools without prototype collisions", async () => {
    const t = await createTranslator("zh-CN");
    const result = formatOverviewSummaryLabel(
      {
        ...EMPTY_SUMMARY,
        readFileCount: 1,
        paseoActions: {
          "List worktrees": 1,
          toString: 2,
        },
      },
      t,
    );

    expect(result).toBe("读取了 1 个文件, list worktrees, 并 tostring ×2");
  });

  it("returns the localized thought label when only reasoning is present", async () => {
    const t = await createTranslator("zh-CN");
    expect(formatOverviewSummaryLabel({ ...EMPTY_SUMMARY, thoughtCount: 2 }, t)).toBe("已思考");
  });
});
