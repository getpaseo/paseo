import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { attachmentSearchEmptyText, attachmentSourceMenuLabel } from "./presentation";

// The real instance and real catalogs, so a label that skips translation shows up in English.
beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.init();
  }
});

afterAll(async () => {
  await i18n.changeLanguage("en");
});

describe("plugin attachment source menu label", () => {
  it("names the source after the attach verb in English", async () => {
    await i18n.changeLanguage("en");
    expect(attachmentSourceMenuLabel(i18n.t, "Annotation")).toBe("Attach Annotation");
  });

  it("follows the app language around the plugin's own source title", async () => {
    await i18n.changeLanguage("ko");
    expect(attachmentSourceMenuLabel(i18n.t, "인용")).toBe("인용 첨부");
  });
});

describe("plugin attachment picker empty text", () => {
  it("shows searching and no-results states in the app language", async () => {
    await i18n.changeLanguage("ko");
    expect(attachmentSearchEmptyText(i18n.t, { error: null, isFetching: true })).toBe("검색 중…");
    expect(attachmentSearchEmptyText(i18n.t, { error: null, isFetching: false })).toBe("결과 없음");
  });

  it("shows the search error message instead of an empty state", async () => {
    await i18n.changeLanguage("ko");
    expect(
      attachmentSearchEmptyText(i18n.t, {
        error: new Error("Plugin host is offline"),
        isFetching: false,
      }),
    ).toBe("Plugin host is offline");
  });
});
