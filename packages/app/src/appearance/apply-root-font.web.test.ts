// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { applyRootUiFont } from "./apply-root-font.web";

describe("applyRootUiFont", () => {
  afterEach(() => {
    document.getElementById("paseo-ui-font")?.remove();
    document.documentElement.style.removeProperty("--paseo-ui-font");
    document.body.replaceChildren();
  });

  it("excludes math containers and KaTeX subtrees from the app-wide UI font rule", () => {
    applyRootUiFont("'Inter', sans-serif");

    const style = document.getElementById("paseo-ui-font");
    expect(style).not.toBeNull();
    const css = style?.textContent ?? "";
    expect(css).toContain("--paseo-ui-font");
    expect(css).toContain(':not([role="math"])');
    expect(css).toContain(':not([role="math"] *)');
    expect(css).toContain(":not(.katex)");
    expect(css).toContain(":not(.katex *)");

    const selector = css.slice(0, css.indexOf("{"));
    const root = document.createElement("div");
    root.id = "root";
    root.innerHTML = `
      <p id="prose">Prose</p>
      <code data-pmono="true"><span id="mono">code</span></code>
      <span id="math-host" role="math"><span id="katex-root" class="katex"><span id="katex-glyph">x</span></span></span>
    `;
    document.body.append(root);

    const matchedIds = Array.from(document.querySelectorAll(selector)).map((el) => el.id);
    expect(matchedIds).toContain("prose");
    expect(matchedIds).not.toContain("mono");
    expect(matchedIds).not.toContain("math-host");
    expect(matchedIds).not.toContain("katex-root");
    expect(matchedIds).not.toContain("katex-glyph");
  });
});
