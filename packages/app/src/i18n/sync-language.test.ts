import { describe, expect, it } from "vitest";
import { applyI18nLanguage } from "./sync-language";

function createController(options: { failToLoad?: boolean } = {}) {
  const calls: string[] = [];
  const bundles = new Set(["en"]);
  return {
    calls,
    changeLanguage: async (locale: string) => {
      calls.push(locale);
      await Promise.resolve();
      if (!options.failToLoad || locale === "en") {
        bundles.add(locale);
      }
    },
    hasResourceBundle: (locale: string) => bundles.has(locale),
  };
}

describe("applyI18nLanguage", () => {
  it("resolves once the locale has loaded", async () => {
    const i18n = createController();

    await applyI18nLanguage("zh-CN", i18n);

    expect(i18n.calls).toEqual(["zh-CN"]);
  });

  it("sends English too, so it supersedes a locale that is still loading", async () => {
    const i18n = createController();

    await applyI18nLanguage("en", i18n);

    expect(i18n.calls).toEqual(["en"]);
  });

  it("reports a locale that loaded no translations and returns to English", async () => {
    const reported: string[] = [];
    const i18n = createController({ failToLoad: true });

    await applyI18nLanguage("ja", i18n, (message, error) =>
      reported.push(`${message}: ${(error as Error).message}`),
    );

    expect(reported).toEqual([
      '[i18n] Failed to change language: Translations for "ja" did not load',
    ]);
    expect(i18n.calls).toEqual(["ja", "en"]);
  });
});
