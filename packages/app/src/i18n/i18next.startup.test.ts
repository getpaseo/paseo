import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";

let bundle: string;

// Exercise the bundled entry in fresh processes so the test runner's module cache
// cannot hide eager evaluation. The probe only records resource module execution.
beforeAll(async () => {
  const result = await build({
    entryPoints: [path.join(import.meta.dirname, "i18next.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["i18next", "react-i18next"],
    write: false,
    plugins: [
      {
        name: "observe-translation-evaluation",
        setup(builder) {
          builder.onLoad(
            { filter: /[/\\]i18n[/\\]resources[/\\][a-z]{2}(?:-[A-Z]{2})?\.ts$/ },
            async ({ path: file }) => ({
              contents: `globalThis.evaluatedLocales.push(${JSON.stringify(path.basename(file, ".ts"))});\n${await readFile(file, "utf8")}`,
              loader: "ts",
            }),
          );
        },
      },
    ],
  });
  bundle = result.outputFiles[0].text;
});

function runStartupProbe(actions = "") {
  return JSON.parse(
    execFileSync(process.execPath, ["-"], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      encoding: "utf8",
      input: `globalThis.evaluatedLocales = [];
         (function () { ${bundle} })();
         const { i18n, loadLocale } = module.exports;
         (async () => {
           ${actions}
           console.log(JSON.stringify({
             evaluated: globalThis.evaluatedLocales,
             registered: Object.keys(i18n.store.data),
             language: i18n.language,
             cancel: i18n.t("common.actions.cancel"),
             fallback: i18n.t("startupProbeOnlyInEnglish"),
           }));
         })();`,
    }),
  );
}

describe("bundled translation startup", () => {
  it("evaluates and registers only English before a language is selected", () => {
    expect(runStartupProbe()).toMatchObject({
      evaluated: ["en"],
      registered: ["en"],
      language: "en",
      cancel: "Cancel",
    });
  });

  it("keeps the current language until the selected locale has loaded", () => {
    const result = runStartupProbe(`
      const pending = i18n.changeLanguage("ja");
      globalThis.duringLoad = i18n.language;
      await pending;
      if (globalThis.duringLoad !== "en") throw new Error("Language changed before locale loaded");
    `);
    expect(result).toMatchObject({ language: "ja", cancel: "キャンセル" });
  });

  it("loads a locale ahead of selecting it, then selects it without a second read", () => {
    const result = runStartupProbe(`
      await loadLocale("ja");
      if (i18n.language !== "en") throw new Error("Downloading a locale changed the language");
      await i18n.changeLanguage("ja");
    `);
    expect(result).toMatchObject({
      evaluated: ["en", "ja"],
      language: "ja",
      cancel: "キャンセル",
    });
  });

  it.each([
    ["ar", "يلغي"],
    ["es", "Cancelar"],
    ["fr", "Annuler"],
    ["it", "Annulla"],
    ["ja", "キャンセル"],
    ["ko", "취소"],
    ["pt-BR", "Cancelar"],
    ["ru", "Отмена"],
    ["zh-CN", "取消"],
  ])("loads %s on selection and reuses it", (locale, cancel) => {
    const result = runStartupProbe(`
      i18n.addResource("en", "translation", "startupProbeOnlyInEnglish", "English fallback");
      await i18n.changeLanguage(${JSON.stringify(locale)});
      await i18n.changeLanguage("en");
      await i18n.changeLanguage(${JSON.stringify(locale)});
    `);
    expect(result).toEqual({
      evaluated: ["en", locale],
      registered: ["en", locale],
      language: locale,
      cancel,
      fallback: "English fallback",
    });
  });

  it.each(["preload", "backend"])("loads Italian supplemental namespaces through %s", (mode) => {
    const result = runStartupProbe(`
      const namespaces = [
        "addProject",
        "browserTools",
        "workspaceSettings",
        "terminalSettings",
        "providerDescriptions",
      ];
      if (${JSON.stringify(mode)} === "preload") {
        await loadLocale("it");
        if (i18n.language !== "en" || namespaces.some((ns) => !i18n.hasResourceBundle("it", ns))) {
          throw new Error("Italian bundles must be ready before changing the language");
        }
      }
      await i18n.changeLanguage("it");
      await i18n.loadNamespaces(namespaces);
      const expected = [
        ["addProject", "addProject", "Aggiungi progetto"],
        ["browserTools", "title", "Strumenti del browser"],
        ["workspaceSettings", "title", "Archivia gli ambienti dopo l’integrazione della PR"],
        ["terminalSettings", "title", "Attiva il monitoraggio degli agenti nel terminale"],
        [
          "providerDescriptions",
          "codex",
          "Agente di OpenAI per gli ambienti di lavoro, con controlli della sandbox e accesso alla rete facoltativo",
        ],
      ];
      for (const [ns, key, value] of expected) {
        if (i18n.t(key, { ns }) !== value) {
          throw new Error("Namespace " + ns + " was not loaded");
        }
      }
    `);

    expect(result).toMatchObject({
      evaluated: ["en", "it"],
      registered: ["en", "it"],
      language: "it",
      cancel: "Annulla",
    });
  });
});
