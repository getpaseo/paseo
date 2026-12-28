import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { MarkdownRenderer } from "./renderer";

let root: Root;
let container: HTMLDivElement;

const toast = { show: () => () => {}, copied: () => {}, error: () => {} };
const queryClient = new QueryClient();

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

function render(text: string) {
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={toast}>
            <MarkdownRenderer text={text} />
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
}

/** The item's lines as the reader sees them, top to bottom. */
function linesOf(item: Element): string[] {
  return (item as HTMLElement).innerText
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

it("keeps a paragraph after a nested list below that list, on its own line", async () => {
  render(
    [
      "1. **Which way?** (Compared on the page.)",
      "   - **a)** First option.",
      "   - **b)** Second option.",
      "",
      "   RECOMMENDATION: **a**, because it is simpler.",
      "",
      "2. **Next question?** More text.",
    ].join("\n"),
  );

  const item = container.querySelector("ol > li");
  expect(item).not.toBeNull();
  expect(linesOf(item!)).toEqual([
    "Which way? (Compared on the page.)",
    "a) First option.",
    "b) Second option.",
    "RECOMMENDATION: a, because it is simpler.",
  ]);
});

it("puts each paragraph of a list item on its own line", async () => {
  render(["- First paragraph.", "", "  Second paragraph."].join("\n"));

  const item = container.querySelector("ul > li");
  expect(linesOf(item!)).toEqual(["First paragraph.", "Second paragraph."]);
});

it("keeps a one-paragraph item and its marker on one line", async () => {
  render(["1. Only line.", "2. Another."].join("\n"));

  const items = container.querySelectorAll("ol > li");
  expect(Array.from(items, (item) => linesOf(item))).toEqual([["Only line."], ["Another."]]);
  expect(items[0]!.querySelector("p")).toBeNull();
});

it.each([
  ["ltr", "normal"],
  ["rtl", "embed"],
])("keeps inline code left-to-right in a %s list", (direction, embedding) => {
  container.dir = direction;
  render("- `config.json`");
  const code = container.querySelector("li code")!;
  const style = getComputedStyle(code);
  expect(style.direction).toBe("ltr");
  expect(style.unicodeBidi).toBe(embedding);
});
