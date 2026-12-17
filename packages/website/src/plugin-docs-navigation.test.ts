import { describe, expect, it } from "vitest";
import {
  type DocsNavNode,
  type DocsProductId,
  getDoc,
  getDocs,
  getDocsInSidebarOrder,
  getDocsProducts,
  getLegacyDocsRedirect,
  parseHeadings,
} from "./docs";
import { getTranslator, type Locale } from "./i18n";
import { buildLlmsTxt } from "./llms";

function sidebar(product: DocsProductId, locale: Locale): DocsNavNode[] {
  return getDocsProducts(locale).find((candidate) => candidate.id === product)!.tree;
}

function section(product: DocsProductId, label: string, locale: Locale): DocsNavNode | undefined {
  return sidebar(product, locale).find((node) => node.type === "category" && node.label === label);
}

/** A sidebar as indented labels, which is what a reader scans. */
function outline(nodes: DocsNavNode[], depth = 0): string[] {
  return nodes.flatMap((node) => [
    `${"  ".repeat(depth)}${node.label}`,
    ...(node.type === "page" ? [] : outline(node.children, depth + 1)),
  ]);
}

function sectionLabels(locale: Locale): string[] {
  return getDocsProducts(locale)
    .flatMap((product) => product.tree)
    .map((node) => node.label);
}

describe("docs frontmatter", () => {
  it.each(["en", "zh-CN"] as const)("gives every %s page a title and a description", (locale) => {
    const incomplete = getDocs(locale)
      .filter((doc) => !doc.frontmatter.title || !doc.frontmatter.description)
      .map((doc) => doc.sourcePath);
    expect(incomplete).toEqual([]);
  });

  it("puts every page in a sidebar category", () => {
    const uncategorized = getDocs("en")
      .filter((doc) => !doc.frontmatter.category)
      .map((doc) => doc.sourcePath);
    expect(uncategorized).toEqual([]);
  });
});

describe("docs products", () => {
  it.each(["en", "zh-CN"] as const)("opens each %s product on its own first page", (locale) => {
    expect(getDocsProducts(locale).map(({ id, href }) => [id, href])).toEqual([
      ["core", "/docs"],
      ["hub", "/docs/hub"],
      ["plugins", "/docs/plugins"],
      ["sdk", "/docs/sdk"],
    ]);
  });

  it("lists every page in exactly one product's sidebar", () => {
    const listed = getDocsInSidebarOrder("en").map((doc) => doc.href);
    expect(new Set(listed)).toEqual(new Set(getDocs("en").map((doc) => doc.href)));
    expect(listed).toHaveLength(getDocs("en").length);
  });

  it("splits Hub into sections, keeping only Self-hosting as a nested group", () => {
    expect(outline(sidebar("hub", "en"))).toEqual([
      "Getting started",
      "  Overview",
      "  Quickstart",
      "  How it works",
      "  Daemons",
      "Triggers",
      "  Overview",
      "  GitHub",
      "  Linear",
      "  Slack",
      "  Discord",
      "  Schedules",
      "  Webhooks",
      "Configuration",
      "  Overview",
      "  Trigger YAML reference",
      "  Integration tools",
      "  GitHub access",
      "Operations",
      "  Activity",
      "  Hosted",
      "  Self-hosting",
      "    GitHub App",
      "    Linear app",
      "    Slack app",
      "    Discord app",
      "  Security",
      "Reference",
      "  Public API",
      "  FAQ",
    ]);
  });

  it("splits the SDK into sections", () => {
    expect(outline(sidebar("sdk", "en"))).toEqual([
      "Getting started",
      "  Overview",
      "  Quickstart",
      "Guides",
      "  Agents",
      "  Workspaces",
      "  Providers",
      "  Events",
      "  Recipes",
      "Reference",
      "  Provider options",
      "  API reference",
    ]);
  });

  it("names every sidebar section in Chinese", () => {
    const t = getTranslator("zh-CN");
    const unnamed = sectionLabels("en").filter(
      (label) => !t(`docs.categories.${label}`, { defaultValue: "" }),
    );
    expect(unnamed).toEqual([]);
  });
});

