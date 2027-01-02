import { describe, expect, it, vi } from "vitest";
import { createRootUiFontApplier } from "./apply-root-font.gpui";

describe("apply-root-font.gpui", () => {
  it("normalizes empty and bare platform default stacks to empty string", () => {
    const setDefaultFontFamily = vi.fn();
    const apply = createRootUiFontApplier(() => setDefaultFontFamily);

    apply("");
    apply("   ");
    apply("normal");
    apply(".SystemUIFont");
    apply("  .SystemUIFont  ");

    expect(setDefaultFontFamily.mock.calls).toEqual([[""], [""], [""], [""], [""]]);
  });

  it("preserves trimmed custom font names and CSS font stacks", () => {
    const setDefaultFontFamily = vi.fn();
    const apply = createRootUiFontApplier(() => setDefaultFontFamily);

    apply("  Georgia  ");
    apply(" 'Inter', sans-serif ");
    apply("JetBrains Mono, Menlo, monospace");

    expect(setDefaultFontFamily.mock.calls).toEqual([
      ["Georgia"],
      ["'Inter', sans-serif"],
      ["JetBrains Mono, Menlo, monospace"],
    ]);
  });

  it("no-ops cleanly when the desktop setter is unavailable", () => {
    const apply = createRootUiFontApplier(() => null);

    expect(() => apply("'Inter', sans-serif")).not.toThrow();
  });
});
