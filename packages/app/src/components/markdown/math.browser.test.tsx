import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  EnrichedMarkdownText,
  getLoadedKaTeX,
  preloadMarkdownParser,
} from "react-native-enriched-markdown";
import { KaTeXRenderer } from "react-native-enriched-markdown/src/web/renderers/KaTeXRenderer";
import type { KaTeXInstance } from "react-native-enriched-markdown/src/web/katex";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRootUiFont } from "@/appearance/apply-root-font.web";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { darkTheme, lightTheme } from "@/styles/theme";
import { MarkdownRenderer } from "./renderer";
import { createMarkdownStyles } from "./styles";
import { WEB_RENDERERS } from "./renderers.web";

let root: Root;
let container: HTMLDivElement;

const toast = { show: () => () => {}, copied: () => {}, error: () => {} };
const queryClient = new QueryClient();
const MATH_FLAGS = { latexMath: true, admonitions: true };
const EMPTY_STYLE = {};

function renderFakeKatex(content: string, katex: KaTeXInstance, displayMode: boolean) {
  flushSync(() => {
    root.render(
      <KaTeXRenderer
        content={content}
        katex={katex}
        displayMode={displayMode}
        style={EMPTY_STYLE}
      />,
    );
  });
}

function wrapProviders(node: React.ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <ToastApiProvider api={toast}>{node}</ToastApiProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  container = document.createElement("div");
  container.id = "root";
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  document.getElementById("paseo-ui-font")?.remove();
  document.documentElement.style.removeProperty("--paseo-ui-font");
});

describe("web KaTeX math rendering", () => {
  it("does not load KaTeX when rendering prose without math", async () => {
    expect(getLoadedKaTeX()).toBeNull();

    flushSync(() => {
      root.render(
        wrapProviders(
          <MarkdownRenderer text="Costs $5 and $10, or $100/mo, with $PATH and \[1, 2\]." />,
        ),
      );
    });

    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(getLoadedKaTeX()).toBeNull();
    expect(container.querySelector('[role="math"]')).toBeNull();
    expect(container.textContent).toContain("Costs $5 and $10, or $100/mo");
    expect(container.textContent).toContain("$PATH");
  });

  it("lazily loads KaTeX and .woff2-only CSS for math, renders all 5 syntaxes, and renders synchronously on second mount", async () => {
    applyRootUiFont("'Custom UI Font', sans-serif");

    const markdown = [
      "Inline $E = mc^2$ and \\(a^2 + b^2 = c^2\\).",
      "",
      "$$x^2 + y^2 = z^2$$",
      "",
      "\\[\\int_0^1 x^2\\,dx\\]",
      "",
      "```math",
      "\\sum_{i=1}^n i",
      "```",
    ].join("\n");

    flushSync(() => {
      root.render(wrapProviders(<MarkdownRenderer text={markdown} />));
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll('[role="math"] .katex').length).toBe(5);
    });

    expect(getLoadedKaTeX()).not.toBeNull();

    const styleEl = document.getElementById("paseo-katex-css");
    expect(styleEl).not.toBeNull();
    const css = styleEl?.textContent ?? "";
    expect(css).toContain(".woff2");
    expect(css).not.toContain('.woff")');
    expect(css).not.toContain('.ttf")');

    const mathNodes = Array.from(container.querySelectorAll<HTMLElement>('[role="math"]'));
    expect(mathNodes.map((el) => el.dataset.display)).toEqual([
      "inline",
      "inline",
      "block",
      "block",
      "block",
    ]);
    expect(mathNodes[0]?.dataset.mathSource).toBe("$E = mc^2$");
    expect(mathNodes[2]?.dataset.mathSource).toBe("$$\nx^2 + y^2 = z^2\n$$");
    expect(mathNodes[0]?.querySelector(".katex-mathml")).not.toBeNull();
    expect(mathNodes[0]?.querySelector(".katex-html")).not.toBeNull();

    // KaTeX font is preserved even when applyRootUiFont is active on #root.
    const mathInner = mathNodes[0]!.querySelector<HTMLElement>(".katex")!;
    expect(getComputedStyle(mathInner).fontFamily).toContain("KaTeX_Main");

    // Second mount renders synchronously from module cache without raw-TeX flash.
    const secondHost = document.createElement("div");
    document.body.append(secondHost);
    const secondRoot = createRoot(secondHost);
    try {
      flushSync(() => {
        secondRoot.render(
          wrapProviders(
            <EnrichedMarkdownText
              markdown="Instant $x + 1$"
              flavor="github"
              md4cFlags={MATH_FLAGS}
              renderers={WEB_RENDERERS}
            />,
          ),
        );
      });
      // Immediately available after synchronous flushSync without waiting for timers.
      expect(secondHost.querySelector('[role="math"] .katex')).not.toBeNull();
    } finally {
      flushSync(() => secondRoot.unmount());
      secondHost.remove();
    }
  });

  it.each([
    ["light", lightTheme],
    ["dark", darkTheme],
  ] as const)(
    "renders display and inline math cleanly in %s theme with horizontal scroll",
    async (_name, theme) => {
      const { markdownStyle } = createMarkdownStyles(theme, { blockGap: 16 });
      const wideEquation = `$$${Array.from({ length: 12 }, (_, i) => `x_{${i}}`).join(" + ")}$$`;

      flushSync(() => {
        root.render(
          wrapProviders(
            <EnrichedMarkdownText
              markdown={`Inline $x$ and:\n\n${wideEquation}`}
              markdownStyle={markdownStyle}
              flavor="github"
              md4cFlags={MATH_FLAGS}
              renderers={WEB_RENDERERS}
            />,
          ),
        );
      });

      await vi.waitFor(() => {
        expect(container.querySelectorAll('[role="math"] .katex').length).toBe(2);
      });

      const blockMath = container.querySelector<HTMLElement>(
        '[role="math"][data-display="block"]',
      )!;
      expect(blockMath.style.backgroundColor).toBe("transparent");
      expect(blockMath.style.overflowX).toBe("auto");
      expect(blockMath.style.textAlign).toBe("center");
    },
  );

  it("caches up to 256 rendered formulas in KaTeXRenderer using LRU eviction", () => {
    const renderToString = vi.fn((expr: string) => `<span class="katex">${expr}</span>`);
    const fakeKatex: KaTeXInstance = { renderToString };

    renderFakeKatex("x_0", fakeKatex, false);
    renderFakeKatex("x_0", fakeKatex, false);
    expect(renderToString).toHaveBeenCalledTimes(1);
    expect(renderToString).toHaveBeenCalledWith("x_0", {
      output: "htmlAndMathml",
      displayMode: false,
      throwOnError: false,
      trust: false,
      maxSize: 20,
      maxExpand: 1000,
      strict: "ignore",
    });

    // Display mode uses a distinct cache key from inline mode.
    renderFakeKatex("x_0", fakeKatex, true);
    expect(renderToString).toHaveBeenCalledTimes(2);

    // Fill 255 more entries (total 257 -> evicts oldest non-MRU entry `0:x_0`).
    for (let i = 1; i <= 255; i += 1) {
      renderFakeKatex(`x_${i}`, fakeKatex, false);
    }
    expect(renderToString).toHaveBeenCalledTimes(257);

    // `0:x_1` is still cached; `0:x_0` was evicted.
    renderFakeKatex("x_1", fakeKatex, false);
    expect(renderToString).toHaveBeenCalledTimes(257);

    renderFakeKatex("x_0", fakeKatex, false);
    expect(renderToString).toHaveBeenCalledTimes(258);
  });
});
