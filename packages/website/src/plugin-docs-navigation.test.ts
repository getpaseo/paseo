import { describe, expect, it } from "vitest";
import {
  type DocsNavNode,
  type DocsProductId,
  LEGACY_DOCS_FRAGMENT_REDIRECTS,
  getDoc,
  getDocs,
  getDocsInSidebarOrder,
  getDocsProducts,
  getLegacyDocsFragmentRedirect,
  getLegacyDocsRedirect,
  parseAnchorIds,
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

function categoryLabels(locale: Locale): string[] {
  return getDocsProducts(locale)
    .flatMap((product) => product.tree)
    .filter((node): node is Extract<DocsNavNode, { type: "category" }> => node.type === "category")
    .map((node) => node.label);
}

describe("docs frontmatter", () => {
  it.each(["en", "zh-CN"] as const)("gives every %s page a title and a description", (locale) => {
    const incomplete = getDocs(locale)
      .filter((doc) => !doc.frontmatter.title || !doc.frontmatter.description)
      .map((doc) => doc.sourcePath);
    expect(incomplete).toEqual([]);
  });

  it("keeps only the opening Paseo pages uncategorized", () => {
    const uncategorized = getDocs("en")
      .filter((doc) => !doc.frontmatter.category)
      .map((doc) => doc.href);
    expect(uncategorized).toEqual(["/docs", "/docs/installation"]);
  });
});

describe("docs products", () => {
  it.each(["en", "zh-CN"] as const)("opens each %s product on its own first page", (locale) => {
    expect(getDocsProducts(locale).map(({ id, href }) => [id, href])).toEqual([
      ["core", "/docs"],
      ["hub", "/docs/hub"],
    ]);
  });

  it("lists every page in exactly one product's sidebar", () => {
    const listed = getDocsInSidebarOrder("en").map((doc) => doc.href);
    expect(new Set(listed)).toEqual(new Set(getDocs("en").map((doc) => doc.href)));
    expect(listed).toHaveLength(getDocs("en").length);
  });

  it("renders the Paseo sidebar with an unheaded opening section and zero duplicated labels", () => {
    expect(outline(sidebar("core", "en"))).toEqual([
      "What is Paseo",
      "Installation",
      "Features",
      "  Workspaces",
      "  Git worktrees",
      "  Providers",
      "    Antigravity",
      "    Claude Code",
      "    Codex",
      "    fx",
      "    GitHub Copilot",
      "    Hoplite",
      "    Muse Code",
      "    Oh My Pi",
      "    OpenCode",
      "    Pi",
      "    Custom providers",
      "  Agent profiles",
      "  Schedules & heartbeats",
      "  Browser",
      "  Voice",
      "  Configuration",
      "Automate",
      "  The CLI",
      "  Orchestration",
      "  Agent skills",
      "  MCP server",
      "  TypeScript SDK",
      "    Agents & workspaces",
      "    Providers & events",
      "    Recipes",
      "Extend",
      "  Plugin quickstart",
      "  Provider plugins",
      "  Sidebar views",
      "  Publishing",
      "Server",
      "  Running the daemon",
      "  Docker",
      "  Remote access",
      "  Connected hosts",
      "  Self-hosted web UI",
      "  Access & permissions",
      "References",
      "  CLI commands",
      "  MCP tools",
      "  Configuration",
      "  TypeScript SDK API",
      "  Plugin API",
      "Security & Privacy",
      "  Security overview",
      "  Relay encryption",
      "Community",
      "  Troubleshooting",
      "  Related projects",
    ]);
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

  it("names every sidebar section in Chinese", () => {
    const t = getTranslator("zh-CN");
    const unnamed = categoryLabels("en").filter(
      (label) => !t(`docs.categories.${label}`, { defaultValue: "" }),
    );
    expect(unnamed).toEqual([]);
  });
});

describe("provider documentation", () => {
  it.each(["en", "zh-CN"] as const)(
    "nests all native provider pages and Custom providers under Providers in %s",
    (locale) => {
      const features = section("core", "Features", locale);
      const providers =
        features && features.type === "category"
          ? features.children.find(
              (node) => node.type === "group" && node.href === "/docs/providers",
            )
          : undefined;
      expect(providers).toMatchObject({
        type: "group",
        href: "/docs/providers",
        children: [
          { href: "/docs/providers/antigravity" },
          { href: "/docs/providers/claude-code" },
          { href: "/docs/providers/codex" },
          { href: "/docs/providers/fx" },
          { href: "/docs/providers/github-copilot" },
          { href: "/docs/providers/hoplite" },
          { href: "/docs/providers/muse-code" },
          { href: "/docs/providers/omp" },
          { href: "/docs/providers/opencode" },
          { href: "/docs/providers/pi" },
          { href: "/docs/providers/custom" },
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
        "providers.md",
        "providers/antigravity.md",
        "providers/codex.md",
        "providers/pi.md",
        "providers/custom.md",
      ].map((page) => llms.indexOf(`(${docsUrl}/${page})`));

      expect(positions).not.toContain(-1);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
    },
  );
});

describe("plugin and hook documentation", () => {
  it.each(["en", "zh-CN"] as const)("resolves worktree placement hook links in %s", (locale) => {
    const pluginsRef = getDoc("reference/plugins", locale)!;
    expect(parseHeadings(pluginsRef.content).map((heading) => heading.id)).toContain(
      "worktreecreatebefore",
    );
    expect(pluginsRef.content).toContain("plugin-examples/worktree-placement");
  });

  it("removes plugins/migration and redirects legacy plugin URLs without loops", () => {
    expect(getDoc("plugins/migration", "en")).toBeUndefined();
    expect(getDoc("plugins/migration", "zh-CN")).toBeUndefined();

    for (const version of ["v0.7", "v0.8"]) {
      const cases = [
        ["", "/docs/plugins"],
        ["/index", "/docs/plugins"],
        ["/providers", "/docs/plugins/providers"],
        ["/reference", "/docs/reference/plugins"],
        ["/migration", "/docs/plugins"],
      ] as const;
      for (const [page, target] of cases) {
        expect(getDoc(target.slice("/docs/".length), "en")).toBeDefined();
        for (const extension of ["", ".md"]) {
          const source = `/docs/plugins/${version}${page}${extension}`;
          expect(getLegacyDocsRedirect(source)).toBe(`${target}${extension}`);
          expect(getLegacyDocsRedirect(`${source}/`)).toBe(`${target}${extension}`);
        }
      }
    }

    for (const page of ["", "/publishing", "/providers", "/sidebar-views"]) {
      expect(getLegacyDocsRedirect(`/docs/plugins${page}`)).toBeUndefined();
      expect(getLegacyDocsRedirect(`/docs/plugins${page}.md`)).toBeUndefined();
    }
    expect(getLegacyDocsRedirect("/docs/plugins/v0.8/unknown")).toBeUndefined();
  });
});

describe("legacy redirects", () => {
  const REDIRECTS: readonly (readonly [string, string])[] = [
    ["/docs/why", "/docs"],
    ["/docs/updates", "/docs/installation"],
    ["/docs/parallel-development", "/docs/workspaces"],
    ["/docs/worktrees/worktreeinclude", "/docs/worktrees"],
    ["/docs/supported-providers", "/docs/providers"],
    ["/docs/supported-providers/claude-code", "/docs/providers/claude-code"],
    ["/docs/supported-providers/codex", "/docs/providers/codex"],
    ["/docs/supported-providers/pi", "/docs/providers/pi"],
    ["/docs/claude-code", "/docs/providers/claude-code"],
    ["/docs/codex", "/docs/providers/codex"],
    ["/docs/muse-code", "/docs/providers/muse-code"],
    ["/docs/custom-providers", "/docs/providers/custom"],
    ["/docs/schedules-chat", "/docs/schedules"],
    ["/docs/schedules-cli", "/docs/schedules"],
    ["/docs/browser-when", "/docs/browser"],
    ["/docs/browser-tools", "/docs/reference/mcp"],
    ["/docs/metadata-generation", "/docs/configuration"],
    ["/docs/orchestration-workflows", "/docs/orchestration"],
    ["/docs/sdk/quickstart", "/docs/sdk"],
    ["/docs/sdk/agents", "/docs/sdk/agents-and-workspaces"],
    ["/docs/sdk/workspaces", "/docs/sdk/agents-and-workspaces"],
    ["/docs/sdk/providers", "/docs/sdk/providers-and-events"],
    ["/docs/sdk/events", "/docs/sdk/providers-and-events"],
    ["/docs/sdk/reference", "/docs/reference/sdk"],
    ["/docs/sdk/provider-options", "/docs/reference/sdk"],
    ["/docs/plugins/reference", "/docs/reference/plugins"],
    ["/docs/plugins/hooks", "/docs/reference/plugins"],
    ["/docs/plugins/migration", "/docs/plugins"],
    ["/docs/docker", "/docs/server/docker"],
    ["/docs/connectivity", "/docs/server/remote-access"],
    ["/docs/web-ui", "/docs/server/web-ui"],
    ["/docs/hub/workflows", "/docs/hub/triggers"],
    ["/docs/hub/configuration/hub-yml", "/docs/hub/configuration/reference"],
  ];

  it("maps every moved, merged, and removed URL (including .md) to a live doc without loops", () => {
    for (const [legacy, target] of REDIRECTS) {
      const targetSlug = target === "/docs" ? "" : target.slice("/docs/".length);
      expect(getDoc(targetSlug, "en"), `target ${target} must exist`).toBeDefined();
      for (const extension of ["", ".md"]) {
        expect(getLegacyDocsRedirect(`${legacy}${extension}`)).toBe(`${target}${extension}`);
        expect(getLegacyDocsRedirect(`${legacy}${extension}/`)).toBe(`${target}${extension}`);
        expect(getLegacyDocsRedirect(`${target}${extension}`)).toBeUndefined();
      }
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "maps every legacy fragment redirect to a live page and anchor in %s",
    (locale) => {
      for (const [legacy, target] of Object.entries(LEGACY_DOCS_FRAGMENT_REDIRECTS)) {
        const [legacyPath, legacyHash] = legacy.split("#");
        const [targetPath, targetHash] = target.split("#");
        expect(getLegacyDocsFragmentRedirect(legacyPath!, `#${legacyHash!}`)).toBe(target);
        const targetSlug = targetPath === "/docs" ? "" : targetPath!.slice("/docs/".length);
        const doc = getDoc(targetSlug, locale);
        expect(doc, `target ${target} must exist in ${locale}`).toBeDefined();
        if (targetHash) {
          expect(
            parseAnchorIds(doc!.content).has(targetHash),
            `target anchor ${target} must exist in ${locale}`,
          ).toBe(true);
        }
      }
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "preserves external deep-link anchors and legacy bookmarks across %s docs",
    (locale) => {
      const expectedDirect: readonly (readonly [string, string])[] = [
        ["configuration", "password-authentication"],
        ["security", "direct-connections"],
        ["reference/plugins", "authentication-sources"],
        ["reference/cli", "paseo-auth"],
        ["reference/cli", "paseo-hooks"],
      ];
      for (const [slug, anchor] of expectedDirect) {
        const doc = getDoc(slug, locale);
        expect(doc, `doc ${slug} must exist in ${locale}`).toBeDefined();
        expect(
          parseAnchorIds(doc!.content).has(anchor),
          `anchor ${slug}#${anchor} must exist in ${locale}`,
        ).toBe(true);
      }

      // Independent legacy bookmarks checked end-to-end through server + fragment redirects.
      const legacyBookmarks: readonly (readonly [string, string])[] = [
        ["/docs/cli#running-agents", "/docs/reference/cli#paseo-run"],
        ["/docs/cli#viewing-logs", "/docs/reference/cli#paseo-logs"],
        ["/docs/cli#schedules", "/docs/reference/cli#paseo-schedule"],
        ["/docs/cli#global-options", "/docs/reference/cli#global-options"],
        ["/docs/cli#waiting-for-agents", "/docs/reference/cli#paseo-wait"],
        ["/docs/mcp#mental-model", "/docs/mcp#built-in-paseo-tools"],
        ["/docs/browser-tools#interacting", "/docs/reference/mcp#browser-tools"],
        [
          "/docs/worktrees/worktreeinclude#copy-your-local-configuration",
          "/docs/worktrees#copy-local-files-with-worktreeinclude",
        ],
        [
          "/docs/worktrees/worktreeinclude#run-commands-during-setup",
          "/docs/worktrees#setup-and-teardown",
        ],
      ];
      for (const [bookmark, expectedTarget] of legacyBookmarks) {
        const [rawPath, rawHash] = bookmark.split("#");
        const pathAfterServerRedirect = getLegacyDocsRedirect(rawPath!) ?? rawPath!;
        const finalTarget =
          getLegacyDocsFragmentRedirect(pathAfterServerRedirect, `#${rawHash!}`) ??
          `${pathAfterServerRedirect}#${rawHash!}`;
        expect(finalTarget).toBe(expectedTarget);

        const [targetPath, targetHash] = finalTarget.split("#");
        const targetSlug = targetPath === "/docs" ? "" : targetPath!.slice("/docs/".length);
        const doc = getDoc(targetSlug, locale);
        expect(doc, `bookmark ${bookmark} target must exist in ${locale}`).toBeDefined();
        expect(
          parseAnchorIds(doc!.content).has(targetHash!),
          `bookmark ${bookmark} anchor ${targetHash} must exist in ${locale}`,
        ).toBe(true);
      }
    },
  );
});

describe("internal docs links and anchors", () => {
  it.each(["en", "zh-CN"] as const)(
    "resolves every internal /docs link and #anchor across all %s docs",
    (locale) => {
      const docs = getDocs(locale);
      const anchorsByHref = new Map(docs.map((doc) => [doc.href, parseAnchorIds(doc.content)]));
      const broken: string[] = [];

      for (const doc of docs) {
        // Strip fenced code blocks so example snippets do not look like live Markdown links.
        const prose = doc.content.replace(/```[\s\S]*?```/gu, "");
        for (const match of prose.matchAll(/\]\((\/docs[^)\s]*|#[^)\s]+)\)/gu)) {
          const target = match[1] ?? "";
          if (target.startsWith("#")) {
            const hash = target.slice(1);
            const ownAnchors = anchorsByHref.get(doc.href)!;
            if (!ownAnchors.has(hash)) {
              broken.push(`${doc.sourcePath} -> missing same-page anchor ${target}`);
            }
            continue;
          }

          const [rawPath, hash] = target.split("#");
          const cleanPath = (rawPath ?? "").replace(/\/$/u, "");
          if (cleanPath.endsWith(".md")) continue;
          const anchors = anchorsByHref.get(cleanPath);
          if (!anchors) {
            broken.push(`${doc.sourcePath} -> missing page ${target}`);
          } else if (hash && !anchors.has(hash)) {
            broken.push(`${doc.sourcePath} -> missing anchor ${target}`);
          }
        }
      }

      expect(broken).toEqual([]);
    },
  );
});
