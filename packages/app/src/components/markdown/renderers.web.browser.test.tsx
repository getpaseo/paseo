import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { AssistantFileLinkResolverProvider } from "@/assistant-file-links";
import { MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE } from "@/assistant-selection-copy/markup";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { AgentCommandsProvider } from "@/agent-commands";
import { ComposerEditingSession, useComposerEditingSession } from "@/composer/editing-session";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { i18n } from "@/i18n/i18next";
import { compileMarkdownMatcherPattern } from "@/markdown-matchers/pattern";
import {
  CodeFenceRegistryContext,
  createSurfaceCodeFenceRegistry,
  type CodeFenceRegistry,
} from "./fence";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { LinkModeContext } from "./link-mode";
import { MarkdownRenderer, type MarkdownMatchers } from "./renderer";
import { WEB_RENDERERS } from "./renderers.web";

const Link = WEB_RENDERERS.link;
const LINK_TEXT = "src/index.ts";

let root: Root;
let container: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function anchorPropsFor(url: string) {
  return { href: url };
}

function renderAnchor(link: { url: string; sourceType?: "markdown" | "text" | "inline-code" }) {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  const anchorProps = anchorPropsFor(link.url);
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <Link link={link} anchorProps={anchorProps}>
          {LINK_TEXT}
        </Link>
      </QueryClientProvider>,
    ),
  );
  const anchor = container.querySelector("a");
  if (!anchor) {
    throw new Error("Expected a rendered link");
  }
  return anchor;
}

it("marks a link it recognized from a path for selection copy", () => {
  const anchor = renderAnchor({ url: LINK_TEXT, sourceType: "text" });
  expect(anchor.getAttribute("href")).toBe(LINK_TEXT);
  expect(anchor.getAttribute("data-paseo-markdown-recognized-link")).toBe("true");
});

it("leaves an authored link wrapped", () => {
  const anchor = renderAnchor({ url: "https://example.test/doc", sourceType: "markdown" });
  expect(anchor.hasAttribute("data-paseo-markdown-recognized-link")).toBe(false);
});

const FORWARDED_CLICKS: string[] = [];
const FORWARDED_LINK = { url: "/deploy" };
const FORWARDED_ANCHOR_PROPS = {
  href: "/deploy",
  title: "Deploy",
  target: "_blank",
  rel: "noopener noreferrer",
  className: "forwarded",
  onClick: () => FORWARDED_CLICKS.push("click"),
};
const alwaysPressOnly = () => "press" as const;

it("keeps what the library forwards on a press-only link, apart from the navigation", () => {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  act(() =>
    root.render(
      <LinkModeContext.Provider value={alwaysPressOnly}>
        <Link link={FORWARDED_LINK} anchorProps={FORWARDED_ANCHOR_PROPS}>
          /deploy
        </Link>
      </LinkModeContext.Provider>,
    ),
  );
  const anchor = container.querySelector("a");
  act(() => anchor?.click());

  expect(anchor?.className).toBe("forwarded");
  for (const name of ["href", "title", "target", "rel"]) {
    expect(anchor?.hasAttribute(name), name).toBe(false);
  }
  expect(FORWARDED_CLICKS).toEqual(["click"]);
});

it("rewrites navigable paseo:// links to in-app web routes on browser web and keeps custom app schemes", () => {
  const internalAnchor = renderAnchor({
    url: "paseo://h/srv-1/agent/agent-2",
    sourceType: "markdown",
  });
  expect(internalAnchor.getAttribute("href")).toBe("/h/srv-1/agent/agent-2");

  const customAnchor = renderAnchor({
    url: "vscode://file/tmp/a.ts",
    sourceType: "markdown",
  });
  expect(customAnchor.getAttribute("href")).toBe("vscode://file/tmp/a.ts");
});

const BLOCKED_LINKS = [
  { url: "javascript:alert(1)", sourceType: "markdown" as const },
  { url: "ms-msdt:/id%20PCWDiagnostic", sourceType: "markdown" as const },
  { url: "paseo://pair#offer=secret", sourceType: "markdown" as const },
  { url: "paseo://app/chat", sourceType: "markdown" as const },
];

