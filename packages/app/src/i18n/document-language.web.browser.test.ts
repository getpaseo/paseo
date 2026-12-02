import { afterEach, describe, expect, it } from "vitest";
import { i18n } from "./i18next";
import { syncDocumentLanguage } from "./document-language.web";

const stops: (() => void)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await i18n.changeLanguage("en");
});

describe("syncDocumentLanguage", () => {
  // Chromium picks Han glyph variants from the document language. Without `ja` or `ko` it
  // draws Japanese and Korean UI text with Simplified Chinese shapes.
  it("follows the resolved app language so CJK text uses the right glyphs", async () => {
    await i18n.changeLanguage("ja");
    stops.push(syncDocumentLanguage(i18n));
    expect(document.documentElement.lang).toBe("ja");

    await i18n.changeLanguage("ko");
    expect(document.documentElement.lang).toBe("ko");

    await i18n.changeLanguage("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("stops following once stopped", async () => {
    await i18n.changeLanguage("ja");
    const stop = syncDocumentLanguage(i18n);
    stop();

    await i18n.changeLanguage("ko");

    expect(document.documentElement.lang).toBe("ja");
  });
});
