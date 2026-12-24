import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createInstance } from "i18next";
import { describe, expect, it } from "vitest";
import type { SupportedLocale } from "./locales";
import { ar } from "./resources/ar";
import { en } from "./resources/en";
import { es } from "./resources/es";
import { fr } from "./resources/fr";
import { ja } from "./resources/ja";
import { ko } from "./resources/ko";
import { ptBR } from "./resources/pt-BR";
import { ru } from "./resources/ru";
import { zhCN } from "./resources/zh-CN";

const locales = { ar, es, fr, ja, ko, "pt-BR": ptBR, ru, "zh-CN": zhCN } satisfies Record<
  Exclude<SupportedLocale, "en">,
  unknown
>;

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) {
    return [prefix];
  }

  const entries = Object.entries(value);
  return entries.flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

const pluralSuffixPattern = /_(zero|one|two|few|many|other)$/;
const arabicPluralSuffixes = ["zero", "one", "two", "few", "many", "other"] as const;
const arabicProviderUsagePluralKeys = [
  "providerUsage.duration.days",
  "providerUsage.duration.hours",
  "providerUsage.duration.minutes",
  "providerUsage.timing.daysAgo",
  "providerUsage.timing.hoursAgo",
  "providerUsage.timing.minutesAgo",
] as const;

function canonicalKeys(value: unknown): string[] {
  const keys = flattenKeys(value);
  const keySet = new Set(keys);
  return [
    ...new Set(
      keys.map((key) => {
        const baseKey = key.replace(pluralSuffixPattern, "");
        const isPluralForm =
          baseKey !== key && (keySet.has(baseKey) || keySet.has(`${baseKey}_other`));
        return isPluralForm ? baseKey : key;
      }),
    ),
  ].sort();
}

function flattenStrings(value: unknown, prefix = ""): Record<string, string> {
  if (typeof value === "string") {
    return { [prefix]: value };
  }
  if (typeof value !== "object" || value === null) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) =>
      Object.entries(flattenStrings(child, prefix ? `${prefix}.${key}` : key)),
    ),
  );
}

function countMatchingEnglishStrings(resource: unknown): number {
  const englishStrings = flattenStrings(en);
  const localeStrings = flattenStrings(resource);
  return Object.entries(englishStrings).filter(([key, value]) => localeStrings[key] === value)
    .length;
}

function findInterpolationMismatches(resource: unknown): string[] {
  const interpolationPattern = /\{\{[^}]+\}\}/g;
  const englishStrings = flattenStrings(en);
  const localeStrings = flattenStrings(resource);
  return Object.entries(englishStrings).flatMap(([key, value]) => {
    const expected = [...value.matchAll(interpolationPattern)].map((match) => match[0]).sort();
    const actual = [...(localeStrings[key] ?? "").matchAll(interpolationPattern)]
      .map((match) => match[0])
      .sort();
    return expected.join("|") === actual.join("|")
      ? []
      : [`${key}: ${expected.join(", ")} -> ${actual.join(", ")}`];
  });
}

// The plural forms a language uses for the counts 0 to 120 that an English counted string lacks.
// i18next falls back to English for a count whose form is missing.
function findMissingPluralForms(locale: string, resource: unknown): string[] {
  const keys = new Set(flattenKeys(resource));
  const rules = new Intl.PluralRules(locale);
  const categories = new Set<string>();
  for (let count = 0; count <= 120; count++) {
    categories.add(rules.select(count));
  }

  const missing: string[] = [];
  for (const englishKey of flattenKeys(en)) {
    const key = englishKey.replace(pluralSuffixPattern, "");
    if (key === englishKey || keys.has(key)) {
      continue;
    }
    for (const category of categories) {
      const form = `${locale} ${key}_${category}`;
      if (!keys.has(`${key}_${category}`) && !missing.includes(form)) {
        missing.push(form);
      }
    }
  }
  return missing;
}

const appSourceRoot = join(__dirname, "..");
const untranslatedConnectionErrors = [
  "Daemon unavailable",
  "Daemon client unavailable",
  "Daemon client not available",
  "Daemon client is disconnected",
  "Host is not connected",
] as const;
const untranslatedLocalFallbacks = [
  "No file found for ",
  "Unable to load pull request status",
  "Unable to load pull request activity",
  "An unexpected error occurred while handling dictation.",
  "Unable to load desktop settings.",
  "Unable to save desktop settings.",
] as const;

const pullRequestPanelSources = [
  "git/pull-request-panel/pane.tsx",
  "git/pull-request-panel/data.ts",
  "git/pull-request-panel/checks-section.tsx",
  "components/sidebar/workspaces/internal/sidebar-header.tsx",
] as const;
const untranslatedPullRequestPanelLabels = [
  "Activity",
  "No activity yet",
  "Add all to chat",
  "Add to chat",
  "Adding...",
  "Comment actions",
  "Thread actions",
  "Commented",
  "Approved",
  "Requested changes",
  "Reviewed",
  "Draft",
  "Merged",
  "Closed",
  "Open",
  "Resolved",
  "Outdated",
] as const;

function findUntranslatedPullRequestPanelLabels(): string[] {
  return pullRequestPanelSources.flatMap((source) => {
    const contents = readFileSync(join(appSourceRoot, source), "utf8");
    const matches: string[] = untranslatedPullRequestPanelLabels.filter(
      (text) => contents.includes(`"${text}"`) || new RegExp(`>\\s*${text}\\s*<`).test(contents),
    );
    if (contents.includes("} group`")) {
      matches.push("group");
    }
    return matches.length === 0 ? [] : [`${source}: ${matches.join(", ")}`];
  });
}

function collectSourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "i18n") {
        return [];
      }
      return collectSourceFiles(path);
    }
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\./.test(entry.name)) {
      return [];
    }
    return [path];
  });
}

let appSources: { path: string; contents: string }[] | undefined;

function readAppSources(): { path: string; contents: string }[] {
  appSources ??= collectSourceFiles(appSourceRoot).map((path) => ({
    path: relative(appSourceRoot, path),
    contents: readFileSync(path, "utf8"),
  }));
  return appSources;
}

function findUntranslatedConnectionErrors(): string[] {
  return readAppSources().flatMap(({ path, contents }) => {
    const matches = [...untranslatedConnectionErrors, ...untranslatedLocalFallbacks].filter(
      (text) => contents.includes(`"${text}"`) || contents.includes(`\`${text}`),
    );
    if (matches.length === 0) {
      return [];
    }
    return [`${path}: ${matches.join(", ")}`];
  });
}