it("renders blocked and unroutable paseo:// links as inert spans without an anchor", () => {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  for (const blockedLink of BLOCKED_LINKS) {
    const client = new QueryClient();
    const blockedAnchorProps = anchorPropsFor(blockedLink.url);
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Link link={blockedLink} anchorProps={blockedAnchorProps}>
            Blocked label
          </Link>
        </QueryClientProvider>,
      ),
    );
    expect(container.querySelector("a"), `expected no anchor for ${blockedLink.url}`).toBeNull();
    expect(container.textContent).toContain("Blocked label");
  }
});

const NOOP_TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };
const TEST_FORGE_WEB = { host: "github.com", referenceRepository: "paseo-app/paseo" };
const TEST_ACTION_SCOPES = createActionScopeStore();
const TEST_ACTIONS = createActionRegistry({ scopes: TEST_ACTION_SCOPES });

function renderMarkdownWithProviders(
  text: string,
  options: {
    workspaceRoot?: string;
    projectKind?: "git" | "non_git" | null;
    forgeShorthand?: boolean;
    streaming?: boolean;
    codeFences?: CodeFenceRegistry;
    destinations?: "host" | "https";
    matchers?: MarkdownMatchers;
    agentCommands?: boolean;
    onOpenWorkspaceFile?: (target: { path: string }) => void;
    wrap?: (content: ReactNode) => ReactNode;
  } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let content: ReactNode = (
    <MarkdownRenderer
      text={text}
      streaming={options.streaming}
      destinations={options.destinations}
      matchers={options.matchers}
      agentCommands={options.agentCommands}
    />
  );
  if (options.codeFences) {
    content = (
      <CodeFenceRegistryContext.Provider value={options.codeFences}>
        {content}
      </CodeFenceRegistryContext.Provider>
    );
  }
  if (options.workspaceRoot || options.projectKind) {
    content = (
      <AssistantFileLinkResolverProvider
        workspaceRoot={options.workspaceRoot}
        onOpenWorkspaceFile={options.onOpenWorkspaceFile}
        projectKind={options.projectKind ?? undefined}
      >
        {content}
      </AssistantFileLinkResolverProvider>
    );
  }
  if (options.forgeShorthand) {
    content = (
      <ForgeShorthandProvider
        forge="github"
        remoteUrl="https://github.com/paseo-app/paseo.git"
        forgeWeb={TEST_FORGE_WEB}
      >
        {content}
      </ForgeShorthandProvider>
    );
  }
  if (options.wrap) content = options.wrap(content);
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={NOOP_TOAST}>
            <ActionRegistryProvider actions={TEST_ACTIONS} scopes={TEST_ACTION_SCOPES}>
              <button type="button">Before</button>
              {content}
              <button type="button">After</button>
            </ActionRegistryProvider>
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
}

