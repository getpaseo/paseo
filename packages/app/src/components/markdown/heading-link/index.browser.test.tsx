import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { FileMarkdownPreview } from "@/file-panels/markdown-preview";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { i18n } from "@/i18n/i18next";
import {
  CodeFenceRegistryContext,
  createSurfaceCodeFenceRegistry,
  type CodeFenceRegistry,
} from "../fence";
import { MarkdownRenderer } from "../renderer";

const NOOP_TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };
const TEST_FORGE_WEB = { host: "github.com", referenceRepository: "paseo-app/paseo" };
const FENCE_BOX_STYLE = { minHeight: 340 } as const;

function fillerParagraphs(count: number, label: string): string {
  return Array.from(
    { length: count },
    (_, index) => `${label} filler paragraph ${index + 1} with enough copy to span vertical space.`,
  ).join("\n\n");
}

let root: Root;
let host: HTMLDivElement;
let scroller: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  host = document.createElement("div");
  scroller = document.createElement("div");
  scroller.style.height = "260px";
  scroller.style.width = "640px";
  scroller.style.overflowY = "auto";
  scroller.style.position = "relative";
  host.append(scroller);
  document.body.append(host);
  root = createRoot(scroller);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

function renderInScroller(
  content: ReactNode,
  options: {
    workspaceRoot?: string;
    onOpenWorkspaceFile?: (target: { path: string }) => void;
    forgeShorthand?: boolean;
    codeFences?: CodeFenceRegistry;
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let tree = content;
  if (options.codeFences) {
    tree = (
      <CodeFenceRegistryContext.Provider value={options.codeFences}>
        {tree}
      </CodeFenceRegistryContext.Provider>
    );
  }
  if (options.workspaceRoot) {
    tree = (
      <AssistantFileLinkResolverProvider
        workspaceRoot={options.workspaceRoot}
        onOpenWorkspaceFile={options.onOpenWorkspaceFile}
      >
        {tree}
      </AssistantFileLinkResolverProvider>
    );
  }
  if (options.forgeShorthand) {
    tree = (
      <ForgeShorthandProvider
        forge="github"
        remoteUrl="https://github.com/paseo-app/paseo.git"
        forgeWeb={TEST_FORGE_WEB}
      >
        {tree}
      </ForgeShorthandProvider>
    );
  }
  flushSync(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={NOOP_TOAST}>{tree}</ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
}

function linkByText(label: string, scope: ParentNode = scroller): HTMLAnchorElement {
  const match = Array.from(scope.querySelectorAll("a")).find(
    (anchor) => anchor.textContent === label,
  );
  if (!match) {
    throw new Error(`Expected link reading ${JSON.stringify(label)}`);
  }
  return match;
}

function headingsMatching(text: string, scope: ParentNode = scroller): HTMLElement[] {
  return Array.from(scope.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")).filter(
    (heading) => heading.textContent?.trim() === text,
  );
}

describe("Markdown heading links", () => {
  it("scrolls FileMarkdownPreview to a Korean TOC heading (#6-오류-처리 and percent-encoded)", async () => {
    const source = [
      "---",
      "title: MCP Usage Guide",
      "---",
      "",
      "# MCP Usage Guide",
      "",
      "- [오류 처리](#6-오류-처리)",
      "- [Encoded 오류 처리](#6-%EC%98%A4%EB%A5%98-%EC%B2%98%EB%A6%AC)",
      "",
      fillerParagraphs(24, "Intro"),
      "",
      "## 6. 오류 처리",
      "",
      fillerParagraphs(12, "After"),
    ].join("\n");

    renderInScroller(
      <FileMarkdownPreview
        source={source}
        filePath="docs/MCP_USAGE_GUIDE.md"
        workspaceRoot="/repo"
      />,
      { workspaceRoot: "/repo" },
    );

    const target = headingsMatching("6. 오류 처리")[0];
    expect(target).toBeDefined();
    expect(scroller.scrollTop).toBe(0);
    await expect.element(target!).not.toBeInViewport();

    const rawLink = linkByText("오류 처리");
    expect(rawLink.getAttribute("href")).toBe("#6-오류-처리");
    expect(rawLink.getAttribute("target")).toBeNull();
    expect(rawLink.getAttribute("rel")).toBeNull();

    flushSync(() => rawLink.click());
    expect(scroller.scrollTop).toBeGreaterThan(0);
    await expect.element(target!).toBeInViewport();

    scroller.scrollTop = 0;
    await expect.element(target!).not.toBeInViewport();
    flushSync(() => linkByText("Encoded 오류 처리").click());
    expect(scroller.scrollTop).toBeGreaterThan(0);
    await expect.element(target!).toBeInViewport();
  });

  it("matches GitHub-style slugs for punctuation, inline formatting, CJK, and Unicode", async () => {
    const sections = [
      { label: "Whats New", href: "#whats-new", markdown: "## What's New?", text: "What's New?" },
      { label: "Version", href: "#v123", markdown: "## v1.2.3", text: "v1.2.3" },
      { label: "Ampersand", href: "#foo--bar", markdown: "## Foo & Bar", text: "Foo & Bar" },
      {
        label: "Underscore",
        href: "#my_function",
        markdown: "## my_function()",
        text: "my_function()",
      },
      { label: "Chinese", href: "#一安装", markdown: "## 一、安装", text: "一、安装" },
      {
        label: "Cafe NFD",
        href: "#cafe%CC%81--re%CC%81sume%CC%81",
        markdown: "## Café & Résumé",
        text: "Café & Résumé",
      },
      {
        label: "Emoji",
        href: "#-quick-start",
        markdown: "## 🚀 Quick Start",
        text: "🚀 Quick Start",
      },
      {
        label: "Formatted",
        href: "#6-오류-처리",
        markdown: "## 6. `오류` **처리**",
        text: "6. 오류 처리",
      },
      { label: "Case", href: "#API-Overview", markdown: "## API Overview", text: "API Overview" },
    ];

    const markdown = [
      "# Index",
      "",
      ...sections.map((section) => `- [${section.label}](${section.href})`),
      "",
      ...sections.flatMap((section, index) => [
        fillerParagraphs(12, `Gap ${index}`),
        "",
        section.markdown,
        "",
      ]),
      fillerParagraphs(12, "Tail"),
    ].join("\n");

    renderInScroller(<MarkdownRenderer text={markdown} workspaceRoot="/repo" />, {
      workspaceRoot: "/repo",
    });

    for (const section of sections) {
      const heading = headingsMatching(section.text)[0];
      expect(heading, section.label).toBeDefined();
      scroller.scrollTop = 0;
      await expect.element(heading!).not.toBeInViewport();
      flushSync(() => linkByText(section.label).click());
      expect(scroller.scrollTop, section.label).toBeGreaterThan(0);
      await expect.element(heading!).toBeInViewport();
    }
  });

  it("disambiguates duplicate headings (-1, -2) and reserves literal suffix collisions", async () => {
    const markdown = [
      "# TOC",
      "",
      "- [Literal Foo 1](#foo-1)",
      "- [First Foo](#foo)",
      "- [Second Foo](#foo-2)",
      "- [First Bar](#bar)",
      "- [Second Bar](#bar-1)",
      "- [Literal Bar 1](#bar-1-1)",
      "",
      fillerParagraphs(12, "S0"),
      "",
      "## Foo 1",
      "",
      fillerParagraphs(12, "S1"),
      "",
      "## Foo",
      "",
      fillerParagraphs(12, "S2"),
      "",
      "## Foo",
      "",
      fillerParagraphs(12, "S3"),
      "",
      "## Bar",
      "",
      fillerParagraphs(12, "S4"),
      "",
      "## Bar",
      "",
      fillerParagraphs(12, "S5"),
      "",
      "## Bar 1",
      "",
      fillerParagraphs(12, "S6"),
    ].join("\n");

    renderInScroller(<MarkdownRenderer text={markdown} />);

    const fooHeadings = headingsMatching("Foo");
    const foo1Heading = headingsMatching("Foo 1")[0]!;
    const barHeadings = headingsMatching("Bar");
    const bar1Heading = headingsMatching("Bar 1")[0]!;

    const cases: [string, HTMLElement][] = [
      ["Literal Foo 1", foo1Heading],
      ["First Foo", fooHeadings[0]!],
      ["Second Foo", fooHeadings[1]!],
      ["First Bar", barHeadings[0]!],
      ["Second Bar", barHeadings[1]!],
      ["Literal Bar 1", bar1Heading],
    ];

    for (const [label, expected] of cases) {
      scroller.scrollTop = 0;
      await expect.element(expected).not.toBeInViewport();
      flushSync(() => linkByText(label).click());
      await expect.element(expected).toBeInViewport();
    }
  });

  it("stays scoped to its own document across code fences, nested documents, details, and streamed parts", async () => {
    const registry = createSurfaceCodeFenceRegistry([
      {
        languages: ["custom-box"],
        priority: "plugin",
        render: () => (
          <div style={FENCE_BOX_STYLE}>
            <MarkdownRenderer text={"## Nested Only\n\n## Shared"} />
            <details data-testid="fence-details">
              <summary>More</summary>
              <h2>Inside Details</h2>
            </details>
          </div>
        ),
      },
    ]);

    const firstDoc = [
      "- [Other doc](#only-in-second)",
      "- [Nested doc heading](#nested-only)",
      "- [Shared heading](#shared)",
      "- [Hidden heading](#inside-details)",
      "- [After fence](#after-fence)",
      "",
      "> - [Inside quote](#body-target)",
      ">",
      "> ## Quoted Heading",
      "",
      "```custom-box",
      "payload",
      "```",
      "",
      fillerParagraphs(12, "Middle"),
      "",
      "## Shared",
      "",
      fillerParagraphs(12, "AfterShared"),
      "",
      "## After Fence",
      "",
      fillerParagraphs(12, "Body"),
      "",
      "## Body Target",
      "",
      fillerParagraphs(12, "End1"),
    ].join("\n");

    const secondDoc = [
      fillerParagraphs(12, "Doc2"),
      "",
      "## Only In Second",
      "",
      fillerParagraphs(12, "End2"),
    ].join("\n");

    renderInScroller(
      <div>
        <div data-testid="doc-1">
          <MarkdownRenderer text={firstDoc} />
        </div>
        <div data-testid="doc-2">
          <MarkdownRenderer text={secondDoc} />
        </div>
      </div>,
      { codeFences: registry },
    );

    const doc1 = scroller.querySelector('[data-testid="doc-1"]')!;

    // Must not scroll into sibling document or nested MarkdownRenderer document.
    scroller.scrollTop = 0;
    flushSync(() => linkByText("Other doc", doc1).click());
    expect(scroller.scrollTop).toBe(0);

    flushSync(() => linkByText("Nested doc heading", doc1).click());
    expect(scroller.scrollTop).toBe(0);

    // Outer `#shared` skips the nested document's `## Shared` and scrolls to its own.
    const sharedHeadings = headingsMatching("Shared", doc1);
    expect(sharedHeadings).toHaveLength(2);
    flushSync(() => linkByText("Shared heading", doc1).click());
    await expect.element(sharedHeadings[1]!).toBeInViewport();

    // Opens a closed <details> ancestor inside the same document before scrolling.
    const details = doc1.querySelector<HTMLDetailsElement>('[data-testid="fence-details"]')!;
    expect(details.open).toBe(false);
    scroller.scrollTop = 0;
    flushSync(() => linkByText("Hidden heading", doc1).click());
    expect(details.open).toBe(true);
    await expect.element(headingsMatching("Inside Details", doc1)[0]!).toBeInViewport();

    // Must cross a custom code fence segment inside the same document.
    scroller.scrollTop = 0;
    flushSync(() => linkByText("After fence", doc1).click());
    await expect.element(headingsMatching("After Fence", doc1)[0]!).toBeInViewport();

    // Must reach outside a blockquote even when the blockquote holds its own heading.
    scroller.scrollTop = 0;
    flushSync(() => linkByText("Inside quote", doc1).click());
    await expect.element(headingsMatching("Body Target", doc1)[0]!).toBeInViewport();

    // Streamed document split across a sealed head part and a live tail part must resolve
    // while streaming, before completion rejoins prose parts.
    const streamedPart1 = ["- [Jump late](#late-heading)", "", fillerParagraphs(14, "Stream")].join(
      "\n",
    );
    const streamedLiveTail = `${streamedPart1}\n\n## Late Heading`;
    renderInScroller(<MarkdownRenderer text={streamedPart1} streaming />);
    renderInScroller(<MarkdownRenderer text={streamedLiveTail} streaming />);

    const jumpLateLink = linkByText("Jump late");
    const lateHeading = headingsMatching("Late Heading")[0]!;
    expect(jumpLateLink.closest(".enrm-text")).not.toBe(lateHeading.closest(".enrm-text"));
    scroller.scrollTop = 0;
    await expect.element(lateHeading).not.toBeInViewport();
    flushSync(() => jumpLateLink.click());
    await expect.element(lateHeading).toBeInViewport();
  });

  it("preserves relative file links with fragments, forge shorthand, and ignores missing headings", () => {
    const onOpenWorkspaceFile = vi.fn();
    const source = [
      "- [Other file](./other.md#section)",
      "- [Missing](#does-not-exist)",
      "- [Empty](#)",
      "",
      "Fixes #12",
      "",
      fillerParagraphs(12, "Body"),
      "",
      "## Section",
    ].join("\n");

    renderInScroller(
      <FileMarkdownPreview source={source} filePath="docs/guide.md" workspaceRoot="/repo" />,
      {
        workspaceRoot: "/repo",
        onOpenWorkspaceFile,
        forgeShorthand: true,
      },
    );

    // Relative file link with fragment still routes to the file opener, not same-doc scroll.
    flushSync(() => linkByText("Other file").click());
    expect(onOpenWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(onOpenWorkspaceFile.mock.calls[0]?.[0]).toMatchObject({ path: "/repo/docs/other.md" });
    expect(scroller.scrollTop).toBe(0);

    // Prose forge shorthand #12 still points to GitHub.
    const issueLink = linkByText("#12");
    expect(issueLink.getAttribute("href")).toBe("https://github.com/paseo-app/paseo/issues/12");

    // Missing and empty fragments do not scroll or open files.
    onOpenWorkspaceFile.mockClear();
    flushSync(() => linkByText("Missing").click());
    flushSync(() => linkByText("Empty").click());
    expect(onOpenWorkspaceFile).not.toHaveBeenCalled();
    expect(scroller.scrollTop).toBe(0);
  });

  it("moves keyboard focus to the target heading so Tab continues from that section", async () => {
    const source = [
      "# Guide",
      "",
      "- [Jump to target](#target-section)",
      "- [Second TOC item](#later-section)",
      "",
      fillerParagraphs(20, "Intro"),
      "",
      "## Target Section",
      "",
      "Read [section link](https://example.com/after-target).",
      "",
      fillerParagraphs(12, "After"),
      "",
      "## Later Section",
    ].join("\n");

    renderInScroller(<MarkdownRenderer text={source} />);

    const tocLink = linkByText("Jump to target");
    const targetHeading = headingsMatching("Target Section")[0]!;
    const afterTargetLink = linkByText("section link");

    tocLink.focus();
    await userEvent.keyboard("{Enter}");

    await expect.element(targetHeading).toBeInViewport();
    expect(document.activeElement).toBe(targetHeading);

    await userEvent.tab();
    expect(document.activeElement).toBe(afterTargetLink);
    expect(targetHeading.hasAttribute("tabindex")).toBe(false);
  });
});
