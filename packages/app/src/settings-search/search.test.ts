import { createInstance } from "i18next";
import { describe, expect, it } from "vitest";
import { ar } from "@/i18n/resources/ar";
import { en } from "@/i18n/resources/en";
import { es } from "@/i18n/resources/es";
import { fr } from "@/i18n/resources/fr";
import { ja } from "@/i18n/resources/ja";
import { ko } from "@/i18n/resources/ko";
import { ptBR } from "@/i18n/resources/pt-BR";
import { ru } from "@/i18n/resources/ru";
import { zhCN } from "@/i18n/resources/zh-CN";
import type { SupportedLocale } from "@/i18n/locales";
import { SETTINGS_CATALOG, type SettingsSearchEnvironment } from "./catalog";
import { buildSettingsSearchItems, searchSettings } from "./search";

const locales = { ar, en, es, fr, ja, ko, "pt-BR": ptBR, ru, "zh-CN": zhCN };

const i18n = createInstance();
void i18n.init({
  lng: "en",
  fallbackLng: "en",
  resources: Object.fromEntries(
    Object.entries(locales).map(([locale, translation]) => [locale, { translation }]),
  ),
  initAsync: false,
});

const desktop: SettingsSearchEnvironment = {
  isDesktopApp: true,
  isWeb: true,
  isWideLayout: true,
  hardwareKeyboardPresent: true,
  sendShortcutConfigurable: true,
  pushNotifications: false,
  hasExternalAppLinks: true,
  canEnableBuiltInDaemon: false,
  sendModifier: "⌘",
  hasHost: true,
  hostConnected: true,
  isLocalHost: true,
  canManageAccess: true,
  canManageDaemon: true,
  canUpdateRemoteDaemon: false,
  hasPreferredMetadataModel: false,
  mcpServerAuthOpen: true,
  hasMcpServerUrls: true,
  hasMcpCustomUrl: false,
  supportsHostFeature: () => true,
};

const phone: SettingsSearchEnvironment = {
  ...desktop,
  isDesktopApp: false,
  isWeb: false,
  isWideLayout: false,
  hardwareKeyboardPresent: false,
  sendShortcutConfigurable: false,
  pushNotifications: true,
  hasExternalAppLinks: true,
  isLocalHost: false,
};

interface SearchInput {
  locale: SupportedLocale;
  environment: SettingsSearchEnvironment;
}

function titles(
  query: string,
  { locale = "en", environment = desktop }: Partial<SearchInput> = {},
): string[] {
  const items = buildSettingsSearchItems({
    environment,
    t: i18n.getFixedT(locale),
    tEnglish: i18n.getFixedT("en"),
    locale,
  });
  return searchSettings(items, query).map((item) => item.title);
}

function repeatedRevealTargets(
  locale: SupportedLocale,
  environment: SettingsSearchEnvironment,
): string[] {
  const items = buildSettingsSearchItems({
    environment,
    t: i18n.getFixedT(locale),
    tEnglish: i18n.getFixedT("en"),
    locale,
  });
  const places = items
    .filter((item) => item.revealMatch !== null)
    .map((item) => {
      const match = item.revealMatch!;
      const target = match.kind === "id" ? `id:${match.id}` : `label:${match.label}`;
      return `${item.page.scope}/${item.page.section}/${target}`;
    });
  return places.filter((place, index) => places.indexOf(place) !== index);
}