describe("web Markdown link tooltips", () => {
  beforeEach(async () => {
    await preloadMarkdownParser();
  });

  it("shows destination URL tooltip on hover and keyboard focus for external aliased links", async () => {
    renderMarkdownWithProviders("Read [Paseo Docs](https://paseo.sh/docs).");

    const link = page.getByRole("link", { name: "Paseo Docs", exact: true });
    const tooltip = page.getByRole("tooltip");

    await link.hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("https://paseo.sh/docs");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Before" }).click();
    await userEvent.keyboard("{Tab}");
    await expect.element(link).toHaveFocus();
    await expect.element(tooltip).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("https://paseo.sh/docs");

    await userEvent.keyboard("{Tab}");
    await expect.element(page.getByRole("button", { name: "After" })).toHaveFocus();
    await expect.element(tooltip).not.toBeInTheDocument();
  });

  it("shows destination tooltips for paseo:// and custom-scheme links", async () => {
    renderMarkdownWithProviders(
      "Open [worker](paseo://h/srv-1/agent/agent-2) or [editor](vscode://file/tmp/a.ts).",
    );

    const tooltip = page.getByRole("tooltip");

    await page.getByRole("link", { name: "worker", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("paseo://h/srv-1/agent/agent-2");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    await page.getByRole("link", { name: "editor", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("vscode://file/tmp/a.ts");
  });

  it("keeps blocked schemes as inert spans without tooltips", async () => {
    renderMarkdownWithProviders("Ignore [bad](javascript:alert(1)).");

    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toContain("bad");

    await page.getByText("bad", { exact: true }).hover();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  });

  it("skips redundant tooltip for bare autolinks whose visible text matches the URL", async () => {
    renderMarkdownWithProviders("Visit https://example.com or https://example.com/docs today.");

    const originLink = page.getByRole("link", { name: "https://example.com", exact: true });
    await originLink.hover();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();

    const pathLink = page.getByRole("link", { name: "https://example.com/docs", exact: true });
    await pathLink.hover();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();

    await page.getByRole("button", { name: "Before" }).click();
    await userEvent.keyboard("{Tab}");
    await expect.element(originLink).toHaveFocus();
    await expect.element(page.getByRole("tooltip")).not.toBeInTheDocument();
  });

  it("preserves workspace file link tooltipPath and forge shorthand tooltips", async () => {
    renderMarkdownWithProviders(
      'Check [file](/repo/src/index.ts:12), [titled file](/repo/guide.md "Read guide"), and #123.',
      {
        workspaceRoot: "/repo",
        forgeShorthand: true,
      },
    );

    const tooltip = page.getByRole("tooltip");

    const fileLink = page.getByRole("link", { name: "file", exact: true });
    expect(fileLink.element().hasAttribute("title")).toBe(false);
    await fileLink.hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    expect(tooltip.element().textContent).toBe("src/index.ts:12");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    const titledFileLink = page.getByRole("link", { name: "titled file", exact: true });
    expect(titledFileLink.element().hasAttribute("title")).toBe(false);
    await titledFileLink.hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("Read guide");
    await expect.element(tooltip).toHaveTextContent("guide.md");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    await page.getByRole("link", { name: "#123", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect
      .element(tooltip)
      .toHaveTextContent("https://github.com/paseo-app/paseo/issues/123");
  });

  it("shows destination tooltips for www autolinks and mailto links", async () => {
    renderMarkdownWithProviders("Visit www.example.com or email user@example.com.");

    const tooltip = page.getByRole("tooltip");

    await page.getByRole("link", { name: "www.example.com", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("http://www.example.com/");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    await page.getByRole("link", { name: "user@example.com", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("mailto:user@example.com");
  });

  it("renders Markdown link titles in TooltipContent and strips native anchor title", async () => {
    renderMarkdownWithProviders(
      'See [Docs](https://paseo.sh/docs "Official documentation"), [Same](https://paseo.sh/same "https://paseo.sh/same"), and [https://example.com](https://example.com "Titled bare URL").',
    );

    const tooltip = page.getByRole("tooltip");
    const docsLink = page.getByRole("link", { name: "Docs", exact: true });
    expect(docsLink.element().hasAttribute("title")).toBe(false);

    await docsLink.hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("Official documentation");
    await expect.element(tooltip).toHaveTextContent("https://paseo.sh/docs");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    const sameLink = page.getByRole("link", { name: "Same", exact: true });
    expect(sameLink.element().hasAttribute("title")).toBe(false);

    await sameLink.hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    expect(tooltip.element().textContent).toBe("https://paseo.sh/same");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    const bareTitledLink = page.getByRole("link", { name: "https://example.com", exact: true });
    expect(bareTitledLink.element().hasAttribute("title")).toBe(false);
    await bareTitledLink.hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("Titled bare URL");
  });

  it("does not misclassify unresolved file:line or Windows drive links as external protocols", async () => {
    renderMarkdownWithProviders(
      "Check [readme](README.md:10), [docker](Dockerfile:3), [app](C:\\Users\\Me\\App.ts), and [phone](tel:5550100).",
    );

    const tooltip = page.getByRole("tooltip");

    for (const label of ["readme", "docker"]) {
      await page.getByRole("link", { name: label, exact: true }).hover();
      await new Promise((resolve) => setTimeout(resolve, 500));
      await expect.element(tooltip).not.toBeInTheDocument();
    }

    await page.getByRole("link", { name: "app", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    expect(tooltip.element().textContent).toBe("C:/Users/Me/App.ts");

    await page.getByRole("button", { name: "Before" }).hover();
    await expect.element(tooltip).not.toBeInTheDocument();

    await page.getByRole("link", { name: "phone", exact: true }).hover();
    await expect.element(tooltip, { timeout: 2000 }).toBeVisible();
    await expect.element(tooltip).toHaveTextContent("tel:5550100");
  });

  it("renders bare inline code as plain text on a home or non-git root", async () => {
    const bare = "See `standalone-paper.lua` and `/tmp/keep.ts`.";
    renderMarkdownWithProviders(bare, { workspaceRoot: "/Users/djbclark" });
    await expect.element(page.getByText("standalone-paper.lua", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "standalone-paper.lua", exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole("link", { name: "/tmp/keep.ts", exact: true }))
      .toBeVisible();

    renderMarkdownWithProviders(bare, { workspaceRoot: "/opt/wide", projectKind: "non_git" });
    await expect
      .element(page.getByRole("link", { name: "standalone-paper.lua", exact: true }))
      .not.toBeInTheDocument();

    renderMarkdownWithProviders("`standalone-paper.lua`", {
      workspaceRoot: "/repo",
      projectKind: "git",
    });
    await expect
      .element(page.getByRole("link", { name: "standalone-paper.lua", exact: true }))
      .toBeVisible();
  });

  it("inherits non-git kind when an inner provider omits projectKind", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <I18nextProvider i18n={i18n}>
            <ToastApiProvider api={NOOP_TOAST}>
              <AssistantFileLinkResolverProvider workspaceRoot="/srv/notes" projectKind="non_git">
                <AssistantFileLinkResolverProvider workspaceRoot="/srv/notes">
                  <MarkdownRenderer text="See `standalone-paper.lua`." />
                </AssistantFileLinkResolverProvider>
              </AssistantFileLinkResolverProvider>
            </ToastApiProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      ),
    );
    await expect.element(page.getByText("standalone-paper.lua", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "standalone-paper.lua", exact: true }))
      .not.toBeInTheDocument();
  });

  it("propagates a project-kind update through nested providers", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const markup = (projectKind: "git" | "non_git") => (
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={NOOP_TOAST}>
            <AssistantFileLinkResolverProvider workspaceRoot="/srv/notes" projectKind={projectKind}>
              <AssistantFileLinkResolverProvider workspaceRoot="/srv/notes">
                <MarkdownRenderer text="See `standalone-paper.lua`." />
              </AssistantFileLinkResolverProvider>
            </AssistantFileLinkResolverProvider>
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>
    );

    act(() => root.render(markup("non_git")));
    await expect.element(page.getByText("standalone-paper.lua", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "standalone-paper.lua", exact: true }))
      .not.toBeInTheDocument();

    act(() => root.render(markup("git")));
    await expect
      .element(page.getByRole("link", { name: "standalone-paper.lua", exact: true }))
      .toBeVisible();
  });
});

describe("web Markdown block spacing", () => {
  const QUOTE = [
    "> First paragraph of the quote.",
    ">",
    "> Second paragraph of the quote.",
    ">",
    "> Third paragraph of the quote.",
  ].join("\n");

  beforeEach(async () => {
    await preloadMarkdownParser();
  });

  function paragraphGaps(quote: Element) {
    const rects = Array.from(quote.querySelectorAll(":scope > p")).map((p) =>
      p.getBoundingClientRect(),
    );
    return rects.slice(1).map((rect, index) => rect.top - rects[index].bottom);
  }

  function renderedQuoteGaps(text: string, options: { streaming?: boolean } = {}) {
    renderMarkdownWithProviders(text, options);
    const quote = container.querySelector("blockquote");
    if (!quote) {
      throw new Error("Expected a rendered quote");
    }
    return paragraphGaps(quote);
  }

  // The reference is the quote as it renders once the reply is complete and the quote has a block
  // after it, so the expected gap is whatever the document puts between blocks.
  function completedQuoteGaps() {
    const gaps = renderedQuoteGaps(`${QUOTE}\n\nA paragraph after the quote.`);
    expect(gaps).toHaveLength(2);
    expect(gaps.every((gap) => gap > 0)).toBe(true);
    act(() => root.unmount());
    root = createRoot(container);
    return gaps;
  }

  it("keeps every paragraph gap in a quote while text streams below it", () => {
    const expected = completedQuoteGaps();
    const gaps = renderedQuoteGaps(
      `${QUOTE}\n\nThe next paragraph has one complete line.\nAnd a second line still arriving`,
      { streaming: true },
    );
    // The quote and the text below it are separate Markdown documents while streaming.
    expect(container.querySelectorAll(".enrm-text").length).toBeGreaterThan(1);
    expect(gaps).toEqual(expected);
  });

  it("keeps every paragraph gap in a quote that ends the message", () => {
    const expected = completedQuoteGaps();
    expect(renderedQuoteGaps(QUOTE)).toEqual(expected);
    act(() => root.unmount());
    root = createRoot(container);
    expect(renderedQuoteGaps(QUOTE, { streaming: true })).toEqual(expected);
  });

  it.each([
    ["paragraph", "A paragraph\n\nAnother paragraph"],
    ["quote", QUOTE],
    ["list", "- one\n- two\n  - nested"],
    ["quote in a list item", "- one\n  > quoted\n  >\n  > again"],
    ["list in a quote", "> intro\n>\n> - one\n> - two"],
    ["quote in a quote", "> outer\n>\n> > inner\n> >\n> > again"],
    ["code block", "```\nconst a = 1;\n```"],
  ])("adds no space after a final %s", (_name, markdown) => {
    renderMarkdownWithProviders(markdown);
    const text = container.querySelector(".enrm-text");
    if (!text) {
      throw new Error("Expected rendered Markdown");
    }
    // A list or quote is its own formatting context, so a margin on its last descendant adds space
    // below the document instead of collapsing out of it. Every element that ends the document is
    // checked, down to the last leaf.
    const trailingMargins: string[] = [];
    for (let element = text.lastElementChild; element; element = element.lastElementChild) {
      trailingMargins.push(`${element.tagName} ${getComputedStyle(element).marginBottom}`);
    }
    expect(trailingMargins.filter((margin) => !margin.endsWith(" 0px"))).toEqual([]);
  });
});

describe("web Markdown strikethrough", () => {
  beforeEach(async () => {
    await preloadMarkdownParser();
  });

  it("renders single-tilde approximations and paths literally without strikethrough", () => {
    renderMarkdownWithProviders(
      [
        "Add sponsors (~€1,100/mo) and `example.app` (~€400/mo), and core recurring revenue...",
        "",
        "Latencies ~10ms to ~20ms, (~$500) and (~$400), (~/dev/paseo) and (~/Downloads), `~foo~`.",
      ].join("\n"),
    );

    expect(container.querySelectorAll("del, s")).toHaveLength(0);
    expect(container.textContent).toContain("(~€1,100/mo)");
    expect(container.textContent).toContain("(~€400/mo)");
    expect(container.textContent).toContain("(~$500) and (~$400)");
    expect(container.textContent).toContain("(~/dev/paseo) and (~/Downloads)");
    expect(container.querySelector("code")?.textContent).toBe("example.app");
  });

  it("renders double-tilde strikethrough while keeping inline code intact", () => {
    renderMarkdownWithProviders("Keep `~foo~` and strike ~~deleted~~.");

    const struck = container.querySelectorAll("del, s");
    expect(struck).toHaveLength(1);
    expect(struck[0]?.textContent).toBe("deleted");
    expect(container.querySelector("code")?.textContent).toBe("~foo~");
  });
});

describe("web Markdown code fence renderers", () => {
  beforeEach(async () => {
    await preloadMarkdownParser();
  });

  /** Renders `csv` fences as their phase and code, and declines a fence that says "skip". */
  function csvRenderers() {
    return createSurfaceCodeFenceRegistry([
      {
        languages: ["csv"],
        priority: "builtin",
        render: ({ code, phase }) =>
          code === "skip" ? null : (
            <output data-phase={phase} data-code={code}>
              custom
            </output>
          ),
      },
    ]);
  }

  function renderedFences(text: string, options: { streaming?: boolean } = {}) {
    renderMarkdownWithProviders(text, { ...options, codeFences: csvRenderers() });
    return Array.from(container.querySelectorAll("output"), (output) => ({
      phase: output.getAttribute("data-phase"),
      code: output.getAttribute("data-code"),
    }));
  }

  const CLOSED = "```CSV\na,b\n```";

  it("renders a registered fence with its code and leaves declined and unknown ones as code", () => {
    const fences = renderedFences(
      `${CLOSED}\n\n\`\`\`csv\nskip\n\`\`\`\n\n\`\`\`ts\nconst n = 1;\n\`\`\``,
    );

    expect(fences).toEqual([{ phase: "complete", code: "a,b" }]);
    expect(container.textContent).toContain("skip");
    expect(container.textContent).toContain("const n = 1;");
  });

  it("marks only the unclosed fence at the end of a streaming reply as streaming", () => {
    const fences = renderedFences(`${CLOSED}\n\n\`\`\`csv\na,b\n`, { streaming: true });

    expect(fences).toEqual([
      { phase: "complete", code: "a,b" },
      { phase: "streaming", code: "a,b" },
    ]);
  });

  it("completes a fence when its closing fence arrives and when the reply ends", () => {
    expect(renderedFences(`Intro.\n\n${CLOSED}`, { streaming: true })).toEqual([
      { phase: "complete", code: "a,b" },
    ]);
    expect(renderedFences("```csv\na,b")).toEqual([{ phase: "complete", code: "a,b" }]);
  });

  it("keeps a fence in a sealed part of a long streaming reply complete", () => {
    const filler = `${"word ".repeat(500)}\n\n`;
    const fences = renderedFences(`${CLOSED}\n\n${filler}${filler}\`\`\`csv\nc,d\n`, {
      streaming: true,
    });

    expect(container.querySelectorAll(".enrm-text").length).toBeGreaterThan(1);
    expect(fences).toEqual([
      { phase: "complete", code: "a,b" },
      { phase: "streaming", code: "c,d" },
    ]);
  });

  it("keeps every code block in order when a long streamed reply completes", () => {
    const lastLines = Array.from({ length: 15 }, (_, index) => `const last${index} = ${index};`);
    const reply = lastLines
      .map((line) => `\`\`\`ts\n${"const filler = 0;\n".repeat(11)}${line}\n\`\`\``)
      .join("\n\n");

    for (let end = 500; end < reply.length; end += 500) {
      renderMarkdownWithProviders(reply.slice(0, end), { streaming: true });
    }
    expect(container.querySelectorAll(".enrm-text").length).toBeGreaterThan(1);
    renderMarkdownWithProviders(reply);

    const blocks = container.querySelectorAll('pre, [data-paseo-markdown-tag="pre"]');
    expect(
      Array.from(blocks, (block) => block.textContent?.match(/const last\d+ = \d+;/)?.[0]),
    ).toEqual(lastLines);
  });

  it("keeps Mermaid on a surface that adds its own renderers", () => {
    const fences = renderedFences(`${CLOSED}\n\n\`\`\`mermaid\ngraph TD\nA-->B\n\`\`\``);

    expect(fences).toEqual([{ phase: "complete", code: "a,b" }]);
    expect(container.querySelector('[data-testid="mermaid-viewport"]')).not.toBeNull();
  });
});

describe("web Markdown matchers", () => {
  beforeEach(async () => {
    await preloadMarkdownParser();
  });

  /** Claims whatever it is asked about, so a press it did not record never reached it. */
  function recordingMatchers(...patterns: RegExp[]) {
    const pressed: string[] = [];
    const matchers: MarkdownMatchers = {
      patterns: patterns.map((pattern) => {
        const result = compileMarkdownMatcherPattern(pattern);
        if (!result.ok) throw new Error(result.problem);
        return result.pattern;
      }),
      pressFor: (matchedText) => () => {
        pressed.push(matchedText);
      },
    };
    return { matchers, pressed };
  }

  function findLink(label: string) {
    return Array.from(container.querySelectorAll("a")).find((a) => a.textContent === label);
  }

  function linkReading(label: string): HTMLAnchorElement {
    const link = findLink(label);
    if (!link) throw new Error(`Expected a link reading ${label}`);
    return link;
  }

  function press(label: string) {
    const link = linkReading(label);
    act(() => link.click());
  }

  /** The element drawing exactly `text`, link or not. */
  function drawing(text: string): HTMLElement {
    const element = Array.from(container.querySelectorAll<HTMLElement>("a, span")).find(
      (candidate) => candidate.textContent === text,
    );
    if (!element) throw new Error(`Expected an element drawing ${text}`);
    return element;
  }

  async function hoverDecoration(element: HTMLElement): Promise<string> {
    await act(() => userEvent.hover(element));
    const decoration = getComputedStyle(element).textDecorationLine;
    await act(() => userEvent.unhover(element));
    return decoration;
  }

  function expectPressOnly(label: string) {
    const link = linkReading(label);
    for (const name of ["href", "target", "rel", "title"]) {
      expect(link.hasAttribute(name), name).toBe(false);
    }
    expect(link.getAttribute("role")).toBe("link");
    expect(link.tabIndex).toBe(0);
    expect(getComputedStyle(link).cursor).toBe("pointer");
  }

  /** Right-clicks a link and reports whether Paseo's link menu took the event. */
  function opensLinkMenu(label: string) {
    const link = linkReading(label);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => {
      link.dispatchEvent(event);
    });
    return event.defaultPrevented;
  }

  const issueKey = /\bENG-\d+\b/;

  it("presses a matcher's match and leaves Paseo's file link alone", async () => {
    const { matchers, pressed } = recordingMatchers(issueKey);
    const openedFiles: string[] = [];
    renderMarkdownWithProviders("ENG-412 is in src/ENG-1.ts today.", {
      workspaceRoot: "/repo",
      onOpenWorkspaceFile: (target) => openedFiles.push(target.path),
      matchers,
    });

    press("ENG-412");
    press("src/ENG-1.ts");

    await vi.waitFor(() => expect(openedFiles).toEqual(["/repo/src/ENG-1.ts"]));
    expect(pressed).toEqual(["ENG-412"]);
  });

  it.each(["host", "https"] as const)(
    "keeps Paseo's URLs and references ahead of matchers on %s destinations",
    (destinations) => {
      const { matchers, pressed } = recordingMatchers(issueKey);
      // The parser leaves a bracketed host alone, so Paseo's own text pattern is what links it.
      const url = "https://[::1]/ENG-1";
      renderMarkdownWithProviders(`ENG-412, ${url} and paseo-app/paseo#12.`, {
        destinations,
        forgeShorthand: true,
        matchers,
      });
      expect(
        container.querySelectorAll(`a[${MARKDOWN_COPY_RECOGNIZED_LINK_ATTRIBUTE}]`),
      ).toHaveLength(3);

      press("ENG-412");

      expect(pressed).toEqual(["ENG-412"]);
      // A match handed to a matcher gets no menu, and these matchers claim anything.
      expect(opensLinkMenu(url)).toBe(true);
      expect(opensLinkMenu("paseo-app/paseo#12")).toBe(true);
    },
  );

  it("opens a match as Paseo would when no matcher owns it", async () => {
    // Paseo's text pattern leaves a lone file after `/` alone, but still knows how to open one.
    const { matchers } = recordingMatchers(/\/notes\.md/);
    const openedFiles: string[] = [];
    renderMarkdownWithProviders("See /notes.md today.", {
      workspaceRoot: "/repo",
      onOpenWorkspaceFile: (target) => openedFiles.push(target.path),
      matchers: { ...matchers, pressFor: () => null },
    });

    press("/notes.md");

    await vi.waitFor(() => expect(openedFiles).toEqual(["/notes.md"]));
  });

  const filler = `${"word ".repeat(500)}\n\n`;

  it.each([
    ["is the last thing revealed", "See ENG-4"],
    ["is closed only by the stabilizer", "See **ENG-4"],
    ["is written with a Markdown escape", "See ENG\\-4"],
    ["ends the unsealed tail of a long reply", `${filler}${filler}See **ENG-4`],
  ])("leaves the streaming match as text while it %s", (_name, text) => {
    const { matchers } = recordingMatchers(issueKey);
    renderMarkdownWithProviders(text, { streaming: true, matchers });

    expect(findLink("ENG-4")).toBeUndefined();
    expect(container.textContent).toContain("ENG-4");
  });

  it.each([
    ["text follows it in a streaming reply", "See ENG-4 now", true],
    ["it ends a completed reply", "See ENG-4", false],
  ])("presses a match when %s", (_name, text, streaming) => {
    const { matchers, pressed } = recordingMatchers(issueKey);
    renderMarkdownWithProviders(text, { streaming, matchers });

    press("ENG-4");

    expect(pressed).toEqual(["ENG-4"]);
  });

  it("presents a web URL, a match and a still-arriving match each as what it does", async () => {
    const { matchers } = recordingMatchers(issueKey);
    const url = "https://example.com/a";
    const text = `ENG-412 at ${url} then ENG-4`;
    renderMarkdownWithProviders(text, { streaming: true, matchers });

    expect(linkReading(url).getAttribute("href")).toBe(url);
    expectPressOnly("ENG-412");
    expect(await hoverDecoration(linkReading("ENG-412"))).toBe("underline");

    const arriving = drawing("ENG-4");
    expect(arriving.tagName).toBe("SPAN");
    expect(arriving.getAttribute("role")).toBeNull();
    expect(arriving.getAttribute("tabindex")).toBeNull();
    expect(getComputedStyle(arriving).cursor).not.toBe("pointer");
    expect(await hoverDecoration(arriving)).not.toBe("underline");

    // The same message, complete.
    renderMarkdownWithProviders(text, { streaming: false, matchers });
    expectPressOnly("ENG-4");
    expect(opensLinkMenu(url)).toBe(true);
  });

  it("draws a link whose address is still arriving as text", () => {
    renderMarkdownWithProviders("Read [the docs](https://exa", { streaming: true });

    const pending = drawing("the docs");
    expect(findLink("the docs")).toBeUndefined();
    expect(pending.style.overflowWrap).toBe("anywhere");
  });

  it("draws an address an https surface will not open as text", () => {
    renderMarkdownWithProviders("See http://example.com/a today.", { destinations: "https" });

    expect(findLink("http://example.com/a")).toBeUndefined();
    expect(container.textContent).toContain("http://example.com/a");
  });

  function ChatWithCommands({
    composer,
    children,
  }: {
    composer: ComposerEditingSession;
    children: ReactNode;
  }) {
    const editingSession = useComposerEditingSession("chat", composer);
    return (
      <AgentCommandsProvider
        serverId="commands-host"
        agentId="agent-1"
        workspaceId={null}
        editingSession={editingSession}
        enabled
      >
        {children}
      </AgentCommandsProvider>
    );
  }

  /** A composer holding `draft`, as its mounted editor would. */
  function composerWithDraft(initial: string) {
    const session = new ComposerEditingSession();
    let draft = initial;
    session.attachEditor({
      getText: () => draft,
      replaceText: (text) => {
        draft = text;
      },
      focus: () => undefined,
    });
    return { session, draft: () => draft };
  }

  it("presses a slash command with no address to navigate to", async () => {
    const composer = composerWithDraft("Please");
    const connection = createHostConnection();
    const runtime = await connectHostRuntime({
      serverId: "commands-host",
      client: createConnectedHostClient({
        serverId: "commands-host",
        connection,
        answers: {
          listCommands: async () => ({
            requestId: "commands",
            agentId: "agent-1",
            commands: [{ name: "deploy", description: "", argumentHint: "", kind: "skill" }],
            error: null,
          }),
        },
      }),
    });
    onTestFinished(() => runtime.dispose());
    renderMarkdownWithProviders("Run `/deploy` next.", {
      agentCommands: true,
      wrap: (content) => (
        <HostRuntimeStoreProvider store={runtime}>
          <ChatWithCommands composer={composer.session}>{content}</ChatWithCommands>
        </HostRuntimeStoreProvider>
      ),
    });

    await vi.waitFor(() => expectPressOnly("/deploy"));
    act(() => linkReading("/deploy").click());
    expect(composer.draft()).toBe("Please /deploy ");
  });

  it("opens no link menu on a match a matcher owns", () => {
    const { matchers } = recordingMatchers(/\bobsidian:\/\/note\/\d+/);
    const rightClick = (owned: boolean) => {
      renderMarkdownWithProviders("See obsidian://note/1 today", {
        matchers: owned ? matchers : { ...matchers, pressFor: () => null },
      });
      return opensLinkMenu("obsidian://note/1");
    };

    expect(rightClick(true)).toBe(false);
    expect(document.querySelector('[data-testid="markdown-link-menu"]')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    // The same text does get the menu once no matcher owns it.
    expect(rightClick(false)).toBe(true);
  });
});
