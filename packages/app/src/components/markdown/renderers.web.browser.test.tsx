import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { i18n } from "@/i18n/i18next";
import { MarkdownPaseoLinksContext } from "./paseo-links-context";
import { WEB_RENDERERS } from "./renderers.web";
import { PENDING_MARKDOWN_LINK } from "./streaming";
import { MarkdownStreamingContext } from "./streaming-context";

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

function renderAnchor(
  link: { url: string; sourceType?: "markdown" | "text" | "inline-code" },
  options: { allowPaseoLinks?: boolean } = {},
) {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  const anchorProps = anchorPropsFor(link.url);
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <MarkdownPaseoLinksContext.Provider value={options.allowPaseoLinks ?? false}>
          <Link link={link} anchorProps={anchorProps}>
            {LINK_TEXT}
          </Link>
        </MarkdownPaseoLinksContext.Provider>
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

const PENDING_LINK = { url: PENDING_MARKDOWN_LINK, sourceType: "markdown" as const };
const PENDING_ANCHOR_PROPS = {
  href: PENDING_MARKDOWN_LINK,
  style: { color: "rgb(56, 189, 248)" },
};

it("renders a pending streaming link as a non-interactive link-styled span", () => {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  const client = new QueryClient();
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <MarkdownStreamingContext.Provider value={true}>
          <Link link={PENDING_LINK} anchorProps={PENDING_ANCHOR_PROPS}>
            Paseo docs
          </Link>
        </MarkdownStreamingContext.Provider>
      </QueryClientProvider>,
    ),
  );
  expect(container.querySelector("a")).toBeNull();
  const span = container.querySelector("span");
  expect(span?.textContent).toBe("Paseo docs");
  expect(span?.style.color).toBe("rgb(56, 189, 248)");
  expect(span?.style.overflowWrap).toBe("anywhere");
});

it("rewrites navigable paseo:// links to in-app web routes when allowPaseoLinks is enabled and keeps custom app schemes", () => {
  const internalAnchor = renderAnchor(
    {
      url: "paseo://h/srv-1/agent/agent-2",
      sourceType: "markdown",
    },
    { allowPaseoLinks: true },
  );
  expect(internalAnchor.getAttribute("href")).toBe("/h/srv-1/agent/agent-2");

  const customAnchor = renderAnchor({
    url: "vscode://file/tmp/a.ts",
    sourceType: "markdown",
  });
  expect(customAnchor.getAttribute("href")).toBe("vscode://file/tmp/a.ts");
});

const DISALLOWED_INTERNAL_LINKS = [
  { url: "paseo://h/srv-1/agent/agent-2", sourceType: "markdown" as const },
  { url: "paseo://h/srv-1/workspace/wks-1/terminal/trm-1", sourceType: "markdown" as const },
  { url: "paseo://settings/general", sourceType: "markdown" as const },
];

it("renders internal paseo:// links as inert spans when allowPaseoLinks is disabled", () => {
  if (!Link) {
    throw new Error("Expected a web link renderer");
  }
  for (const internalLink of DISALLOWED_INTERNAL_LINKS) {
    const client = new QueryClient();
    const internalAnchorProps = anchorPropsFor(internalLink.url);
    act(() =>
      root.render(
        <QueryClientProvider client={client}>
          <Link link={internalLink} anchorProps={internalAnchorProps}>
            Inert internal link
          </Link>
        </QueryClientProvider>,
      ),
    );
    expect(container.querySelector("a"), `expected no anchor for ${internalLink.url}`).toBeNull();
    expect(container.textContent).toContain("Inert internal link");
  }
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