describe("provider documentation", () => {
  it.each(["en", "zh-CN"] as const)(
    "nests each provider page under Supported providers in %s",
    (locale) => {
      const providers = section("core", "Providers", locale);
      expect(providers).toMatchObject({
        children: [
          { type: "page", href: "/docs/providers" },
          {
            type: "group",
            href: "/docs/supported-providers",
            children: [
              { href: "/docs/supported-providers/antigravity" },
              { href: "/docs/supported-providers/claude-code" },
              { href: "/docs/supported-providers/codex" },
              { href: "/docs/supported-providers/fx" },
              { href: "/docs/supported-providers/github-copilot" },
              { href: "/docs/supported-providers/hoplite" },
              { href: "/docs/supported-providers/muse-code" },
              { href: "/docs/supported-providers/omp" },
              { href: "/docs/supported-providers/opencode" },
              { href: "/docs/supported-providers/pi" },
              { href: "/docs/supported-providers/roder" },
            ],
          },
          { type: "page", href: "/docs/custom-providers" },
        ],
      });
    },
  );

  it.each([
    ["en", "https://paseo.sh/docs"],
    ["zh-CN", "https://paseo.sh/zh-CN/docs"],
  ] as const)(
    "lists each provider page in the %s llms.txt, in sidebar order",
    (locale, docsUrl) => {
      const llms = buildLlmsTxt(locale);
      const positions = [
        "supported-providers.md",
        "supported-providers/antigravity.md",
        "supported-providers/codex.md",
        "supported-providers/pi.md",
        "supported-providers/roder.md",
        "custom-providers.md",
      ].map((page) => llms.indexOf(`(${docsUrl}/${page})`));

      expect(positions).not.toContain(-1);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    },
  );

  it.each(["claude-code", "codex", "muse-code"])(
    "redirects the old top-level %s link to the page under Supported providers",
    (slug) => {
      const target = `/docs/supported-providers/${slug}`;
      expect(getDoc(target.slice("/docs/".length), "en")).toBeDefined();
      for (const extension of ["", ".md"]) {
        expect(getLegacyDocsRedirect(`/docs/${slug}${extension}`)).toBe(`${target}${extension}`);
        expect(getLegacyDocsRedirect(`/docs/${slug}${extension}/`)).toBe(`${target}${extension}`);
        expect(getLegacyDocsRedirect(`${target}${extension}`)).toBeUndefined();
      }
    },
  );
});

describe("plugin documentation", () => {
  it.each(["en", "zh-CN"] as const)(
    "nests local file copying under Git worktrees in %s",
    (locale) => {
      const workspaces = section("core", "Workspaces", locale);
      expect(workspaces).toMatchObject({
        children: expect.arrayContaining([
          expect.objectContaining({
            type: "group",
            href: "/docs/worktrees",
            children: [expect.objectContaining({ href: "/docs/worktrees/worktreeinclude" })],
          }),
        ]),
      });
      expect(getDoc("worktrees/worktreeinclude", locale)).toBeDefined();
    },
  );

  it("groups current guides by task without version navigation", () => {
    expect(sidebar("plugins", "en")).toMatchObject([
      {
        label: "Getting started",
        children: [
          { type: "page", label: "Quickstart", href: "/docs/plugins" },
          { type: "page", label: "Publishing", href: "/docs/plugins/publishing" },
        ],
      },
      {
        label: "Guides",
        children: [
          { type: "page", label: "Provider plugins", href: "/docs/plugins/providers" },
          { type: "page", label: "Sidebar views", href: "/docs/plugins/sidebar-views" },
        ],
      },
      {
        label: "Reference",
        children: [
          { type: "page", label: "API reference", href: "/docs/plugins/reference" },
          { type: "page", label: "Hooks", href: "/docs/plugins/hooks" },
          { type: "page", label: "Migration", href: "/docs/plugins/migration" },
        ],
      },
    ]);
  });

  it.each(["en", "zh-CN"] as const)("resolves worktree placement hook links in %s", (locale) => {
    const hooks = getDoc("plugins/hooks", locale)!;
    expect(parseHeadings(hooks.content).map((heading) => heading.id)).toContain(
      "worktreecreatebefore",
    );
    expect(hooks.content).toContain("plugin-examples/worktree-placement");
  });

  it.each(["v0.7", "v0.8"])("redirects %s links to existing current pages", (version) => {
    for (const page of ["", "/index", "/reference", "/providers", "/migration"]) {
      const target = `/docs/plugins${page === "/index" ? "" : page}`;
      expect(getDoc(target.slice("/docs/".length), "en")).toBeDefined();
      for (const extension of ["", ".md"]) {
        const source = `/docs/plugins/${version}${page}${extension}`;
        expect(getLegacyDocsRedirect(source)).toBe(`${target}${extension}`);
        expect(getLegacyDocsRedirect(`${source}/`)).toBe(`${target}${extension}`);
      }
    }
  });

  it("serves canonical pages without redirect loops", () => {
    for (const page of ["", "/publishing", "/reference", "/providers", "/migration", "/hooks"]) {
      expect(getLegacyDocsRedirect(`/docs/plugins${page}`)).toBeUndefined();
      expect(getLegacyDocsRedirect(`/docs/plugins${page}.md`)).toBeUndefined();
    }
    expect(getLegacyDocsRedirect("/docs/plugins/v0.8/unknown")).toBeUndefined();
  });
});
