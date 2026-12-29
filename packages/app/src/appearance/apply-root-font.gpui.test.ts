import { describe, expect, it, vi } from "vitest";
import { applyRootUiFontWith, normalizeRootUiFontStack } from "./apply-root-font.gpui";

describe("apply-root-font.gpui", () => {
  it("normalizes empty and bare platform default stacks to empty string", () => {
    expect(normalizeRootUiFontStack("")).toBe("");
    expect(normalizeRootUiFontStack("   ")).toBe("");
    expect(normalizeRootUiFontStack("normal")).toBe("");
    expect(normalizeRootUiFontStack(".SystemUIFont")).toBe("");
    expect(normalizeRootUiFontStack("  .SystemUIFont  ")).toBe("");
  });

  it("preserves trimmed custom font names and CSS font stacks", () => {
    expect(normalizeRootUiFontStack("  Georgia  ")).toBe("Georgia");
    expect(normalizeRootUiFontStack(" 'Inter', sans-serif ")).toBe("'Inter', sans-serif");
    expect(normalizeRootUiFontStack("JetBrains Mono, Menlo, monospace")).toBe(
      "JetBrains Mono, Menlo, monospace",
    );
  });

  it("forwards normalized values to the desktop default font setter", () => {
    const setDefaultFontFamily = vi.fn();

    applyRootUiFontWith(".SystemUIFont", setDefaultFontFamily);
    applyRootUiFontWith("  'Inter', sans-serif  ", setDefaultFontFamily);
    applyRootUiFontWith("normal", setDefaultFontFamily);

    expect(setDefaultFontFamily.mock.calls).toEqual([[""], ["'Inter', sans-serif"], [""]]);
  });
});
