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
// The rule carries the default stack as the `var()` fallback. A `font-family` that
// references an unset custom property is invalid at computed-value time and inherits
// instead, and the inherited chain ends at Chromium's initial family — Times New Roman
// on Windows. That is the serif desktop UI this fallback rules out: the rule keeps
// rendering the sans stack even before the first appearance apply, after a
// `documentElement` style reset, or if the variable is dropped by anything else.
import { DEFAULT_UI_FONT_STACK } from "@/styles/theme";

const STYLE_ID = "paseo-ui-font";
const SELECTOR =
  ':is(#root, #overlay-root) *:not([data-pmono]):not([data-pmono] *):not([role="math"]):not([role="math"] *):not(.katex):not(.katex *)';

function sanitizeCssFontStack(fontStack: string): string {
  // Strip anything that could break out of the CSS value or a `var()` fallback;
  // commas/quotes/spaces in a font stack are fine.
  return fontStack
    .replace(/[<>{}();]/g, "")
    .replace(/[\r\n]/g, " ")
    .trim();
}

function buildRootUiFontRule(fallbackStack: string): string {
  const safeFallback = sanitizeCssFontStack(fallbackStack);
  const fallback = safeFallback.length > 0 ? `,${safeFallback}` : "";
  return `${SELECTOR}{font-family:var(--paseo-ui-font${fallback});}`;
}

const RULE = buildRootUiFontRule(DEFAULT_UI_FONT_STACK);

export function applyRootUiFont(uiFontStack: string): void {
  if (typeof document === "undefined") return;
  const value = sanitizeCssFontStack(uiFontStack);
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
