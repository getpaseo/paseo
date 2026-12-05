import { describe, expect, it } from "vitest";
import { applyI18nLanguage } from "./sync-language";

function createController(language: string) {
  const calls: string[] = [];
  const controller = {
    language,
    calls,
    changeLanguage: async (locale: string) => {
      calls.push(locale);
      await Promise.resolve();
      controller.language = locale;
    },
  };
  return controller;
}

describe("applyI18nLanguage", () => {
  it("resolves once the language has changed", async () => {
    const i18n = createController("en");

    await applyI18nLanguage("zh-CN", i18n);

    expect(i18n.language).toBe("zh-CN");
    expect(i18n.calls).toEqual(["zh-CN"]);
  });

  it("does not call changeLanguage when the current language already matches", async () => {
    const i18n = createController("en");

    await applyI18nLanguage("en", i18n);

    expect(i18n.calls).toEqual([]);
  });

  it("reports a failed change and still resolves", async () => {
    const reported: string[] = [];
    const failure = new Error("chunk failed to load");

    await applyI18nLanguage(
      "ja",
      {
        language: "en",
        changeLanguage: async () => {
          throw failure;
        },
      },
      (message, error) => reported.push(`${message}: ${(error as Error).message}`),
    );

    expect(reported).toEqual(["[i18n] Failed to change language: chunk failed to load"]);
  });
});
