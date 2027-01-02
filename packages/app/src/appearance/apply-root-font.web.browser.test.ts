import { afterEach, describe, expect, it } from "vitest";
import { server } from "vitest/browser";
import { DEFAULT_UI_FONT_STACK } from "@/styles/theme";
import { applyRootUiFont } from "./apply-root-font.web";

function normalizeFontStack(fontFamily: string): string {
  return fontFamily
    .split(",")
    .map((family) => family.trim().replace(/^['"]|['"]$/g, ""))
    .join(", ");
}

async function mountShellIframe(): Promise<HTMLIFrameElement> {
  const html = await server.commands.readFile("public/index.html");
  const iframe = document.createElement("iframe");
  const loaded = new Promise<void>((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
  });
  iframe.srcdoc = html;
  document.body.append(iframe);
  await loaded;
  return iframe;
}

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
    const overlayRoot = document.createElement("div");
    overlayRoot.id = "overlay-root";
    overlayRoot.innerHTML = `<p id="overlay-prose">Overlay</p>`;
    document.body.append(root, overlayRoot);

    expect(getComputedStyle(document.getElementById("prose")!).fontFamily).toContain(
      "Custom UI Font",
    );
    expect(getComputedStyle(document.getElementById("overlay-prose")!).fontFamily).toContain(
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

  it("falls back to the default sans-serif stack instead of browser serif when --paseo-ui-font is unset", () => {
    applyRootUiFont("'Custom UI Font', sans-serif");

    const root = document.createElement("div");
    root.id = "root";
    root.innerHTML = `<p id="prose">Prose</p>`;
    const overlayRoot = document.createElement("div");
    overlayRoot.id = "overlay-root";
    overlayRoot.innerHTML = `<p id="overlay-prose">Overlay</p>`;
    document.body.append(root, overlayRoot);

    // Simulate clearing or losing the CSS custom property after rule injection.
    document.documentElement.style.removeProperty("--paseo-ui-font");

    const expected = normalizeFontStack(DEFAULT_UI_FONT_STACK);
    expect(normalizeFontStack(getComputedStyle(document.getElementById("prose")!).fontFamily)).toBe(
      expected,
    );
    expect(
      normalizeFontStack(getComputedStyle(document.getElementById("overlay-prose")!).fontFamily),
    ).toBe(expected);
  });

  it("keeps html, body, and elements outside #root on the UI font or sans-serif fallback in public/index.html", async () => {
    const iframe = await mountShellIframe();
    const iframeDoc = iframe.contentDocument!;
    const iframeWin = iframe.contentWindow!;
    const outside = iframeDoc.createElement("div");
    outside.textContent = "Outside root";
    iframeDoc.body.append(outside);

    const expectedDefault = normalizeFontStack(DEFAULT_UI_FONT_STACK);

    // Before appearance hydrates (--paseo-ui-font unset): never browser default serif.
    expect(
      normalizeFontStack(iframeWin.getComputedStyle(iframeDoc.documentElement).fontFamily),
    ).toBe(expectedDefault);
    expect(normalizeFontStack(iframeWin.getComputedStyle(iframeDoc.body).fontFamily)).toBe(
      expectedDefault,
    );
    expect(normalizeFontStack(iframeWin.getComputedStyle(outside).fontFamily)).toBe(
      expectedDefault,
    );

    // When a custom UI font is applied, html/body and elements outside #root inherit it.
    iframeDoc.documentElement.style.setProperty("--paseo-ui-font", "'Custom UI Font', sans-serif");
    expect(iframeWin.getComputedStyle(iframeDoc.body).fontFamily).toContain("Custom UI Font");
    expect(iframeWin.getComputedStyle(outside).fontFamily).toContain("Custom UI Font");

    // If --paseo-ui-font is cleared, they fall back to the default sans-serif stack.
    iframeDoc.documentElement.style.removeProperty("--paseo-ui-font");
    expect(normalizeFontStack(iframeWin.getComputedStyle(iframeDoc.body).fontFamily)).toBe(
      expectedDefault,
    );
    expect(normalizeFontStack(iframeWin.getComputedStyle(outside).fontFamily)).toBe(
      expectedDefault,
    );
  });
});
