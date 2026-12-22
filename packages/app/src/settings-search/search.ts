import type { ComponentType } from "react";
import type { TFunction } from "i18next";
import {
  compareCommandCenterScores,
  scoreSearchFields,
  type CommandCenterScore,
} from "@/command-center/results";
import {
  DEFAULT_LOCALE,
  LANGUAGE_OPTIONS,
  formatLanguageOptionLabel,
  type SupportedLocale,
} from "@/i18n/locales";
import {
  HOST_SECTION_ITEMS,
  SIDEBAR_SECTION_ITEMS,
  isSectionAvailable,
} from "@/screens/settings/section-items";
import {
  SETTINGS_CATALOG,
  type SettingsCatalogEntry,
  type SettingsCatalogLabel,
  type SettingsSearchEnvironment,
  type SettingsSearchPage,
} from "./catalog";
import type { SettingsRevealMatch } from "./reveal";

export interface SettingsSearchItem {
  id: string;
  page: SettingsSearchPage;
  title: string;
  /** The page the setting is on. Null for a page itself. */
  pageTitle: string | null;
  icon: ComponentType<{ size: number; color: string }>;
  /** How the page finds the row to bring into view. Null for a page itself. */
  revealMatch: SettingsRevealMatch | null;
  /** Collapsible group to expand before revealing the row. */
  expandGroupId?: string;
  /** Matched but not shown: options, the section, and the English names. */
  keywords: readonly string[];
}

interface SettingsSearchPageItem {
  page: SettingsSearchPage;
  labelKey: string;
  icon: SettingsSearchItem["icon"];
}

export interface BuildSettingsSearchItemsInput {
  environment: SettingsSearchEnvironment;
  t: TFunction;
  /** English is always bundled, so its names match in every app language. */
  tEnglish: TFunction;
  locale?: SupportedLocale;
}

function listPages(environment: SettingsSearchEnvironment): SettingsSearchPageItem[] {
  const appPages = SIDEBAR_SECTION_ITEMS.filter((item) =>
    isSectionAvailable(item, environment.isDesktopApp, environment.hardwareKeyboardPresent),
  ).map(({ id, labelKey, icon }) => ({
    page: { scope: "app" as const, section: id },
    labelKey,
    icon,
  }));
  if (!environment.hasHost) return appPages;
  const hostPages = HOST_SECTION_ITEMS.filter(
    (item) => item.id !== "mcp-server" || environment.supportsHostFeature("mcpServer"),
  ).map(({ id, labelKey, icon }) => ({
    page: { scope: "host" as const, section: id },
    labelKey,
    icon,
  }));
  return [...appPages, ...hostPages];
}

function isOnPage(entry: SettingsCatalogEntry, page: SettingsSearchPage): boolean {
  return entry.page.scope === page.scope && entry.page.section === page.section;
}

function entryIdSuffix(label: SettingsCatalogLabel): string {
  return label.kind === "i18n" ? label.key : label.text;
}

function resolveLabelText(label: SettingsCatalogLabel, translate: TFunction): string {
  return label.kind === "i18n" ? translate(label.key) : label.text;
}

function languageMenuKeywords(
  activeLocale: SupportedLocale,
  t: TFunction,
  tEnglish: TFunction,
): string[] {
  const systemLabel = t("settings.general.language.options.system");
  const englishSystemLabel = tEnglish("settings.general.language.options.system");
  const keywords: string[] = [];
  for (const option of LANGUAGE_OPTIONS) {
    keywords.push(formatLanguageOptionLabel(option, activeLocale, systemLabel));
    if (activeLocale !== "en") {
      keywords.push(formatLanguageOptionLabel(option, "en", englishSystemLabel));
    }
  }
  return keywords;
}

function buildSettingItem(
  entry: SettingsCatalogEntry,
  pageItem: SettingsSearchItem,
  pageLabelKey: string,
  input: BuildSettingsSearchItemsInput,
  values: { modifier: string },
  activeLocale: SupportedLocale,
): SettingsSearchItem {
  const { t, tEnglish } = input;
  const title = resolveLabelText(entry.label, t);
  const englishTitle = resolveLabelText(entry.label, tEnglish);
  const hiddenKeys = (entry.optionKeys ?? []).concat(entry.sectionKey ?? []);
  const translatedHidden = hiddenKeys.flatMap((key) => [t(key, values), tEnglish(key, values)]);
  const extraKeywords = entry.extraKeywords ?? [];
  const languageExtras =
    entry.label.kind === "i18n" && entry.label.key === "settings.general.language.label"
      ? languageMenuKeywords(activeLocale, t, tEnglish)
      : [];
  const revealMatch: SettingsRevealMatch =
    entry.revealId !== undefined
      ? { kind: "id", id: entry.revealId }
      : { kind: "label", label: title };
  return {
    id: `${pageItem.id}/${entryIdSuffix(entry.label)}`,
    page: entry.page,
    title,
    pageTitle: pageItem.title,
    icon: pageItem.icon,
    revealMatch,
    expandGroupId: entry.expandGroupId,
    keywords: [
      englishTitle,
      tEnglish(pageLabelKey),
      ...translatedHidden,
      ...extraKeywords,
      ...languageExtras,
    ],
  };
}

export function buildSettingsSearchItems(
  input: BuildSettingsSearchItemsInput,
): SettingsSearchItem[] {
  const { environment, t, tEnglish } = input;
  const activeLocale = input.locale ?? DEFAULT_LOCALE;
  const values = { modifier: environment.sendModifier };

  return listPages(environment).flatMap(({ page, labelKey: pageLabelKey, icon }) => {
    const pageTitle = t(pageLabelKey);
    const pageItem: SettingsSearchItem = {
      id: `${page.scope}/${page.section}`,
      page,
      title: pageTitle,
      pageTitle: null,
      icon,
      revealMatch: null,
      keywords: [tEnglish(pageLabelKey)],
    };
    const entries = SETTINGS_CATALOG.filter(
      (entry) =>
        isOnPage(entry, page) && (entry.isShown === undefined || entry.isShown(environment)),
    );
    const settingItems = entries.map((entry) =>
      buildSettingItem(entry, pageItem, pageLabelKey, input, values, activeLocale),
    );
    return [pageItem].concat(settingItems);
  });
}

interface ScoredItem {
  item: SettingsSearchItem;
  score: CommandCenterScore;
}

/** Ranks the way the Command Center does, so both searches order settings alike. */
export function searchSettings(
  items: readonly SettingsSearchItem[],
  query: string,
): SettingsSearchItem[] {
  if (!query.trim()) return [];
  const matches = items.flatMap((item): ScoredItem[] => {
    const visible = item.pageTitle === null ? [item.title] : [item.title, item.pageTitle];
    const score = scoreSearchFields(query, { visible, hidden: item.keywords });
    return score ? [{ item, score }] : [];
  });
  matches.sort((left, right) => compareCommandCenterScores(left.score, right.score));
  return matches.map(({ item }) => item);
}
