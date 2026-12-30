import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { resolveDefaultStackPlaceholder } from "./appearance-section";

const t = ((key: string) =>
  key === "settings.appearance.fonts.systemDefault" ? "System default" : key) as TFunction;

describe("resolveDefaultStackPlaceholder", () => {
  it("maps bare native default tokens including .SystemUIFont to the localized label", () => {
    expect(resolveDefaultStackPlaceholder(t, "normal")).toBe("System default");
    expect(resolveDefaultStackPlaceholder(t, "monospace")).toBe("System default");
    expect(resolveDefaultStackPlaceholder(t, ".SystemUIFont")).toBe("System default");
  });

  it("keeps multi-family CSS stacks verbatim as the placeholder", () => {
    const webStack =
      "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
    expect(resolveDefaultStackPlaceholder(t, webStack)).toBe(webStack);
  });
});
