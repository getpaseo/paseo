import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { LinkMenu, useLinkMenuLongPress } from "./index";
import type { LinkMenuLink } from "./internal/types";

// The long-press and right-click handlers exist only where Markdown is a native text view, and
// the gate is read when the platform module loads, so this has to run before every import.
await vi.hoisted(async () => {
  const { Platform } = await import("react-native");
  (Platform as { OS: string }).OS = "ios";
});

let root: Root;
let container: HTMLDivElement;

const toast = { show: () => () => {}, copied: () => {}, error: () => {} };
const queryClient = new QueryClient();
const scopes = createActionScopeStore();
const actions = createActionRegistry({ scopes });

beforeEach(async () => {
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  described.length = 0;
  flushSync(() => root.unmount());
  container.remove();
});

type TextViewProps = ReturnType<typeof useLinkMenuLongPress>;

const described: LinkMenuLink[] = [];

function describeLink(link: LinkMenuLink) {
  described.push(link);
  return { kind: "link" as const, linkKind: "web" as const, url: link.url, workspace: null };
}

function renderMarkdownLinks(markdown: string) {
  let textView: TextViewProps = null;
  function TextView() {
    textView = useLinkMenuLongPress(markdown);
    return null;
  }
  flushSync(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={toast}>
            <ActionRegistryProvider actions={actions} scopes={scopes}>
              <LinkMenu describeLink={describeLink}>
                <TextView />
              </LinkMenu>
            </ActionRegistryProvider>
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );
  });
  return {
    rightClick(event: Parameters<NonNullable<TextViewProps>["onLinkContextMenu"]>[0]) {
      flushSync(() => textView?.onLinkContextMenu(event));
    },
  };
}

/** The open menu's distance from `x`, `y`. It parks off screen until it has measured itself. */
function menuDistanceFrom(x: number, y: number) {
  const menu = document.querySelector('[data-testid="markdown-link-menu"]');
  if (!menu) return Number.POSITIVE_INFINITY;
  const corner = menu.getBoundingClientRect();
  return Math.max(Math.abs(corner.left - x), Math.abs(corner.top - y));
}

it.each([
  ["a web link", "[docs](https://example.com/docs)", "https://example.com/docs", "markdown"],
  ["a workspace file path", "See src/app.ts:12", "src/app.ts:12", "text"],
  ["a file path in inline code", "See `src/app.ts:12`", "src/app.ts:12", "inline-code"],
] as const)(
  "opens the menu for %s where it was right-clicked",
  async (_, markdown, url, sourceType) => {
    const view = renderMarkdownLinks(markdown);

    view.rightClick({ url, sourceType, pageX: 320, pageY: 240 });

    expect(described).toEqual([{ url, sourceType }]);
    await expect.poll(() => menuDistanceFrom(320, 240)).toBeLessThan(16);
  },
);
