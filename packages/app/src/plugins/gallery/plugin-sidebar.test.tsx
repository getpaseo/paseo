import { createInstance } from "i18next";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { describe, expect, it } from "vitest";
import type { PluginListing } from "@getpaseo/protocol/plugin-registry";
import { en } from "@/i18n/resources/en";
import { zhCN } from "@/i18n/resources/zh-CN";
import { DetailsCard } from "./plugin-sidebar";

function makeTranslator(locale: "en" | "zh-CN") {
  const instance = createInstance();
  void instance.use(initReactI18next).init({
    compatibilityJSON: "v4",
    lng: locale,
    fallbackLng: "en",
    resources: {
      en: { translation: en },
      "zh-CN": { translation: zhCN },
    },
    initAsync: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  return instance;
}

function makeListing(requirements?: PluginListing["requirements"]): PluginListing {
  return {
    id: "acme/example",
    name: "Example",
    description: "Example plugin",
    categories: ["utils"],
    author: { github: "acme" },
    repository: { url: "https://github.com/acme/example" },
    artifact: { kind: "git", commit: "a".repeat(40) },
    media: [],
    submittedAt: "2026-10-01T00:00:00.000Z",
    reviewedAt: "2026-10-02T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z",
    publishedAt: "2026-10-02T00:00:00.000Z",
    ...(requirements ? { requirements } : {}),
  };
}

function renderDetails(listing: PluginListing, locale: "en" | "zh-CN" = "en"): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={makeTranslator(locale)}>
      <DetailsCard listing={listing} />
    </I18nextProvider>,
  );
}

describe("DetailsCard requirements", () => {
  it("renders Paseo compatibility and omits app compatibility when requirements.app is absent", () => {
    const html = renderDetails(makeListing({ paseo: ">=0.18.2" }));
    expect(html).toContain("Compatibility");
    expect(html).toContain("Paseo &gt;=0.18.2");
    expect(html).not.toContain("App compatibility");
  });

  it("displays requirements.app alongside requirements.paseo when present", () => {
    const enHtml = renderDetails(makeListing({ paseo: ">=0.18.2", app: ">=0.12.0" }), "en");
    expect(enHtml).toContain("Compatibility");
    expect(enHtml).toContain("Paseo &gt;=0.18.2");
    expect(enHtml).toContain("App compatibility");
    expect(enHtml).toContain("Paseo &gt;=0.12.0");

    const zhHtml = renderDetails(makeListing({ paseo: ">=0.18.2", app: ">=0.12.0" }), "zh-CN");
    expect(zhHtml).toContain("兼容性");
    expect(zhHtml).toContain("应用兼容性");
    expect(zhHtml).toContain("Paseo &gt;=0.12.0");
  });

  it("displays requirements.app even when requirements.paseo is absent", () => {
    const html = renderDetails(makeListing({ app: ">=0.12.0" }));
    expect(html).not.toContain(">Compatibility<");
    expect(html).toContain("App compatibility");
    expect(html).toContain("Paseo &gt;=0.12.0");
  });
});
