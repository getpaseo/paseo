// Apply the interface (UI) font app-wide on web.
//
// react-native-web stamps a hardcoded default font onto every text element, so a
// plain `body { font-family }` never cascades in — the element already has its own
// font. Instead we inject ONE rule that points all text at a CSS variable and set
// that variable live. The selector is high-specificity (1,2,0) so it deterministically
// beats both RN-web's base font and Unistyles' generated classes (0,1,0) — no reliance
// on stylesheet order. Code/diff/terminal surfaces carry `data-pmono` (and have their
// subtree excluded via `:not([data-pmono] *)`) so they keep their monospace font.
// KaTeX math containers carry `role="math"` and `.katex` and keep KaTeX font faces.
//
// The rule carries `DEFAULT_UI_FONT_STACK` as the `var()` fallback so that once
// injected, clearing or resetting `--paseo-ui-font` on `documentElement` cannot make
// the declaration invalid at computed-value time and fall back to Chromium's initial
// serif font (Times New Roman on Windows). Pre-hydration markup and DOM outside
// `#root`/`#overlay-root` are covered by the matching `html, body` rule in
// `public/index.html`.
import { DEFAULT_UI_FONT_STACK } from "@/styles/theme";

const STYLE_ID = "paseo-ui-font";
const RULE = `:is(#root, #overlay-root) *:not([data-pmono]):not([data-pmono] *):not([role="math"]):not([role="math"] *):not(.katex):not(.katex *){font-family:var(--paseo-ui-font,${DEFAULT_UI_FONT_STACK});}`;

export function applyRootUiFont(uiFontStack: string): void {
  if (typeof document === "undefined") return;
  // Strip anything that could break out of the CSS value; commas/quotes/spaces in a
  // font stack are fine.
  const value = uiFontStack
    .replace(/[<>{}();]/g, "")
    .replace(/[\r\n]/g, " ")
    .trim();
  if (value.length === 0) return;

  document.documentElement.style.setProperty("--paseo-ui-font", value);

  // The rule is static (it references the variable and falls back to the default
  // stack); inject it once.
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = RULE;
    document.head.appendChild(style);
  }
}
