// @vitest-environment jsdom
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import type { LinkHoverEvent } from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssistantFileLinkResolverProvider,
  type AssistantFileLinkResolverProviderProps,
} from "@/assistant-file-links";

type DirectorySuggestionsFn = NonNullable<
  AssistantFileLinkResolverProviderProps["client"]
>["getDirectorySuggestions"];
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { i18n } from "@/i18n/i18next";
import { markdownLinkSource } from "../source";
import { LinkHover, useLinkHover, type LinkHoverSubject } from "./index.gpui";

vi.mock("@/hooks/pointer-capabilities", () => ({
  usePointerCapabilities: () => ({ finePointer: true, touchScreen: false }),
  hasFinePointer: () => true,
  hasTouchPrimaryPointer: () => false,
  useIsTouchPrimaryPointer: () => false,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({
    open,
    anchorRect,
    children,
  }: {
    open?: boolean;
    anchorRect?: { x: number; y: number; width: number; height: number } | null;
    children: React.ReactNode;
  }) =>
    open ? (
      <div
        data-testid="mock-tooltip"
        data-anchor={
          anchorRect
            ? `${anchorRect.x},${anchorRect.y},${anchorRect.width},${anchorRect.height}`
            : ""
        }
      >
        {children}
      </div>
    ) : null,
  TooltipContent: ({ children, testID }: { children: React.ReactNode; testID?: string }) => (
    <div data-testid={testID ?? "tooltip-content"} role="tooltip">
      {children}
    </div>
  ),
}));

const ANCHOR = { x: 120, y: 240, width: 64, height: 18 };

function hoverEvent(overrides: Partial<LinkHoverEvent> = {}): LinkHoverEvent {
  return {
    hovered: true,
    url: "https://paseo.sh/docs",
    sourceType: "markdown",
    title: "",
    text: "Paseo Docs",
    ...ANCHOR,
    ...overrides,
  };
}

function describeWeb(link: { url: string }): LinkHoverSubject {
  return { kind: "web", url: link.url };
}

function makeClient(getDirectorySuggestions: DirectorySuggestionsFn) {
  return { getDirectorySuggestions };
}