describe("settings search", () => {
  it("finds a setting by the words of its label, in any order", () => {
    expect(titles("code size")).toEqual(["Code size"]);
    expect(titles("size code")).toEqual(["Code size"]);
  });

  it("finds a setting by one of its option labels", () => {
    expect(titles("steer")).toEqual(["Default send"]);
    expect(titles("⌘+enter")).toEqual(["Send shortcut"]);
    expect(titles("dracula")).toEqual(["Highlight theme"]);
    expect(titles("한국어")).toEqual(["Language"]);
    expect(titles("manual")).toEqual(["Model selection"]);
  });

  it("finds the settings of a section by the section's name", () => {
    expect(titles("fonts")).toEqual([
      "Interface font",
      "Interface size",
      "Content size",
      "Code font",
      "Code size",
    ]);
  });

  it("ranks a setting whose label matches ahead of one that matches through an option", () => {
    expect(titles("language")[0]).toBe("Language");
    expect(titles("theme")[0]).toBe("Theme");
  });

  it("lists a page itself", () => {
    expect(titles("shortcuts")).toContain("Shortcuts");
  });

  it("matches the app language and English", () => {
    expect(titles("코드 크기", { locale: "ko" })).toEqual([ko.settings.appearance.fonts.codeSize]);
    expect(titles("code size", { locale: "ko" })).toEqual([ko.settings.appearance.fonts.codeSize]);
    expect(titles("日本語", { locale: "ko" })).toEqual([ko.settings.general.language.label]);
  });

  it("returns nothing for a blank query or no match", () => {
    expect(titles("  ")).toEqual([]);
    expect(titles("zzzz")).toEqual([]);
  });

  it("includes mobile external app links and agent errored notifications", () => {
    expect(titles("external app links", { environment: phone })).toEqual(["External app links"]);
    expect(titles("agent errored")).toEqual(["Agent errored"]);
  });

  it("leaves out settings the device does not show", () => {
    expect(titles("release channel")).toEqual(["Release channel"]);
    expect(titles("release channel", { environment: phone })).toEqual([]);
    expect(titles("vim", { environment: phone })).toEqual([]);
    expect(titles("shortcuts", { environment: phone })).toEqual([]);
    expect(titles("hide notification previews", { environment: phone })).toEqual([
      "Hide notification previews",
    ]);
    expect(titles("usage", { environment: desktop })).toContain("Usage");
    expect(titles("usage", { environment: phone })).toEqual(["Usage"]);
  });

  it("keeps offline local daemon management and conditional daemon rows accurate", () => {
    const offlineLocal = { ...desktop, hostConnected: false, isLocalHost: true };
    expect(titles("system prompt", { environment: offlineLocal })).toEqual([]);
    expect(titles("keep running", { environment: offlineLocal })).toEqual([
      "Keep daemon running after quit",
    ]);
    expect(titles("restart daemon", { environment: offlineLocal })).toEqual(["Restart daemon"]);
    expect(
      titles("enable built-in daemon", {
        environment: { ...desktop, canEnableBuiltInDaemon: true },
      }),
    ).toEqual(["Enable built-in daemon"]);
    expect(
      titles("update daemon", {
        environment: { ...desktop, isLocalHost: false, canUpdateRemoteDaemon: true },
      }),
    ).toEqual(["Update daemon"]);
  });

  it("gates tools, skills, workspaces, voice, devices, and MCP Server by capabilities", () => {
    const legacyHost: SettingsSearchEnvironment = {
      ...desktop,
      supportsHostFeature: () => false,
    };
    expect(titles("release idle agents", { environment: legacyHost })).toEqual([]);
    expect(titles("pr watching", { environment: desktop })).toEqual(["PR watching"]);
    expect(titles("pr watching", { environment: legacyHost })).toEqual([]);
    expect(titles("browser", { environment: legacyHost })).toContain("Browser");
    expect(titles("paseo skills", { environment: desktop })).toEqual(["Paseo skills"]);
    expect(titles("paseo skills", { environment: legacyHost })).toEqual([]);

    expect(titles("instructions", { environment: desktop })).toContain("Instructions");
    expect(titles("instructions", { environment: legacyHost })).not.toContain("Instructions");
    expect(
      titles("model", { environment: { ...desktop, hasPreferredMetadataModel: true } }),
    ).toContain("Model");
    expect(
      titles("model", { environment: { ...desktop, hasPreferredMetadataModel: false } }),
    ).not.toContain("Model");

    expect(titles("speech-to-text", { environment: desktop })).toEqual(["Speech-to-text"]);

    const collaborator = { ...desktop, canManageAccess: false, canManageDaemon: false };
    expect(titles("enable access control", { environment: desktop })).toEqual([
      "Enable access control",
    ]);
    expect(titles("enable access control", { environment: collaborator })).toEqual([]);
    expect(titles("tailscale", { environment: desktop })).toEqual(["Tailscale"]);
    expect(titles("tailscale", { environment: collaborator })).toEqual([]);

    expect(titles("bearer tokens", { environment: desktop })).toEqual(["Bearer tokens"]);
    expect(titles("bearer tokens", { environment: collaborator })).toEqual([]);
    expect(titles("oauth", { environment: desktop })).toEqual(["OAuth"]);
    expect(titles("default access", { environment: desktop })).toEqual(["Default access"]);
    expect(
      titles("default access", { environment: { ...desktop, mcpServerAuthOpen: false } }),
    ).toEqual([]);
  });
});

describe("settings catalog", () => {
  const environments: SettingsSearchEnvironment[] = [
    desktop,
    phone,
    {
      ...desktop,
      isLocalHost: false,
      canUpdateRemoteDaemon: true,
      hasPreferredMetadataModel: true,
    },
    { ...desktop, hasMcpCustomUrl: true, canEnableBuiltInDaemon: true },
    { ...desktop, supportsHostFeature: () => false },
  ];

  it("names every entry with an existing string", () => {
    const keys = SETTINGS_CATALOG.flatMap((entry) => {
      const labelKeys = entry.label.kind === "i18n" ? [entry.label.key] : [];
      return labelKeys.concat(entry.sectionKey ?? [], entry.optionKeys ?? []);
    });
    const missing = keys.filter((key) => !i18n.exists(key));
    expect(missing).toEqual([]);
  });

  // Every entry on a page resolves to a unique reveal target (either stable id or translated label).
  it.each(Object.keys(locales) as SupportedLocale[])(
    "targets settings uniquely within a page in %s",
    (locale) => {
      expect(
        environments.flatMap((environment) => repeatedRevealTargets(locale, environment)),
      ).toEqual([]);
    },
  );
});