/** i18next renders an unknown key as the key itself, so a typo reaches the user as text. */
function findUnknownTranslationKeys(): string[] {
  const known = new Set(canonicalKeys(en));
  return readAppSources().flatMap(({ path, contents }) =>
    Array.from(contents.matchAll(/\bt\(\s*"([^"]+)"/g), ([, key]) => key)
      .filter((key) => !known.has(key))
      .map((key) => `${path}: ${key}`),
  );
}

describe("translation resources", () => {
  it("keeps all supported language keys in sync with English", () => {
    const englishKeys = canonicalKeys(en);
    expect(canonicalKeys(ar)).toEqual(englishKeys);
    expect(canonicalKeys(es)).toEqual(englishKeys);
    expect(canonicalKeys(fr)).toEqual(englishKeys);
    expect(canonicalKeys(ja)).toEqual(englishKeys);
    expect(canonicalKeys(ko)).toEqual(englishKeys);
    expect(canonicalKeys(ptBR)).toEqual(englishKeys);
    expect(canonicalKeys(ru)).toEqual(englishKeys);
    expect(canonicalKeys(zhCN)).toEqual(englishKeys);
  });

  it("describes uncommitted changes in the Russian archive setting", () => {
    expect(ru.settings.host.workspaces.archiveAfterMerge.description).toContain(
      "без незафиксированных изменений",
    );
  });

  it("translates the desktop Open location settings into Russian", () => {
    const english = flattenStrings(en.settings.layout.openInSidePane);
    const russian = flattenStrings(ru.settings.layout.openInSidePane);
    const untranslated = Object.keys(english).filter((key) => russian[key] === english[key]);

    expect(untranslated).toEqual([]);
    expect(ru.settings.layout.openInSidePane.sources.diffFiles.label).toBe(
      "Открытие исходного файла из просмотра изменений",
    );
  });

  it("includes every Arabic form for provider-usage durations", () => {
    const arabicStrings = flattenStrings(ar);
    for (const key of arabicProviderUsagePluralKeys) {
      for (const suffix of arabicPluralSuffixes) {
        expect(arabicStrings[`${key}_${suffix}`]).toBeTypeOf("string");
      }
    }
  });

  it("says the heartbeat count in the selected language for every count", async () => {
    const i18n = createInstance();
    await i18n.init({
      compatibilityJSON: "v4",
      fallbackLng: "en",
      resources: Object.fromEntries(
        Object.entries({ en, ...locales }).map(([locale, resource]) => [
          locale,
          { translation: resource },
        ]),
      ),
    });
    const english = i18n.getFixedT("en");
    for (const locale of Object.keys(locales)) {
      const t = i18n.getFixedT(locale);
      for (let count = 0; count <= 120; count++) {
        expect(t("sidebar.heartbeatCount", { count }), `${locale} ${count}`).not.toBe(
          english("sidebar.heartbeatCount", { count }),
        );
      }
    }
  });

  it("resolves all Arabic and Russian plural forms for project and label counts", async () => {
    const i18n = createInstance();
    await i18n.init({
      compatibilityJSON: "v4",
      fallbackLng: "en",
      resources: {
        en: { translation: en },
        ar: { translation: ar },
        ru: { translation: ru },
      },
    });
    const english = i18n.getFixedT("en");
    const keys = [
      "sidebar.project.confirmations.workspaceCount",
      "sidebar.project.confirmations.agentCount",
      "sidebar.project.confirmations.runningAgentCount",
      "workspaceLabels.manage.deleteMessage",
      "onboarding.setup.steps.projects.suggestions.addSelected",
      "workspace.tabs.confirmations.bulkUnsaved",
      "workspace.tabs.confirmations.bulk.archiveAgents",
      "workspace.tabs.confirmations.bulk.closeTerminals",
      "workspace.tabs.confirmations.bulk.closeTabs",
      "devices.relay.turnOff.deviceCount",
      "devices.relay.server.deviceCount",
    ] as const;

    const arabic = i18n.getFixedT("ar");
    const russian = i18n.getFixedT("ru");
    for (const key of keys) {
      for (let count = 0; count <= 120; count++) {
        expect(arabic(key, { count }), `ar ${key} ${count}`).not.toBe(english(key, { count }));
        expect(arabic(key, { count }), `ar ${key} ${count}`).toMatch(/[\u0600-\u06FF]/);
        expect(russian(key, { count }), `ru ${key} ${count}`).not.toBe(english(key, { count }));
        expect(russian(key, { count }), `ru ${key} ${count}`).toMatch(/[\u0400-\u04FF]/);
      }
    }
  });

  it("gives every counted string the plural forms its language uses", () => {
    const missing = Object.entries(locales).flatMap(([locale, resource]) =>
      findMissingPluralForms(locale, resource),
    );
    expect(missing).toEqual([]);
  });

  it("keeps non-English supported languages translated beyond fallback labels", () => {
    const totalStrings = Object.keys(flattenStrings(en)).length;
    const maxFallbackStrings = Math.floor(totalStrings * 0.25);
    expect(countMatchingEnglishStrings(ar)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(es)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(fr)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(ja)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(ko)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(ptBR)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(ru)).toBeLessThan(maxFallbackStrings);
    expect(countMatchingEnglishStrings(zhCN)).toBeLessThan(maxFallbackStrings);
  });

  it("identifies the host in Chinese skill availability and deletion messages", () => {
    const skills = zhCN.settings.host.skills;
    expect(skills.chooseEmpty).toContain("此主机");
    expect(skills.uninstallMessage).toContain("此主机上的");
    expect(skills.removeMessage).toContain("此主机上的");
  });

  it("uses Chinese agent terminology for both send shortcuts in every mode", () => {
    const { descriptions, commandEnterDescriptions } = zhCN.settings.general.defaultSend;
    for (const guidance of [descriptions, commandEnterDescriptions]) {
      for (const text of Object.values(guidance)) {
        expect(text).toContain("智能体运行时");
      }
    }
  });

  it("uses 智能体 in loading messages and parent agent navigation", () => {
    const { loadingAgent, loadingHistory } = zhCN.agentPanel.states;
    const { backToParent, parentAgent, openParent } = zhCN.subagents.parent;
    for (const label of [loadingAgent, loadingHistory, backToParent, parentAgent, openParent]) {
      expect(label).toContain("智能体");
    }
  });

  it("translates generic product terms inside Chinese sentences", () => {
    const untranslated = Object.entries(flattenStrings(zhCN))
      .filter(([, text]) =>
        /(?<![-{])\b(?:agent|host|provider|model|workspace|project|push|(?:pull|merge) requests?)\b/i.test(
          text,
        ),
      )
      .map(([key]) => key);
    expect(untranslated).toEqual([]);
  });

  it("limits Chinese English matches to names, identifiers, and command examples", () => {
    const englishStrings = flattenStrings(en);
    const chineseStrings = flattenStrings(zhCN);
    const matchingKeys = Object.entries(englishStrings)
      .filter(([key, value]) => chineseStrings[key] === value)
      .map(([key]) => key)
      .sort();

    expect(matchingKeys).toEqual(
      [
        "desktop.daemon.status.pid",
        "devices.auth.hub",
        "devices.kind.hub",
        "devices.transport.hub",
        "devices.transport.tailscale",
        "mcpServer.auth.oauth",
        "mcpServer.connect.url",
        "mcpServer.urls.customUrlPlaceholder",
        "message.backgroundWork.shell",
        "newWorkspace.worktreePicker.title",
        "onboarding.setup.steps.phone.appStore",
        "onboarding.setup.steps.phone.googlePlay",
        "onboarding.setup.title",
        "pairing.direct.errors.noAdditionalDetails",
        "pairing.direct.modes.uri",
        "panels.file.filePanels.builtin.html",
        "panels.file.filePanels.builtin.markdown",
        "panels.file.filePanels.builtin.owner",
        "panels.file.filePanels.option",
        "providerCatalog.types.acp",
        "providerUsage.timing.resetsAtWeekday",
        "settings.about.releaseChannel.nightly",
        "settings.appearance.theme.options.claude",
        "settings.appearance.theme.options.ghostty",
        "settings.appearance.theme.options.midnight",
        "settings.appearance.theme.options.nikus",
        "settings.appearance.theme.options.zinc",
        "settings.general.language.options.en",
        "settings.general.sendShortcut.options.enter",
        "settings.general.sendShortcut.options.mod-enter",
        "settings.host.appearance.preview.workspaceName",
        "settings.host.connectionKinds.ssh",
        "settings.host.connectionKinds.tailscale",
        "settings.host.terminalProfiles.argsPlaceholder",
        "settings.host.terminalProfiles.commandPlaceholder",
        "settings.host.terminalProfiles.namePlaceholder",
        "settings.plugins.gallery.actions.sponsorPlatforms.buymeacoffee",
        "settings.plugins.gallery.details.platformNames.android",
        "settings.plugins.gallery.details.platformNames.ios",
        "settings.shortcuts.sections.git",
        "settings.voice.openai.keyPlaceholder",
        "settings.voice.providers.openai",
        "sidebar.help.appName",
        "sidebar.help.discord",
        "workspaceSwitcher.hints.cycleKey",
      ].sort(),
    );
  });

  it("localizes the pull request empty state in every supported language", () => {
    for (const resource of [ar, es, fr, ja, ko, ptBR, ru, zhCN]) {
      expect(resource.panels.pullRequest.emptyTitle).not.toBe(en.panels.pullRequest.emptyTitle);
      expect(resource.panels.pullRequest.emptyDescription).not.toBe(
        en.panels.pullRequest.emptyDescription,
      );
    }
  });

  it("distinguishes Git stashing from staging in Chinese action and restore guidance", () => {
    const unavailable = zhCN.workspace.git.actions.unavailable;
    const branchSwitcher = zhCN.branchSwitcher;
    const stashGuidance = [
      unavailable.pullDirty,
      unavailable.mergeDirty,
      unavailable.updateDirty,
      branchSwitcher.uncommittedMessage,
      branchSwitcher.stashAndSwitch,
      branchSwitcher.failedToStash,
      branchSwitcher.restoreStashTitle,
      branchSwitcher.restoreStashMessage,
      branchSwitcher.stashRestored,
    ];

    for (const label of stashGuidance) {
      expect(label).toContain("贮藏（stash）");
      expect(label).not.toContain("暂存");
    }
  });

  it("preserves interpolation placeholders in every language", () => {
    expect(findInterpolationMismatches(ar)).toEqual([]);
    expect(findInterpolationMismatches(es)).toEqual([]);
    expect(findInterpolationMismatches(fr)).toEqual([]);
    expect(findInterpolationMismatches(ja)).toEqual([]);
    expect(findInterpolationMismatches(ko)).toEqual([]);
    expect(findInterpolationMismatches(ptBR)).toEqual([]);
    expect(findInterpolationMismatches(ru)).toEqual([]);
    expect(findInterpolationMismatches(zhCN)).toEqual([]);
  });

  it("keeps reported Spanish settings and scripts labels clean", () => {
    expect(es.workspace.scripts.title).toBe("Scripts");
    expect(es.settings.general.terminalScrollback.label).toBe("Historial de terminal");
    expect(es.settings.project.scripts.title).toBe("Scripts");
  });

  it("uses the Russian term for continuing a session in copied commands", () => {
    expect(ru.workspace.tabs.menu.copyResumeCommand).toBe("Копировать команду продолжения");
    expect(ru.workspace.tabs.toasts.resumeCommandCopiedLabel).toBe("команда продолжения");
  });

  it("keeps model count labels spaced around the count", () => {
    expect(ar.modelSelector.modelCountPlural).toBe("{{count}} نماذج");
    expect(es.modelSelector.modelCountPlural).toBe("{{count}} modelos");
    expect(fr.modelSelector.modelCountPlural).toBe("{{count}} modèles");
    expect(ja.modelSelector.modelCountPlural).toBe("{{count}}つのモデル");
    expect(ko.modelSelector.modelCountPlural).toBe("모델 {{count}}개");
    expect(ptBR.modelSelector.modelCountPlural).toBe("{{count}} modelos");
    expect(ru.modelSelector.modelCountPlural).toBe("{{count}} моделей");
    expect(zhCN.modelSelector.modelCountPlural).toBe("{{count}} 个模型");
    expect(ar.settings.providers.models.many).toBe("{{count}} نماذج");
    expect(es.settings.providers.models.many).toBe("{{count}} modelos");
    expect(fr.settings.providers.models.many).toBe("{{count}} modèles");
    expect(ja.settings.providers.models.many).toBe("{{count}}つのモデル");
    expect(ptBR.settings.providers.models.many).toBe("{{count}} modelos");
    expect(ru.settings.providers.models.many).toBe("{{count}} моделей");
    expect(zhCN.settings.providers.models.many).toBe("{{count}} 个模型");
  });

  it("preserves reviewed Korean status labels", () => {
    expect(ko.common.states.starting).toBe("시작 중...");
    expect(ko.desktop.daemon.status.notRunning).toBe("실행 중이 아님");
  });

  it("keeps Korean workflow and daemon warning text localized", () => {
    const english = flattenStrings(en);
    const korean = flattenStrings(ko);
    const keys = [
      "newWorkspace.tooltips.project",
      "newWorkspace.launch.commandPlaceholder",
      "newWorkspace.launch.chat",
      "newWorkspace.launch.terminal",
      "newWorkspace.launch.submit",
      "desktop.daemon.lifecycle.stopTitle",
      "desktop.daemon.lifecycle.stopMessage",
      "settings.layout.openInSidePane.sources.chatFiles.description",
      "settings.plugins.logs.errorTitle",
      "settings.host.skills.unsupported",
      "importSession.chooseHostTitle",
      "composer.input.terminalAccessibilityLabel",
    ];
    for (const key of keys) {
      expect(korean[key], key).toBeDefined();
      expect(korean[key], key).not.toBe(english[key]);
      expect(korean[key], key).toMatch(/[가-힣]/);
    }
    expect(ko.desktop.daemon.lifecycle.stopMessage).toContain("에이전트 작업이 중단");
    expect(ko.desktop.daemon.lifecycle.stopMessage.split("\n")).toHaveLength(4);
  });

  it("uses reservation wording for Korean schedule labels", () => {
    expect(ko.sidebar.sections.schedules).toBe("예약");
    expect(ko.mcpServer.presets.fullHint).toBe("워크스페이스를 만들고 보관하며 예약도 관리합니다.");
    expect(ko.settings.host.tools.groups.schedules).toEqual({
      title: "예약",
      hint: "예약 및 하트비트 생성과 관리",
    });
  });

  it("uses the French navigation and Git meanings for reported labels", () => {
    expect(fr.common.back).toBe("Retour");
    expect(fr.common.actions.back).toBe("Retour");
    expect(fr.common.actions.copy).toBe("Copier");
    expect(fr.common.states.starting).toBe("Démarrage…");
    expect(fr.common.connectionStatus.connecting).toBe("Connexion…");
    expect(fr.workspace.git.pr.sections.checks).toBe("Vérifications");
    expect(fr.sidebar.display.show.checks).toBe("Vérifications");
  });

  it("shows Open location in French", () => {
    expect(fr.settings.layout.openInSidePane.title).toBe("Emplacement d’ouverture");
  });

  it("shows the daemon stop action in French", () => {
    expect(fr.desktop.daemon.lifecycle.stop).toBe("Arrêter le daemon");
  });

  it("separates French interpolation placeholders from neighboring words", () => {
    const glued = Object.entries(flattenStrings(fr)).filter(([, value]) =>
      /\p{L}\{\{|\}\}\p{L}{2,}/u.test(value),
    );
    expect(glued).toEqual([]);
  });

  it("labels the immediate add-to-chat action without an ellipsis", () => {
    expect(en.workspace.fileActions.addToChat).toBe("Add to chat");
  });

  it("keeps pull request panel and sidebar status group labels translated", () => {
    expect(findUntranslatedPullRequestPanelLabels()).toEqual([]);
    for (const resource of [ar, es, fr, ja, ko, ptBR, ru, zhCN]) {
      const pr = resource.workspace.git.pr;
      const englishPr = en.workspace.git.pr;
      expect(pr.sections.activity).not.toBe(englishPr.sections.activity);
      expect(pr.empty.noActivity).not.toBe(englishPr.empty.noActivity);
      expect(pr.actions.addToChat).not.toBe(englishPr.actions.addToChat);
      expect(pr.actions.addAllToChat).not.toBe(englishPr.actions.addAllToChat);
      expect(pr.actions.addingToChat).not.toBe(englishPr.actions.addingToChat);
      expect(pr.accessibility.commentActions).not.toBe(englishPr.accessibility.commentActions);
      expect(pr.accessibility.threadActions).not.toBe(englishPr.accessibility.threadActions);
      for (const verb of Object.keys(englishPr.activity) as (keyof typeof englishPr.activity)[]) {
        expect(pr.activity[verb]).not.toBe(englishPr.activity[verb]);
      }
      for (const state of Object.keys(englishPr.states) as (keyof typeof englishPr.states)[]) {
        expect(pr.states[state]).not.toBe(englishPr.states[state]);
      }
      expect(pr.thread.resolved).not.toBe(englishPr.thread.resolved);
      expect(pr.thread.outdated).not.toBe(englishPr.thread.outdated);
      expect(resource.sidebar.statusGroupAccessibility).not.toBe(
        en.sidebar.statusGroupAccessibility,
      );
    }
  });

  it("keeps local connection fallback errors translated", () => {
    expect(findUntranslatedConnectionErrors()).toEqual([]);
  });

  it("only looks up keys that exist", () => {
    expect(findUnknownTranslationKeys()).toEqual([]);
  });

  it("includes shared shell keys for the Batch 1 migration", () => {
    expect(en.common.actions.back).toBe("Back");
    expect(en.common.actions.cancel).toBe("Cancel");
    expect(en.common.actions.close).toBe("Close");
    expect(en.common.actions.dismiss).toBe("Dismiss");
    expect(en.common.actions.retry).toBe("Retry");
    expect(en.common.actions.search).toBe("Search");
    expect(en.common.states.starting).toBe("Starting...");
    expect(en.common.states.downloadComplete).toBe("Download complete");
    expect(en.common.states.downloadFailed).toBe("Download failed");
    expect(en.shell.menu.toggleSidebar).toBe("Toggle sidebar");
    expect(en.shell.menu.open).toBe("Open menu");
    expect(en.shell.menu.close).toBe("Close menu");
    expect(en.shell.commandCenter.placeholder).toBe("Search workspaces and actions...");
    expect(en.shell.commandCenter.filePlaceholder).toBe("Search files...");
    expect(en.shell.commandCenter.modelPlaceholder).toBe("Search models...");
    expect(en.shell.commandCenter.profilePlaceholder).toBe("Search profiles...");
    expect(en.shell.commandCenter.files).toBe("Files");
    expect(en.shell.commandCenter.noMatches).toBe("No matches");
    expect(en.shell.commandCenter.actions).toBe("Actions");
    expect(en.shell.commandCenter.workspaces).toBe("Workspaces");
    expect(en.shell.commandCenter.recentWorkspaces).toBe("Recent workspaces");
    expect(en.shell.commandCenter.tabs.all).toBe("All");
    expect(en.shell.commandCenter.tabs.archived).toBe("Archived");
    expect(en.shell.commandCenter.noArchivedWorkspaces).toBe("No archived workspaces");
    expect(en.shell.commandCenter.newAgent).toBe("New agent");
    expect(en.shell.commandCenter.addProject).toBe("Add project");
    expect(en.shell.commandCenter.home).toBe("Home");
    expect(en.shell.commandCenter.modelGroupLabel).toBe("Model");
    expect(en.shell.commandCenter.modelSearchKeywords).toBe(
      "switch model change model set model select model",
    );
    expect(en.shell.commandCenter.thinkingGroupLabel).toBe("Thinking");
    expect(en.shell.commandCenter.modeGroupLabel).toBe("Mode");
    expect(en.shell.commandCenter.planModeGroupLabel).toBe("Plan mode");
    expect(en.shell.commandCenter.fastModeGroupLabel).toBe("Fast");
    expect(en.shell.commandCenter.settingOn).toBe("On");
    expect(en.shell.commandCenter.settingOff).toBe("Off");
  });

  it("includes composer and agent workflow keys for the Batch 2 migration", () => {
    expect(en.composer.placeholders.desktop).toBe(
      "Message the agent, tag @files, or use /commands and /skills",
    );
    expect(en.composer.input.addAttachment).toBe("Add attachment");
    expect(en.composer.input.sendMessage).toBe("Send message");
    expect(en.composer.voice.startDictation).toBe("Start dictation");
    expect(en.composer.attachments.addIssueOrPr).toBe("Add issue or PR");
    expect(en.composer.attachments.addIssueOrPr_mr).toBe("Add issue or MR");
    expect(en.composer.github.title).toBe("Attach issue or PR");
    expect(en.composer.github.title_mr).toBe("Attach issue or MR");
    expect(en.composer.github.searchPlaceholder_mr).toBe("Search issues and MRs...");
    expect(en.agentControls.provider.fallback).toBe("Provider");
    expect(en.agentControls.hints.model).toBe("Change model");
    expect(en.agentControls.hints.mode).toBe("Change mode");
    expect(en.agentControls.features.title).toBe("Features");
    expect(en.agentControls.mode.title).toBe("Mode");
    expect(en.agentStream.permission.required).toBe("Permission Required");
    expect(en.agentStream.permission.proposedPlan).toBe("Proposed plan");
    expect(en.agentPanel.unavailable.selectedHost).toBe("Selected host");
    expect(en.agentPanel.states.notFound).toBe("Agent not found");
    expect(en.panels.draft.newAgent).toBe("New Agent");
  });

  it("includes Settings expansion keys for the Batch 3A migration", () => {
    expect(en.settings.diagnostics.title).toBe("Diagnostics");
    expect(en.settings.about.title).toBe("About");
    expect(en.settings.about.releaseChannel.label).toBe("Release channel");
    expect(en.settings.appearance.theme.title).toBe("Theme");
    expect(en.settings.appearance.fonts.interfaceFont).toBe("Interface font");
    expect(en.settings.shortcuts.actions.rebind).toBe("Rebind");
    expect(en.settings.integrations.commandLine.title).toBe("Command line");
    expect(en.settings.notifications.playSound).toBe("Play sound");
    expect(en.settings.notifications.permission).toBe("Notification permission");
    expect(en.settings.notifications.sentTitle).toBe("Test notification sent");
    expect(en.settings.permissions.actions.request).toBe("Request");
  });

  it("includes Settings expansion keys for the Batch 3B migration", () => {
    expect(en.settings.host.notFound).toBe("Host not found");
    expect(en.settings.host.connections.title).toBe("Connections");
    expect(en.settings.host.daemon.restart.title).toBe("Restart daemon");
    expect(en.settings.host.orchestration.enableTools.title).toBe("Enable tools");
    expect(en.settings.providers.title).toBe("Providers");
    expect(en.settings.providers.models.addModel).toBe("Add model");
    expect(en.settings.providers.diagnostic.title).toBe("Diagnostic");
    expect(en.settings.project.worktree.title).toBe("Worktree lifecycle hooks");
    expect(en.settings.project.scripts.actions.add).toBe("Add script");
    expect(en.settings.project.metadata.title).toBe("Metadata generation");
    expect(en.settings.project.actions.save).toBe("Save");
  });

  it("includes workspace and panel keys for the Batch 4A migration", () => {
    expect(en.importSession.title).toBe("Import session");
    expect(en.importSession.chooseHostTitle).toBe("Import from host");
    expect(en.importSession.status.connectHost).toBe("Connect to a host to import sessions");
    expect(en.importSession.actions.refresh).toBe("Refresh sessions");
    expect(en.workspace.fileExplorer.sort.name).toBe("Name");
    expect(en.workspace.fileExplorer.actions.hideHiddenFiles).toBe("Hide hidden files");
    expect(en.workspace.fileExplorer.actions.showHiddenFiles).toBe("Show hidden files");
    expect(en.workspace.fileExplorer.empty.noFiles).toBe("No files");
    expect(en.workspace.fileExplorer.empty.noVisibleFiles).toBe("No visible files");
    expect(en.workspace.setup.status.running).toBe("Running");
    expect(en.workspace.setup.empty.noCommands).toBe("No setup commands ran for this workspace.");
    expect(en.workspace.browser.unavailable.title).toBe("Browser is desktop-only");
    expect(en.workspace.browser.controls.enterUrl).toBe("Enter URL");
    expect(en.workspace.terminal.hostDisconnected).toBe("Host is not connected");
    expect(en.panels.file.directoryMissing).toBe("Workspace directory not found.");
  });

  it("includes workspace Git and review keys for the Batch 4B migration", () => {
    expect(en.workspace.tabs.actions.newAgent).toBe("New agent");
    expect(en.workspace.header.actions.copyPath).toBe("Copy workspace path");
    expect(en.workspace.scripts.actions.run).toBe("Run");
    expect(en.workspace.git.actions.commit.label).toBe("Commit");
    expect(en.workspace.git.diff.binaryFile).toBe("Binary file");
    expect(en.workspace.git.pr.sections.checks).toBe("Checks");
    expect(en.workspace.git.pr.sections.pipeline).toBe("Pipeline");
    expect(en.workspace.git.pr.actions.viewPullRequest).toBe("View");
    expect(en.workspace.git.pr.actions.openOn).toBe("Open on {{brand}}");
    expect(en.workspace.git.pr.empty.noJobs).toBe("No jobs");
    expect(en.workspace.git.pr.empty.loadingPipeline).toBe("Loading pipeline…");
    expect(en.workspace.git.pr.empty.pipelineJobsLoadFailed).toBe("Could not load pipeline jobs");
    expect(en.workspace.git.pr.empty.allowedToFail).toBe("allowed to fail");
    expect(en.workspace.git.pr.approvals).toBe("{{given}} of {{required}} approvals");
    expect(en.workspace.git.pr.accessibility.checkStatus).toEqual({
      passed: "Passed",
      failed: "Failed",
      warning: "Warning",
      actionRequired: "Action required",
      manual: "Manual",
      pending: "Pending",
      skipped: "Skipped",
      cancelled: "Cancelled",
    });
    expect(en.review.comment.placeholder).toBe("Leave a comment");
  });

  it("includes sidebar and workspace creation keys for the Batch 4C migration", () => {
    expect(en.sidebar.workspace.actions.copyPath).toBe("Copy path");
    expect(en.sidebar.project.confirmations.removeTitle).toBe("Remove project?");
    expect(en.sidebar.project.toasts.updateHostToRemove).toBe(
      "Update the host to remove projects.",
    );
    expect(en.newWorkspace.title).toBe("New workspace");
    expect(en.newWorkspace.refPicker.searchBranches).toBe("Search branches");
  });

  it("includes provider selector and pairing keys for the Batch 4D migration", () => {
    expect(en.modelSelector.title).toBe("Select provider");
    expect(en.modelSelector.profiles).toBe("Profiles");
    expect(en.providerCatalog.title).toBe("Add provider");
    expect(en.providerCatalog.actions.installInstructions).toBe("Install instructions");
    expect(en.pairing.link.title).toBe("Paste invite link");
    expect(en.pairing.connectionMethods.direct.title).toBe("Direct connection");
  });

  it("includes onboarding and direct connection keys for the Batch 4E migration", () => {
    expect(en.onboarding.title).toBe("Welcome to Paseo");
    expect(en.onboarding.actions.settings).toBe("Settings");
    expect(en.pairing.direct.title).toBe("Direct connection");
    expect(en.pairing.direct.fields.host).toBe("Host");
    expect(en.pairing.scan.title).toBe("Scan QR");
    expect(en.pairing.device.copy).toBe("Copy");
  });

  it("includes shared utility chrome keys for the Batch 4F migration", () => {
    expect(en.realtimeVoice.actions.mute).toBe("Mute realtime voice");
    expect(en.rewind.actions.conversation).toBe("Rewind conversation");
    expect(en.rewind.warning).toBe("This action cannot be undone");
    expect(en.diffViewer.empty).toBe("No changes to display");
    expect(en.serviceUrl.title).toBe("Open service URL");
  });

  it("includes keyboard shortcut help keys for the Batch 4G migration", () => {
    expect(en.settings.shortcuts.dialogTitle).toBe("Shortcuts");
    expect(en.settings.shortcuts.sections.tabsPanes).toBe("Tabs & Panes");
    expect(en.settings.shortcuts.help.toggleCommandCenter).toBe("Toggle command center");
    expect(en.settings.shortcuts.help.newWorkspace).toBe("New workspace");
    expect(en.settings.shortcuts.help.cycleAgentMode).toBe("Cycle agent mode");
    expect(en.settings.shortcuts.helpNotes.showKeyboardShortcuts).toBe(
      "Available when focus is not in a text field or terminal.",
    );
  });

  it("includes agent list keys for the Batch 4H migration", () => {
    expect(en.agentList.fallbackTitle).toBe("New session");
    expect(en.agentList.badges.archived).toBe("Archived");
  });

  it("includes message utility keys for the Batch 4I migration", () => {
    expect(en.message.actions.copyCode).toBe("Copy code");
    expect(en.message.actions.copyTurn).toBe("Copy turn");
    expect(en.message.actions.copyMessage).toBe("Copy message");
    expect(en.message.actions.copied).toBe("Copied");
    expect(en.message.attachments.dismissImage).toBe("Dismiss image");
    expect(en.message.attachments.closeImage).toBe("Close image");
    expect(en.message.attachments.imageLoadFailed).toBe("Couldn't load image");
    expect(en.message.attachments.imageUnavailable).toBe("Image unavailable");
    expect(en.message.dictation.cancel).toBe("Cancel dictation");
    expect(en.message.dictation.retry).toBe("Retry dictation");
    expect(en.message.dictation.insert).toBe("Insert transcription");
    expect(en.message.dictation.insertAndSend).toBe("Insert transcription and send");
    expect(en.message.dictation.discard).toBe("Discard recording");
    expect(en.message.dictation.transcriptionFailedReason).toBe("Transcription failed: {{reason}}");
    expect(en.message.question.submit).toBe("Submit");
    expect(en.message.question.answerPlaceholder).toBe("Type your answer...");
    expect(en.message.question.otherPlaceholder).toBe("Other...");
    expect(en.message.todo.title).toBe("Tasks");
    expect(en.message.todo.empty).toBe("No tasks yet.");
    expect(en.message.todo.tasksProgress).toBe("{{completed}}/{{total}} tasks");
    expect(en.message.todo.activity).toEqual({
      created: "Created {{count}} tasks",
      added: "Added",
      started: "Started",
      completed: "Completed",
    });
  });

  it("includes workspace tab toast keys for the Batch 4J migration", () => {
    expect(en.workspace.tabs.toasts.copyFailed).toBe("Copy failed");
    expect(en.workspace.tabs.toasts.agentIdCopiedLabel).toBe("Agent ID");
    expect(en.workspace.tabs.toasts.resumeCommandCopiedLabel).toBe("resume command");
    expect(en.workspace.tabs.toasts.resumeIdUnavailable).toBe("Resume ID not available");
    expect(en.workspace.tabs.toasts.resumeCommandUnavailable).toBe("Resume command not available");
    expect(en.workspace.tabs.toasts.reloadingAgent).toBe("Reloading agent...");
    expect(en.workspace.tabs.toasts.reloadedAgent).toBe("Reloaded agent");
    expect(en.workspace.tabs.toasts.failedToReloadAgent).toBe("Failed to reload agent");
    expect(en.workspace.header.toasts.workspacePathCopiedLabel).toBe("Workspace path");
    expect(en.workspace.header.toasts.branchNameCopiedLabel).toBe("Branch name");
  });

  it("includes sidebar project list keys for the Batch 4K migration", () => {
    expect(en.sidebar.host.noHost).toBe("No host");
    expect(en.sidebar.host.switchTitle).toBe("Switch host");
    expect(en.sidebar.host.searchPlaceholder).toBe("Search hosts...");
    expect(en.sidebar.actions.addProject).toBe("Add project");
    expect(en.sidebar.actions.hosts).toBe("Hosts");
    expect(en.sidebar.actions.settings).toBe("Settings");
    expect(en.sidebar.actions.closeSidebar).toBe("Close sidebar");
    expect(en.sidebar.workspace.actions.newWorkspace).toBe("New workspace");
    expect(en.sidebar.workspace.actions.createWorkspaceFor).toBe(
      "Create a new workspace for {{projectName}}",
    );
    expect(en.sidebar.workspace.checks).toEqual({
      passed: "Passed: {{count}}",
      failed: "Failed: {{count}}",
      warning: "Warnings: {{count}}",
      actionRequired: "Action required: {{count}}",
      manual: "Manual: {{count}}",
      pending: "Pending: {{count}}",
    });
    expect(en.sidebar.project.empty.title).toBe("No projects yet");
    expect(en.sidebar.project.empty.addProjectDescription).toBe("Add a local project");
    expect(en.sidebar.project.empty.importSessionDescription).toBe("Continue a past agent session");
    expect(en.settings.projectList.hostLoadFailed).toBe(
      "Couldn't load projects from host {{hostName}}: {{message}}",
    );
  });

  it("includes picker, file pane, and tool detail keys for the Batch 4L migration", () => {
    expect(en.projectPicker.placeholder).toBe("Type to search...");
    expect(en.projectPicker.opening).toBe("Opening project...");
    expect(en.projectPicker.searching).toBe("Searching...");
    expect(en.projectPicker.empty).toBe("Start typing a path");
    expect(en.branchSwitcher.currentBranch).toBe(
      "Current branch: {{branchName}}. Press to switch branch.",
    );
    expect(en.branchSwitcher.placeholder).toBe("Switch branch...");
    expect(en.branchSwitcher.searchPlaceholder).toBe("Filter branches...");
    expect(en.branchSwitcher.empty).toBe("No branches found.");
    expect(en.branchSwitcher.title).toBe("Switch branch");
    expect(en.panels.file.loading).toBe("Loading file...");
    expect(en.panels.file.noPreview).toBe("No preview available");
    expect(en.panels.file.binaryPreviewUnavailable).toBe("Binary preview unavailable");
    expect(en.panels.file.failedToLoad).toBe("Failed to load file");
    expect(en.toolCallDetails.error).toBe("Error");
    expect(en.toolCallDetails.empty).toBe("No additional details available");
    expect(en.message.actions.openFile).toBe("Open file");
  });

  it("includes hook and modal utility keys for the Batch 4M migration", () => {
    expect(en.imageAttachmentPicker.permissionTitle).toBe("Permission required");
    expect(en.imageAttachmentPicker.permissionMessage).toBe(
      "Please allow access to your photo library to attach images.",
    );
    expect(en.imageAttachmentPicker.failedToSelect).toBe("Failed to select image");
    expect(en.imageAttachmentPicker.dialogTitle).toBe("Attach images");
    expect(en.imageAttachmentPicker.dialogFilterName).toBe("Images");
    expect(en.common.states.copied).toBe("Copied");
    expect(en.common.states.copiedLabel).toBe("Copied {{label}}");
    expect(en.common.errors.unableToSave).toBe("Unable to save");
    expect(en.common.errors.nameRequired).toBe("Name is required");
    expect(en.common.errors.daemonUnavailable).toBe("Daemon unavailable");
    expect(en.common.errors.daemonClientUnavailable).toBe("Host connection unavailable");
    expect(en.common.errors.daemonClientDisconnected).toBe("Host is disconnected");
    expect(en.common.errors.noFileFound).toBe("No file found for {{token}}");
    expect(en.common.connectionStatus.online).toBe("Online");
    expect(en.common.connectionStatus.connecting).toBe("Connecting");
    expect(en.common.connectionStatus.offline).toBe("Offline");
    expect(en.common.connectionStatus.idle).toBe("Idle");
    expect(en.message.attachments.imagePreviewUnavailable).toBe("Image preview unavailable.");
    expect(en.message.attachments.imagePreviewLoadFailed).toBe("Unable to load image preview.");
    expect(en.workspace.tabs.explorerSidebar.changes).toBe("Changes");
    expect(en.workspace.tabs.explorerSidebar.files).toBe("Files");
    expect(en.workspace.tabs.actions.maximizePane).toBe("Maximize pane");
    expect(en.workspace.tabs.actions.restorePane).toBe("Restore pane");
    expect(en.branchSwitcher.uncommittedTitle).toBe("Uncommitted changes");
    expect(en.branchSwitcher.uncommittedMessage).toBe(
      "You have uncommitted changes. Stash them before switching branches?",
    );
    expect(en.branchSwitcher.stashAndSwitch).toBe("Stash & Switch");
    expect(en.branchSwitcher.failedToStash).toBe("Failed to stash changes");
    expect(en.branchSwitcher.failedToSwitch).toBe("Failed to switch branch");
    expect(en.workspaceSetup.errors.failedCreateWorktree).toBe("Failed to create worktree");
    expect(en.workspaceSetup.errors.failedOpenProject).toBe("Failed to open project");
    expect(en.workspaceSetup.errors.selectModel).toBe("Select a model");
    expect(en.workspaceSetup.errors.hostDisconnected).toBe("Host is not connected");
    expect(en.workspaceSetup.errors.pendingRequired).toBe("No workspace setup is pending");
    expect(en.workspaceSetup.errors.composerStateRequired).toBe(
      "Workspace setup composer state is required",
    );
    expect(en.workspaceSetup.title).toBe("Create workspace");
    expect(en.workspace.git.pr.errors.statusLoadFailed).toBe("Unable to load pull request status");
    expect(en.workspace.git.pr.errors.activityLoadFailed).toBe(
      "Unable to load pull request activity",
    );
    expect(en.desktop.settings.loadFailed).toBe("Unable to load desktop settings.");
    expect(en.desktop.settings.saveFailed).toBe("Unable to save desktop settings.");
    expect(en.toolCallDetails.input).toBe("Input");
    expect(en.toolCallDetails.output).toBe("Output");
    expect(en.renameModal.rename).toBe("Rename");
    expect(en.renameModal.saving).toBe("Saving...");
    expect(en.sidebarCallout.dismiss).toBe("Dismiss");
    expect(en.contextWindow.title).toBe("Context window");
    expect(en.contextWindow.used).toBe("{{percentage}}% used");
  });

  it("includes view-model and policy utility keys for the Batch 4N migration", () => {
    expect(en.importSession.preview.untitledSession).toBe("Untitled session");
    expect(en.importSession.preview.noPrompt).toBe("No prompt preview");
    expect(en.importSession.empty.noRecent).toBe("No recent sessions to import.");
    expect(en.importSession.empty.alreadyImported).toBe(
      "All recent sessions are already imported.",
    );
    expect(en.importSession.empty.noProviderSessions).toBe("No {{provider}} sessions found.");
    expect(en.sidebar.worktreeSetup.title).toBe("Set up worktree scripts");
    expect(en.sidebar.worktreeSetup.description).toBe(
      "Add setup commands so new worktrees can install dependencies and prepare themselves automatically.",
    );
    expect(en.sidebar.worktreeSetup.openProjectSettings).toBe("Open project settings");
  });

  it("includes remaining small utility chrome keys for the Batch 4O migration", () => {
    expect(en.workspace.route.loading).toBe("Loading workspace");
    expect(en.workspace.route.connecting).toBe("Connecting");
    expect(en.workspace.route.hostOffline).toBe("{{hostName}} is offline");
    expect(en.workspace.route.cannotReachHost).toBe("Cannot reach {{hostName}}");
    expect(en.workspace.route.hostStatus).toBe("Host status: {{status}}");
    expect(en.workspace.route.recovery.unarchiveAction).toBe("Unarchive");
    expect(en.workspace.route.recovery.unavailableTitle).toBe("Workspace unavailable");
    expect(en.message.compaction.loading).toBe("Compacting...");
    expect(en.message.compaction.auto).toBe("Context automatically compacted");
    expect(en.message.compaction.manual).toBe("Context manually compacted");
    expect(en.message.compaction.withTokens).toBe("Context compacted ({{tokens}}K tokens)");
    expect(en.message.compaction.completed).toBe("Context compacted");
    expect(en.agentPanel.archived.callout).toBe("This agent is archived");
    expect(en.agentPanel.archived.unarchive).toBe("Unarchive");
    expect(en.desktop.quitting.title).toBe("Quitting Paseo...");
    expect(en.desktop.quitting.detail).toBe("Stopping the local daemon.");
    expect(en.composer.attachments.dropImagesHere).toBe("Drop images here");
  });

  it("includes provider selection utility keys for the Batch 4P migration", () => {
    expect(en.providerSelection.defaultModel).toBe("Default");
    expect(en.providerSelection.selectModel).toBe("Select model");
    expect(en.providerSelection.loading).toBe("Loading...");
    expect(en.providerSelection.error).toBe("Error");
    expect(en.providerSelection.unavailable).toBe("Unavailable");
    expect(en.providerSelection.unknownError).toBe("Unknown error");
    expect(en.providerSelection.readiness.initialPromptRequired).toBe("Initial prompt is required");
    expect(en.providerSelection.readiness.noProviders).toBe(
      "No available providers on the selected host",
    );
    expect(en.providerSelection.readiness.modelDefaultsLoading).toBe(
      "Model defaults are still loading",
    );
  });

  it("includes desktop update utility keys for the Batch 4Q migration", () => {
    expect(en.desktop.updates.status.checking).toBe("Checking for app updates...");
    expect(en.desktop.updates.status.installing).toBe("Installing app update...");
    expect(en.desktop.updates.status.upToDate).toBe("App is up to date.");
    expect(en.desktop.updates.status.pending).toBe("We'll let you know when the update is ready.");
    expect(en.desktop.updates.status.pendingWithLastChecked).toBe(
      "We'll let you know when the update is ready. Last checked at {{time}}.",
    );
    expect(en.desktop.updates.status.pendingWithVersion).toBe(
      "Update found: {{version}}. Downloading...",
    );
    expect(en.desktop.updates.status.pendingWithVersionAndLastChecked).toBe(
      "Update found: {{version}}. Downloading... Last checked at {{time}}.",
    );
    expect(en.desktop.updates.status.availableWithVersion).toBe("Update ready: {{version}}");
    expect(en.desktop.updates.status.availableWithVersionAndLastChecked).toBe(
      "Update ready: {{version}}. Last checked at {{time}}.",
    );
    expect(en.desktop.updates.status.available).toBe("An app update is ready to install.");
    expect(en.desktop.updates.status.availableWithLastChecked).toBe(
      "An app update is ready to install. Last checked at {{time}}.",
    );
    expect(en.desktop.updates.status.installed).toBe("App update installed. Restart required.");
    expect(en.desktop.updates.status.failed).toBe("Failed to update app.");
    expect(en.desktop.updates.status.idle).toBe("Update status has not been checked yet.");
    expect(en.desktop.updates.installError).toBe("Unable to install the desktop app update.");
    expect(en.desktop.updates.callout.installingTitle).toBe("Installing update");
    expect(en.desktop.updates.callout.failedTitle).toBe("Update failed");
    expect(en.desktop.updates.callout.availableTitle).toBe("Update available");
    expect(en.desktop.updates.callout.genericError).toBe("Couldn't update Paseo. Try again.");
    expect(en.desktop.updates.callout.whatsNew).toBe("What's new");
    expect(en.desktop.updates.callout.installAndRestart).toBe("Install & restart");
    expect(en.desktop.updates.callout.installingDescription).toBe("Installing and restarting...");
    expect(en.desktop.updates.callout.versionReady).toBe("{{version}} is ready to install.");
    expect(en.desktop.updates.callout.newVersionReady).toBe("A new version is ready to install.");
    expect(en.desktop.updates.callout.restartWarning).toBe(
      "Updating stops running agents and closes open terminals.",
    );
    expect(en.desktop.rosetta.title).toBe("Download the Apple Silicon build");
    expect(en.desktop.rosetta.runningIntel).toBe(
      "You're running the Intel build of Paseo under Rosetta on Apple Silicon.",
    );
    expect(en.desktop.rosetta.highCpu).toBe(
      "This causes high CPU usage. Download the Apple Silicon build to fix it.",
    );
    expect(en.desktop.rosetta.download).toBe("Download");
  });

  it("includes desktop permission utility keys for the Batch 4R migration", () => {
    expect(en.desktop.permissions.notifications.allowed).toBe(
      "Notifications are allowed by the OS.",
    );
    expect(en.desktop.permissions.notifications.denied).toBe(
      "Notifications are denied in system settings.",
    );
    expect(en.desktop.permissions.notifications.unexpectedState).toBe(
      "Unexpected notification permission state: {{state}}",
    );
    expect(en.desktop.permissions.microphone.granted).toBe("Microphone access is granted.");
    expect(en.desktop.permissions.microphone.statusApiUnavailable).toBe(
      "Can't check microphone status here. Use Request to check access.",
    );
    expect(en.desktop.permissions.microphone.requestDenied).toBe(
      "Microphone access is blocked. Allow it in system settings.",
    );
    expect(en.desktop.permissions.empty.notifications).toBe(
      "Notification status has not been checked yet.",
    );
    expect(en.desktop.permissions.testNotification.title).toBe("Paseo notification test");
    expect(en.desktop.permissions.testNotification.failed).toBe("Failed to send notification.");
  });

  it("includes desktop daemon settings keys for the Batch 4S migration", () => {
    expect(en.desktop.daemon.title).toBe("Daemon");
    expect(en.desktop.daemon.status.title).toBe("Status");
    expect(en.desktop.daemon.status.builtInOnly).toBe(
      "Only the built-in desktop daemon is shown here",
    );
    expect(en.desktop.daemon.status.notRunning).toBe("not running");
    expect(en.desktop.daemon.status.pid).toBe("PID {{pid}}");
    expect(en.desktop.daemon.management.pauseTitle).toBe("Pause built-in daemon");
    expect(en.desktop.daemon.management.pauseAndStop).toBe("Pause and stop");
    expect(en.desktop.daemon.logs.modalTitle).toBe("Daemon logs");
    expect(en.desktop.daemon.logs.unavailable).toBe("Log path unavailable");
    expect(en.desktop.daemon.fullStatus.modalTitle).toBe("Daemon status");
    expect(en.desktop.daemon.fullStatus.fetchFailed).toBe(
      "Failed to fetch daemon status: {{message}}",
    );
    expect(en.desktop.daemon.loadFailed).toBe("Unable to load desktop daemon status.");
    expect(en.desktop.integrations.cli.installFailed).toBe("Unable to install the Paseo CLI.");
  });

  it("includes remaining utility chrome keys for the Batch 4T migration", () => {
    expect(en.message.attachments.review).toBe("Review");
    expect(en.message.attachments.commentsOne).toBe("1 comment");
    expect(en.message.attachments.commentsMany).toBe("{{count}} comments");
    expect(en.message.attachments.textAttachment).toBe("Text attachment");
    expect(en.composer.attachments.element).toBe("Element");
    expect(en.workspace.hoverCard.scriptsAccessibility).toBe("Workspace scripts");
    expect(en.branchSwitcher.restoreStashTitle).toBe("Restore stashed changes?");
    expect(en.branchSwitcher.stashRestored).toBe("Stashed changes restored");
    expect(en.agentAutocomplete.searchingWorkspace).toBe("Searching workspace...");
    expect(en.agentAutocomplete.noCommands).toBe("No commands found");
    expect(en.agentAutocomplete.commandsFailed).toBe("Couldn't load commands");
    expect(en.loadOlderHistory.failed).toBe("Couldn't load older history");
    expect(en.agentControls.thinking.extraHigh).toBe("Extra high");
    expect(en.agentControls.model.unknown).toBe("Unknown model");
    expect(en.panels.draft.creatingAgent).toBe("Creating agent");
  });

  it("includes shared default utility keys for the Batch 4U migration", () => {
    expect(en.common.actions.select).toBe("Select");
    expect(en.common.placeholders.search).toBe("Search...");
    expect(en.common.empty.noResults).toBe("No results found");
    expect(en.common.empty.noOptionsMatchSearch).toBe("No options match your search.");
    expect(en.panels.file.failedToLoadPreview).toBe("Failed to load file preview");
  });

  it("includes remaining local wrapper keys for the Batch 4W migration", () => {
    expect(en.workspace.header.toasts.branchNameUnavailable).toBe("Branch name not available");
    expect(en.startup.logs.loading).toBe("Loading daemon logs...");
    expect(en.startup.logs.unavailable).toBe("No daemon logs available.");
    expect(en.startup.logs.loadFailed).toBe("Unable to load daemon logs: {{message}}");
  });

  it("registers the proper-noun Nikus theme label across all 9 locales", () => {
    for (const resource of [en, ar, es, fr, ja, ko, ptBR, ru, zhCN]) {
      expect(resource.settings.appearance.theme.options.nikus).toBe("Nikus");
    }
  });

  it("localizes subagent, schedule, heartbeat and provider confirmations in every language", () => {
    expect(en.subagents.archiveRunningTitle).toBe("Archive running subagent?");
    expect(en.subagents.archiveFallback).toBe("this subagent");
    expect(en.schedules.delete).toBe("Delete schedule");
    expect(en.schedules.deleteHeartbeat).toBe("Delete heartbeat");
    expect(en.schedules.deleteScheduleTitle).toBe("Delete schedule?");
    expect(en.schedules.deleteHeartbeatTitle).toBe("Delete heartbeat?");
    expect(en.schedules.deleteScheduleMessage).toBe('Delete "{{name}}"? Future runs will stop.');
    expect(en.schedules.deleteHeartbeatMessage).toBe(
      'Delete "{{name}}"? Future check-ins will stop.',
    );
    expect(en.schedules.editLabel).toBe("Edit schedule {{title}}");
    expect(en.schedules.editHeartbeatLabel).toBe("Edit heartbeat {{title}}");
    expect(en.settings.providers.authentication.disconnectTitle).toBe("Disconnect account?");
    expect(en.settings.providers.authentication.revokeTitle).toBe("Revoke account access?");

    const english = flattenStrings(en);
    const keys = [
      "subagents.archiveTitle",
      "subagents.archiveRunningTitle",
      "subagents.archiveFallback",
      "subagents.archiveMessage",
      "subagents.archiveRunningMessage",
      "subagents.archiveBackgroundMessage",
      "subagents.archiveConfirm",
      "schedules.delete",
      "schedules.deleteHeartbeat",
      "schedules.deleteScheduleTitle",
      "schedules.deleteHeartbeatTitle",
      "schedules.deleteScheduleMessage",
      "schedules.deleteHeartbeatMessage",
      "schedules.deleteConfirm",
      "schedules.editLabel",
      "schedules.editHeartbeatLabel",
      "schedules.actions",
      "schedules.heartbeatActions",
      "schedules.status.targetGone",
      "schedules.runNow",
      ...Object.keys(
        flattenStrings(en.settings.providers.authentication, "settings.providers.authentication"),
      ),
    ];
    for (const resource of [ar, es, fr, ja, ko, ptBR, ru, zhCN]) {
      const translated = flattenStrings(resource);
      for (const key of keys) {
        expect(translated[key], key).toBeTruthy();
        expect(translated[key], key).not.toBe(english[key]);
      }
    }
  });

  it("localizes project removal danger zone keys across all 9 locales", () => {
    expect(en.settings.project.dangerZone).toBe("Danger zone");
    expect(en.settings.project.removeHint).toBe(
      "Removes this project from Paseo without deleting files on disk",
    );
    for (const resource of [ar, es, fr, ja, ko, ptBR, ru, zhCN]) {
      expect(resource.settings.project.dangerZone).not.toBe(en.settings.project.dangerZone);
      expect(resource.settings.project.removeHint).not.toBe(en.settings.project.removeHint);
    }
  });

  it("localizes Load earlier and partial turn summary keys across all 9 locales without + suffixes", () => {
    expect(en.loadOlderHistory.action).toBe("Load earlier");
    expect(en.turnSummary.partial).toBe("Partial");
    for (const resource of [ar, es, fr, ja, ko, ptBR, ru, zhCN]) {
      expect(resource.loadOlderHistory.action).not.toBe(en.loadOlderHistory.action);
      expect(resource.turnSummary.partial).not.toBe(en.turnSummary.partial);
      expect(resource.turnSummary.partial).not.toContain("+");
    }
  });
});