function renderLinkHover(options?: {
  markdown?: string;
  workspaceRoot?: string;
  describeHover?: (link: {
    url: string;
    sourceType?: "markdown" | "text" | "inline-code";
  }) => LinkHoverSubject | null;
  getDirectorySuggestions?: DirectorySuggestionsFn;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let handlers: ReturnType<typeof useLinkHover> = null;
  function Probe() {
    handlers = useLinkHover();
    return null;
  }

  const defaultDescribe = (link: {
    url: string;
    sourceType?: "markdown" | "text" | "inline-code";
  }): LinkHoverSubject => ({
    kind: "source",
    source: markdownLinkSource(link.url, link.sourceType),
  });

  const client = options?.getDirectorySuggestions
    ? makeClient(options.getDirectorySuggestions)
    : null;

  const ui = (markdown: string) => (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <AssistantFileLinkResolverProvider
          serverId="srv-1"
          workspaceRoot={options?.workspaceRoot ?? "/repo"}
          client={client}
        >
          <ForgeShorthandProvider serverId="srv-1" forge={null} remoteUrl={null} forgeWeb={null}>
            <LinkHover
              markdown={markdown}
              describeHover={options?.describeHover ?? defaultDescribe}
            >
              <Probe />
            </LinkHover>
          </ForgeShorthandProvider>
        </AssistantFileLinkResolverProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );

  const rendered = render(ui(options?.markdown ?? "Read [Paseo Docs](https://paseo.sh/docs)."));
  return {
    ...rendered,
    rerenderMarkdown(markdown: string) {
      rendered.rerender(ui(markdown));
    },
    emitHover(event: LinkHoverEvent) {
      act(() => {
        handlers?.onLinkHover(event);
      });
    },
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  await i18n.changeLanguage("en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("GPUI Markdown LinkHover", () => {
  it("shows destination URL tooltip after hover delay anchored at link bounds and clears on leave", () => {
    const view = renderLinkHover();

    view.emitHover(hoverEvent());
    expect(view.queryByRole("tooltip")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(400);
    });
    const tooltip = view.getByRole("tooltip");
    expect(tooltip.textContent).toBe("https://paseo.sh/docs");
    expect(view.getByTestId("mock-tooltip").getAttribute("data-anchor")).toBe("120,240,64,18");

    view.emitHover(hoverEvent({ hovered: false, url: "", text: "" }));
    expect(view.queryByRole("tooltip")).toBeNull();
  });

  it("shows title and destination together and skips redundant bare autolinks", () => {
    const view = renderLinkHover();

    view.emitHover(
      hoverEvent({
        url: "/repo/guide.md",
        title: "Read guide",
        text: "titled file",
      }),
    );
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(view.getByRole("tooltip").textContent).toContain("Read guide");
    expect(view.getByRole("tooltip").textContent).toContain("guide.md");

    // Redundant bare autolink shows no tooltip.
    view.emitHover(
      hoverEvent({
        url: "https://example.com",
        title: "",
        text: "https://example.com",
      }),
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(view.queryByRole("tooltip")).toBeNull();
  });

  it("prefetches and shows resolved workspace file path on hover", async () => {
    const getDirectorySuggestions = vi.fn<DirectorySuggestionsFn>(async () => ({
      entries: [{ path: "packages/app/src/index.ts", kind: "file" as const }],
      error: null,
    }));
    const view = renderLinkHover({
      workspaceRoot: "/repo",
      getDirectorySuggestions,
    });

    view.emitHover(
      hoverEvent({
        url: "index.ts:12",
        sourceType: "text",
        text: "index.ts:12",
      }),
    );
    expect(getDirectorySuggestions).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });

    expect(view.getByRole("tooltip").textContent).toBe("packages/app/src/index.ts:12");
  });

  it("suppresses tooltip for inert links and resets when markdown changes", () => {
    const view = renderLinkHover({
      describeHover: (link) =>
        link.url.startsWith("javascript:") ? null : { kind: "web", url: link.url },
    });

    view.emitHover(hoverEvent({ url: "javascript:alert(1)", text: "bad" }));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(view.queryByRole("tooltip")).toBeNull();

    view.emitHover(hoverEvent({ url: "https://paseo.sh/next", text: "next" }));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(view.getByRole("tooltip").textContent).toBe("https://paseo.sh/next");

    view.rerenderMarkdown("Updated message without links.");
    expect(view.queryByRole("tooltip")).toBeNull();
  });

  it("suppresses bare HTTPS autolinks on web subjects while showing forge shorthand destinations", () => {
    const view = renderLinkHover({
      describeHover: (link) =>
        link.url === "#123"
          ? { kind: "forge", url: "https://github.com/getpaseo/paseo/issues/123" }
          : { kind: "web", url: link.url },
    });

    view.emitHover(
      hoverEvent({ url: "https://example.com", text: "https://example.com", sourceType: "text" }),
    );
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(view.queryByRole("tooltip")).toBeNull();

    view.emitHover(
      hoverEvent({ url: "https://example.com", text: "Docs", sourceType: "markdown" }),
    );
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(view.getByRole("tooltip").textContent).toBe("https://example.com/");

    view.emitHover(hoverEvent({ url: "#123", text: "#123", sourceType: "text" }));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(view.getByRole("tooltip").textContent).toBe(
      "https://github.com/getpaseo/paseo/issues/123",
    );
  });

  it("ignores a stale leave from one Markdown segment after another segment enters a link", () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let segmentA: ReturnType<typeof useLinkHover> = null;
    let segmentB: ReturnType<typeof useLinkHover> = null;
    function SegmentA() {
      segmentA = useLinkHover();
      return null;
    }
    function SegmentB() {
      segmentB = useLinkHover();
      return null;
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <AssistantFileLinkResolverProvider serverId="srv-1" workspaceRoot="/repo" client={null}>
            <ForgeShorthandProvider serverId="srv-1" forge={null} remoteUrl={null} forgeWeb={null}>
              <LinkHover markdown="before ```code``` after" describeHover={describeWeb}>
                <SegmentA />
                <SegmentB />
              </LinkHover>
            </ForgeShorthandProvider>
          </AssistantFileLinkResolverProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    );

    act(() => {
      segmentA?.onLinkHover(hoverEvent({ url: "https://paseo.sh/a", text: "Link A" }));
    });
    // Segment B enters during capture before Segment A's deferred leave arrives.
    act(() => {
      segmentB?.onLinkHover(hoverEvent({ url: "https://paseo.sh/b", text: "Link B" }));
      segmentA?.onLinkHover(hoverEvent({ hovered: false, url: "", text: "" }));
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(view.getByRole("tooltip").textContent).toBe("https://paseo.sh/b");

    act(() => {
      segmentB?.onLinkHover(hoverEvent({ hovered: false, url: "", text: "" }));
    });
    expect(view.queryByRole("tooltip")).toBeNull();
  });
});
