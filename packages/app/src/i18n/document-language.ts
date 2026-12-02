import type { i18n as I18n } from "i18next";

/** Native apps have no document; the platform takes the language from the system. */
export function syncDocumentLanguage(_i18n: I18n): () => void {
  return () => {};
}
