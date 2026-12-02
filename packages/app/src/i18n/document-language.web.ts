import type { i18n as I18n } from "i18next";

/**
 * Keeps `<html lang>` on the app language. Chromium picks Han glyph variants from the document
 * language, so without `ja` or `ko` it draws Japanese and Korean text with Simplified Chinese
 * shapes. Returns a function that stops following.
 */
export function syncDocumentLanguage(i18n: I18n): () => void {
  const apply = () => {
    document.documentElement.lang = i18n.resolvedLanguage ?? i18n.language;
  };
  apply();
  i18n.on("languageChanged", apply);
  return () => i18n.off("languageChanged", apply);
}
