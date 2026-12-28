import { afterEach, describe, expect, it } from "vitest";
import { applyRootUiFont } from "./apply-root-font.web";

describe("applyRootUiFont", () => {
  afterEach(() => {
    document.getElementById("paseo-ui-font")?.remove();
    document.documentElement.style.removeProperty("--paseo-ui-font");
    document.body.replaceChildren();
  });

  it("applies the UI font to prose while excluding monospace, role=math, and KaTeX subtrees", () => {
    applyRootUiFont("'Custom UI Font', sans-serif");

    const root = document.createElement("div");
    root.id = "root";
    root.innerHTML = `
      <p id="prose">Prose</p>
      <code data-pmono="true" style="font-family: monospace"><span id="mono">code</span></code>
      <span id="math-host" role="math" style="font-family: KaTeX_Main"><span id="katex-root" class="katex"><span id="katex-glyph">x</span></span></span>
    `;
    document.body.append(root);

    expect(getComputedStyle(document.getElementById("prose")!).fontFamily).toContain(
      "Custom UI Font",
    );
    expect(getComputedStyle(document.getElementById("mono")!).fontFamily).not.toContain(
      "Custom UI Font",
    );
    expect(getComputedStyle(document.getElementById("math-host")!).fontFamily).not.toContain(
      "Custom UI Font",
    );
    expect(getComputedStyle(document.getElementById("katex-root")!).fontFamily).not.toContain(
      "Custom UI Font",
    );
    expect(getComputedStyle(document.getElementById("katex-glyph")!).fontFamily).not.toContain(
      "Custom UI Font",
    );
  });
});
