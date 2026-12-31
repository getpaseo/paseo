import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { EnrichedMarkdownText, preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { MarkdownRenderer } from "./renderer";

let root: Root;
let container: HTMLDivElement;

const toast = { show: () => () => {}, copied: () => {}, error: () => {} };
const queryClient = new QueryClient();
const openImageMenu = () => {};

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
  vi.restoreAllMocks();
});

// React warns once per prop name per test file, so both shapes render in one test in a file of
// their own: an earlier render that already logged the warning would hide a regression.
it("keeps the native-only onImageContextMenu prop off the web Markdown DOM", () => {
  const consoleError = vi.spyOn(console, "error");

  // An assistant reply renders with onImageContextMenu={undefined} on web.
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={toast}>
            <MarkdownRenderer text="hello" />
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
  expect(container.querySelector(".enrm-text")?.textContent).toBe("hello");

  flushSync(() => {
    root.render(<EnrichedMarkdownText markdown="hello" onImageContextMenu={openImageMenu} />);
  });
  expect(container.querySelector(".enrm-text")?.textContent).toBe("hello");

  const warnings = consoleError.mock.calls.map((args) => args.map(String).join(" "));
  expect(warnings.filter((warning) => warning.includes("onImageContextMenu"))).toEqual([]);
});
