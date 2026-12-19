import { describe, expect, it } from "vitest";
import { createLanguageSwitcher } from "./sync-language";
import type { SupportedLocale } from "./locales";

function createController(downloads: Partial<Record<SupportedLocale, () => Promise<void>>> = {}) {
  const changed: string[] = [];
  return {
    changed,
    loadLocale: async (locale: SupportedLocale) => downloads[locale]?.(),
    changeLanguage: async (locale: string) => {
      changed.push(locale);
    },
  };
}

describe("createLanguageSwitcher", () => {
  it("changes the language once its locale has downloaded", async () => {
    const controller = createController();

    await createLanguageSwitcher(controller)("zh-CN");

    expect(controller.changed).toEqual(["zh-CN"]);
  });

  it("lets the latest selection win while an earlier locale is still downloading", async () => {
    let finishRussian!: () => void;
    const controller = createController({
      ru: () =>
        new Promise<void>((resolve) => {
          finishRussian = resolve;
        }),
    });
    const switchLanguage = createLanguageSwitcher(controller);

    const russian = switchLanguage("ru");
    await switchLanguage("en");
    finishRussian();
    await russian;

    expect(controller.changed).toEqual(["en"]);
  });

  it("ignores a superseded download that fails, and keeps the newer language", async () => {
    let failRussian!: () => void;
    const reported: string[] = [];
    const controller = createController({
      ru: () =>
        new Promise<void>((_resolve, reject) => {
          failRussian = () => reject(new Error("network down"));
        }),
    });
    const switchLanguage = createLanguageSwitcher(controller, (message) => reported.push(message));

    const russian = switchLanguage("ru");
    await switchLanguage("ja");
    failRussian();
    await russian;

    expect(controller.changed).toEqual(["ja"]);
    expect(reported).toEqual([]);
  });

  it("reports a failed download, keeps the language, and downloads again on the next selection", async () => {
    let attempts = 0;
    const reported: string[] = [];
    const controller = createController({
      ja: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("network down");
        }
      },
    });
    const switchLanguage = createLanguageSwitcher(controller, (message, error) =>
      reported.push(`${message}: ${(error as Error).message}`),
    );

    await switchLanguage("ja");
    expect(controller.changed).toEqual([]);
    expect(reported).toEqual(["[i18n] Failed to change language: network down"]);

    await switchLanguage("ja");
    expect(controller.changed).toEqual(["ja"]);
  });
});
