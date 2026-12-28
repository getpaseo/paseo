import { Component, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { useMenuContext } from "@/components/ui/menu";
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

let missingMenuRoot = false;
function markMissingMenuRoot() {
  missingMenuRoot = true;
}

class CatchMissingMenuRoot extends Component<
  { onMissing: () => void; children: ReactNode },
  { caught: boolean }
> {
  override state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  override componentDidCatch() {
    this.props.onMissing();
  }
  override render() {
    return this.state.caught ? null : this.props.children;
  }
}

it("does not mount a menu root around children while closed, and unmounts its surface on dismiss", async () => {
  missingMenuRoot = false;
  let textView: TextViewProps = null;
  function MenuRootProbe() {
    useMenuContext("MenuRootProbe");
    return null;
  }
  function TextViewProbe() {
    textView = useLinkMenuLongPress("[docs](https://example.com/docs)");
    return null;
  }
  const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  try {
    flushSync(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <ToastApiProvider api={toast}>
              <ActionRegistryProvider actions={actions} scopes={scopes}>
                <LinkMenu describeLink={describeLink}>
                  <TextViewProbe />
                  <CatchMissingMenuRoot onMissing={markMissingMenuRoot}>
                    <MenuRootProbe />
                  </CatchMissingMenuRoot>
                </LinkMenu>
              </ActionRegistryProvider>
            </ToastApiProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });
  } finally {
    consoleErrorSpy.mockRestore();
  }

  expect(missingMenuRoot).toBe(true);
  expect(document.querySelector('[data-testid="markdown-link-menu"]')).toBeNull();

  // Opening mounts the menu at the gesture coordinates.
  flushSync(() =>
    textView?.onLinkContextMenu({
      url: "https://example.com/docs",
      sourceType: "markdown",
      pageX: 260,
      pageY: 180,
    }),
  );
  await expect.poll(() => menuDistanceFrom(260, 180)).toBeLessThan(16);

  // Dismissing via backdrop unmounts the surface and allows clean reopen at new coordinates.
  const backdrop = document.querySelector<HTMLElement>(
    '[data-testid="markdown-link-menu-backdrop"]',
  );
  expect(backdrop).not.toBeNull();
  flushSync(() => backdrop?.click());
  await expect.poll(() => document.querySelector('[data-testid="markdown-link-menu"]')).toBeNull();

  flushSync(() =>
    textView?.onLinkContextMenu({
      url: "https://example.com/next",
      sourceType: "markdown",
      pageX: 140,
      pageY: 220,
    }),
  );
  await expect.poll(() => menuDistanceFrom(140, 220)).toBeLessThan(16);
});
