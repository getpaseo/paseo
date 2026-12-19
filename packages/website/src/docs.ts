import Slugger from "github-slugger";
import remarkDirective from "remark-directive";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { DEFAULT_LOCALE, type Locale, splitLocalePath, withLocalePrefix } from "~/i18n";
import { splitAnchorId } from "~/docs-anchor-ids";
import { remarkDocsExample } from "~/docs-example-directive";
import { groupTranslations, inLocale, parseFrontmatter } from "~/markdown-content";

interface DocFrontmatter {
  title: string;
  description: string;
  nav: string;
  order: number;
  category?: string;
}

export interface DocHeading {
  depth: number;
  text: string;
  id: string;
}

export interface Doc {
  slug: string;
  /** The language-neutral page path; localize it for the reader's language. */
  href: string;
  /** The file this doc's content comes from, such as `public-docs/cli.zh-CN.md`. */
  sourcePath: string;
  /** The language `content` is written in; English when the requested language has no translation. */
  locale: Locale;
  frontmatter: DocFrontmatter;
  content: string;
  headings: DocHeading[];
}

/** The products the docs are split into, in the order the switcher lists them. */
export const DOCS_PRODUCT_IDS = ["core", "hub"] as const;
export type DocsProductId = (typeof DOCS_PRODUCT_IDS)[number];

export interface DocsProduct {
  id: DocsProductId;
  /** The page that switching to this product opens: the first one in its sidebar. */
  href: string;
  /** The product's sidebar. A `category` is one of its sections. */
  tree: DocsNavNode[];
}

export type DocsNavNode =
  | {
      type: "category";
      label: string;
      children: DocsNavNode[];
      order: number;
    }
  | {
      type: "group";
      segment: string;
      label: string;
      children: DocsNavNode[];
      order: number;
      /** Set when the directory has an `index.md`, which makes the group landable. */
      href?: string;
    }
  | {
      type: "page";
      segment: string;
      label: string;
      href: string;
      order: number;
    };

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/<[^>]+>/g, "")
    .trim();
}

export function parseHeadings(content: string): DocHeading[] {
  const slugger = new Slugger();
  const headings: DocHeading[] = [];
  const regex = /^(#{1,6})\s+(.+)$/gm;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    const depth = match[1].length;
    if (depth < 2 || depth > 4) continue;

    const heading = splitAnchorId(match[2].trim());
    const text = stripInlineMarkdown(heading.text);
    if (!text) continue;

    headings.push({
      depth,
      text,
      id: heading.id ?? slugger.slug(text),
    });
  }

  return headings;
}

export interface DocCollapsible {
  kind: "example" | "entry";
  id: string;
}

interface CollapsibleAstNode {
  children?: CollapsibleAstNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
}

function createCollapsiblesProcessor() {
  return unified().use(remarkParse).use(remarkDirective).use(remarkDocsExample);
}

let collapsiblesProcessor: ReturnType<typeof createCollapsiblesProcessor> | undefined;

function getCollapsiblesProcessor() {
  collapsiblesProcessor ??= createCollapsiblesProcessor();
  return collapsiblesProcessor;
}

/**
 * Extracts anchor IDs declared by `:::example[...]` and `:::entry[...]` blocks in page order,
 * using the same remark directive transform used for rendering so fenced code examples never
 * count as live anchors.
 */
export function parseCollapsibles(content: string): DocCollapsible[] {
  const processor = getCollapsiblesProcessor();
  const tree = processor.runSync(processor.parse(content)) as CollapsibleAstNode;
  const collapsibles: DocCollapsible[] = [];

  function visit(node: CollapsibleAstNode): void {
    if (node.data?.hName === "details") {
      const id = node.data.hProperties?.id;
      const className = node.data.hProperties?.className;
      if (typeof id === "string" && id) {
        if (className === "docs-example") {
          collapsibles.push({ kind: "example", id });
        } else if (className === "docs-ref-entry") {
          collapsibles.push({ kind: "entry", id });
        }
      }
    }
    for (const child of node.children ?? []) visit(child);
  }

  visit(tree);
  return collapsibles;
}

export function parseAnchorIds(content: string): Set<string> {
  const ids = new Set<string>();
  for (const heading of parseHeadings(content)) ids.add(heading.id);
  for (const collapsible of parseCollapsibles(content)) ids.add(collapsible.id);
  return ids;
}

const docModules = import.meta.glob("../../../public-docs/**/*.md", {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

function pathToSlug(path: string): string {
  const after = path.split("/public-docs/")[1] ?? path;
  const noExt = after.replace(/\.md$/, "");
  if (noExt === "index") return "";
  return noExt.replace(/\/index$/, "");
}

function pathToSourcePath(path: string): string {
  return `public-docs/${path.split("/public-docs/")[1] ?? path}`;
}

const docTranslations = groupTranslations(docModules);

function loadDocs(locale: Locale): Doc[] {
  const docs: Doc[] = [];

  for (const group of docTranslations) {
    const { raw, locale: contentLocale } = inLocale(group, locale);
    const { data, content } = parseFrontmatter(raw);
    // Where a doc sits in the navigation is the English original's decision in every language.
    const structure = parseFrontmatter(group.sources.en).data;
    const slug = pathToSlug(group.path);
    const href = slug === "" ? "/docs" : `/docs/${slug}`;
    const order = Number.parseInt(structure.order ?? "999", 10);
    const sourcePath = pathToSourcePath(group.path);

    docs.push({
      slug,
      href,
      sourcePath:
        contentLocale === DEFAULT_LOCALE
          ? sourcePath
          : sourcePath.replace(/\.md$/, `.${contentLocale}.md`),
      locale: contentLocale,
      frontmatter: {
        title: data.title ?? "",
        description: data.description ?? "",
        nav: data.nav ?? data.title ?? slug,
        order: Number.isFinite(order) ? order : 999,
        category: structure.category,
      },
      content,
      headings: parseHeadings(content),
    });
  }

  docs.sort((a, b) => a.frontmatter.order - b.frontmatter.order);
  return docs;
}

const cached = new Map<Locale, Doc[]>();

/** Every doc in a language, each in English where it has no translation yet. */
export function getDocs(locale: Locale): Doc[] {
  let docs = cached.get(locale);
  if (!docs) {
    docs = loadDocs(locale);
    cached.set(locale, docs);
  }
  return docs;
}

export function getDoc(slug: string, locale: Locale): Doc | undefined {
  return getDocs(locale).find((d) => d.slug === slug);
}

const LEGACY_DOCS_REDIRECTS: Record<string, string> = {
  "/docs/why": "/docs",
  "/docs/updates": "/docs/installation",
  "/docs/parallel-development": "/docs/workspaces",
  "/docs/worktrees/worktreeinclude": "/docs/worktrees",
  "/docs/supported-providers": "/docs/providers",
  "/docs/custom-providers": "/docs/providers/custom",
  "/docs/schedules-chat": "/docs/schedules",
  "/docs/schedules-cli": "/docs/schedules",
  "/docs/browser-when": "/docs/browser",
  "/docs/browser-tools": "/docs/reference/mcp",
  "/docs/metadata-generation": "/docs/configuration",
  "/docs/orchestration-workflows": "/docs/orchestration",
  "/docs/sdk/quickstart": "/docs/sdk",
  "/docs/sdk/agents": "/docs/sdk/agents-and-workspaces",
  "/docs/sdk/workspaces": "/docs/sdk/agents-and-workspaces",
  "/docs/sdk/providers": "/docs/sdk/providers-and-events",
  "/docs/sdk/events": "/docs/sdk/providers-and-events",
  "/docs/sdk/reference": "/docs/reference/sdk",
  "/docs/sdk/provider-options": "/docs/reference/sdk",
  "/docs/plugins/reference": "/docs/reference/plugins",
  "/docs/plugins/hooks": "/docs/reference/plugins",
  "/docs/plugins/migration": "/docs/plugins",
  "/docs/docker": "/docs/server/docker",
  "/docs/connectivity": "/docs/server/remote-access",
  "/docs/web-ui": "/docs/server/web-ui",
  "/docs/hub/workflows": "/docs/hub/triggers",
  "/docs/hub/configuration/hub-yml": "/docs/hub/configuration/reference",
};

export const LEGACY_DOCS_FRAGMENT_REDIRECTS: Record<string, string> = {
  // Legacy CLI guide sections moved to the CLI reference or renamed in /docs/cli.
  "/docs/cli#quick-reference": "/docs/reference/cli",
  "/docs/cli#account-usage": "/docs/reference/cli#paseo-usage",
  "/docs/cli#usage-in-scripts": "/docs/cli#machine-readable-output-and-scripting",
  "/docs/cli#connected-hosts": "/docs/reference/cli#paseo-host",
  "/docs/cli#provider-diagnostics": "/docs/reference/cli#paseo-provider",
  "/docs/cli#plugin-authentication": "/docs/reference/cli#paseo-auth",
  "/docs/cli#running-agents": "/docs/reference/cli#paseo-run",
  "/docs/cli#projects": "/docs/reference/cli#paseo-project",
  "/docs/cli#workspaces": "/docs/reference/cli#paseo-workspace",
  "/docs/cli#terminals": "/docs/reference/cli#paseo-terminal",
  "/docs/cli#workspace-scripts": "/docs/reference/cli#paseo-script",
  "/docs/cli#plugins": "/docs/reference/cli#paseo-plugin",
  "/docs/cli#listing-agents": "/docs/reference/cli#paseo-ls",
  "/docs/cli#streaming-output": "/docs/reference/cli#paseo-attach",
  "/docs/cli#sending-messages": "/docs/reference/cli#paseo-send",
  "/docs/cli#viewing-logs": "/docs/reference/cli#paseo-logs",
  "/docs/cli#waiting-for-agents": "/docs/reference/cli#paseo-wait",
  "/docs/cli#schedules": "/docs/reference/cli#paseo-schedule",
  "/docs/cli#permissions": "/docs/reference/cli#paseo-permit",
  "/docs/cli#agent-modes": "/docs/reference/cli#paseo-agent",
  "/docs/cli#daemon-management": "/docs/reference/cli#paseo-daemon",
  "/docs/cli#foreground-deployments-and-migration": "/docs/server/running-the-daemon",
  "/docs/cli#select-one-daemon": "/docs/cli#selecting-a-daemon",
  "/docs/cli#hub": "/docs/reference/cli#paseo-hub",
  "/docs/cli#connecting-to-a-remote-daemon": "/docs/cli#selecting-a-daemon",
  "/docs/cli#access-control": "/docs/reference/cli#paseo-access",
  "/docs/cli#multi-agent-workflows": "/docs/orchestration",
  "/docs/cli#output-formats": "/docs/cli#machine-readable-output-and-scripting",
  "/docs/cli#global-options": "/docs/reference/cli#global-options",

  // Legacy MCP guide sections moved to /docs/reference/mcp or renamed in /docs/mcp.
  "/docs/mcp#configuration": "/docs/mcp#built-in-paseo-tools",
  "/docs/mcp#connect-other-mcp-clients": "/docs/mcp#external-mcp-server",
  "/docs/mcp#tokens": "/docs/mcp#authentication",
  "/docs/mcp#oauth": "/docs/mcp#authentication",
  "/docs/mcp#mental-model": "/docs/mcp#built-in-paseo-tools",
  "/docs/mcp#tools": "/docs/reference/mcp",
  "/docs/mcp#agents": "/docs/reference/mcp#agents",
  "/docs/mcp#workspaces": "/docs/reference/mcp#workspaces",
  "/docs/mcp#workspace-scripts": "/docs/reference/mcp#workspace-scripts",
  "/docs/mcp#terminals": "/docs/reference/mcp#terminals",
  "/docs/mcp#schedules-and-heartbeats": "/docs/reference/mcp#schedules-and-heartbeats",
  "/docs/mcp#agent-profiles": "/docs/reference/mcp#list_profiles",
  "/docs/mcp#providers": "/docs/reference/mcp#hosts-providers-and-profiles",
  "/docs/mcp#permissions": "/docs/reference/mcp#permissions",
  "/docs/mcp#browser": "/docs/reference/mcp#browser-tools",
  "/docs/mcp#voice": "/docs/reference/mcp#voice",

  // Legacy /docs/browser-tools fragments after server redirect to /docs/reference/mcp.
  "/docs/reference/mcp#tabs": "/docs/reference/mcp#browser-tools",
  "/docs/reference/mcp#reading-the-page": "/docs/reference/mcp#browser-tools",
  "/docs/reference/mcp#interacting": "/docs/reference/mcp#browser-tools",
  "/docs/reference/mcp#inspecting": "/docs/reference/mcp#browser-tools",
  "/docs/reference/mcp#navigation": "/docs/reference/mcp#browser-tools",
  "/docs/reference/mcp#scripting": "/docs/reference/mcp#browser-tools",
  "/docs/reference/mcp#errors": "/docs/reference/mcp#browser-tools",

  // Legacy /docs/worktrees/worktreeinclude fragments after server redirect to /docs/worktrees.
  "/docs/worktrees#copy-your-local-configuration":
    "/docs/worktrees#copy-local-files-with-worktreeinclude",
  "/docs/worktrees#run-commands-during-setup": "/docs/worktrees#setup-and-teardown",

  // Legacy configuration fragments moved or renamed.
  "/docs/configuration#where-config-lives": "/docs/configuration#where-configuration-lives",
  "/docs/configuration#example": "/docs/configuration#minimal-example",
  "/docs/configuration#agent-providers": "/docs/configuration#agent-providers-and-idle-runtimes",
  "/docs/configuration#idle-runtimes": "/docs/configuration#agent-providers-and-idle-runtimes",
  "/docs/configuration#voice": "/docs/configuration#bundled-web-ui-logging-and-voice",
  "/docs/configuration#bundled-web-ui": "/docs/configuration#bundled-web-ui-logging-and-voice",
  "/docs/configuration#logging": "/docs/configuration#bundled-web-ui-logging-and-voice",
  "/docs/configuration#connecting-with-a-password":
    "/docs/server/access-and-permissions#daemon-password",
  "/docs/configuration#relay": "/docs/configuration#password-authentication",
  "/docs/configuration#common-env-vars": "/docs/reference/configuration#environment-variables",
  "/docs/configuration#schema": "/docs/reference/configuration#configjson",

  // Legacy security fragments moved to relay-encryption or access-and-permissions.
  "/docs/security#relay-connections-recommended": "/docs/security/relay-encryption",
  "/docs/security#how-it-works": "/docs/security/relay-encryption",
  "/docs/security#why-the-relay-cant-attack-you": "/docs/security/relay-encryption",
  "/docs/security#trust-model": "/docs/security#trust-boundary",
  "/docs/security#password-authentication": "/docs/server/access-and-permissions#daemon-password",
  "/docs/security#docker-self-hosting": "/docs/security#docker-isolation-boundary",
  "/docs/security#agent-authentication": "/docs/security#agent-credentials",
  "/docs/security#hub-identities-and-credentials": "/docs/security#hub-credential-boundary",
};

/**
 * Resolves a legacy `(pathname, hash)` pair to its new language-neutral `/docs/...#anchor`
 * target when a section moved to another page or heading ID. Server redirects never see the
 * fragment, so the browser runs this check after landing on the page.
 */
export function getLegacyDocsFragmentRedirect(pathname: string, hash: string): string | undefined {
  if (!hash) return undefined;
  const cleanPath = pathname.replace(/\/$/, "");
  const normalizedHash = hash.startsWith("#") ? hash : `#${hash}`;
  return LEGACY_DOCS_FRAGMENT_REDIRECTS[`${cleanPath}${normalizedHash}`];
}

export function getLegacyDocsRedirect(pathname: string): string | undefined {
  const trimmed = pathname.replace(/\/$/, "");
  const isMarkdown = trimmed.endsWith(".md");
  const base = isMarkdown ? trimmed.slice(0, -3) : trimmed;
  const ext = isMarkdown ? ".md" : "";

  const exact = LEGACY_DOCS_REDIRECTS[base];
  if (exact) {
    return `${exact}${ext}`;
  }

  // Old top-level and supported-providers paths moved under /docs/providers/<slug>.
  const topLevelProvider = /^\/docs\/(claude-code|codex|muse-code)$/.exec(base);
  if (topLevelProvider) {
    return `/docs/providers/${topLevelProvider[1]}${ext}`;
  }

  const supportedProvider =
    /^\/docs\/supported-providers\/(antigravity|claude-code|codex|fx|github-copilot|hoplite|muse-code|omp|opencode|pi)$/.exec(
      base,
    );
  if (supportedProvider) {
    return `/docs/providers/${supportedProvider[1]}${ext}`;
  }

  const pluginVersion =
    /^\/docs\/plugins\/v0\.[78](?:\/(index|reference|providers|migration))?$/.exec(base);
  if (!pluginVersion) return undefined;
  const page = pluginVersion[1];
  if (page === "reference") return `/docs/reference/plugins${ext}`;
  if (page === "providers") return `/docs/plugins/providers${ext}`;
  return `/docs/plugins${ext}`;
}

function formatLabel(segment: string): string {
  return segment.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** A page belongs to the product its top directory names, and otherwise to `core`. */
export function docsProductId(slug: string): DocsProductId {
  const directory = slug.split("/", 1)[0];
  return DOCS_PRODUCT_IDS.find((id) => id === directory) ?? "core";
}

function docPathParts(doc: Doc): { directories: string[]; fileName: string } {
  const relative = doc.sourcePath
    .replace(/^public-docs\//, "")
    .replace(doc.locale === DEFAULT_LOCALE ? ".md" : `.${doc.locale}.md`, "");
  const segments = relative.split("/");
  const fileName = segments.pop() ?? "";
  const directories = segments;

  // The switcher already names the product, so its directory never becomes a group.
  if (directories[0] === docsProductId(doc.slug)) directories.shift();
  return { directories, fileName };
}

function insertDocByPath(nodes: DocsNavNode[], doc: Doc, stripLeadingDir?: string): void {
  const { directories, fileName } = docPathParts(doc);

  // Strip the leading directory when it matches the section name or serves as the
  // URL namespace for every page in this category.
  const section = doc.frontmatter.category?.toLowerCase().replaceAll(" ", "-");
  if (directories[0] && (directories[0] === section || directories[0] === stripLeadingDir)) {
    directories.shift();
  }

  let current = nodes;
  let parent: Extract<DocsNavNode, { type: "group" }> | undefined;
  for (const segment of directories) {
    let group = current.find(
      (node): node is Extract<DocsNavNode, { type: "group" }> =>
        node.type === "group" && node.segment === segment,
    );

    if (!group) {
      group = {
        type: "group",
        segment,
        label: formatLabel(segment),
        children: [],
        order: doc.frontmatter.order,
      };
      current.push(group);
    }

    parent = group;
    current = group.children;
  }

  // A directory's index.md describes its own group: it supplies the label and
  // order the directory name can't, and makes the group itself navigable.
  if (fileName === "index" && parent !== undefined) {
    parent.label = doc.frontmatter.nav;
    parent.order = doc.frontmatter.order;
    parent.href = doc.href;
    return;
  }

  current.push({
    type: "page",
    segment: fileName,
    label: doc.frontmatter.nav,
    href: doc.href,
    order: doc.frontmatter.order,
  });
}

function sharedLeadingDirectory(docs: Doc[]): string | undefined {
  if (docs.length === 0) return undefined;
  const first = docPathParts(docs[0]).directories[0];
  if (!first) return undefined;
  return docs.every((doc) => docPathParts(doc).directories[0] === first) ? first : undefined;
}

function nodeOrder(node: DocsNavNode): number {
  if (node.type === "page") return node.order;
  if (node.type === "group" && node.href !== undefined) return node.order;
  if (node.children.length === 0) return Infinity;
  let min = Infinity;
  for (const child of node.children) {
    const childOrder = nodeOrder(child);
    if (childOrder < min) min = childOrder;
  }
  return min;
}

function sortNodes(nodes: DocsNavNode[]): void {
  nodes.sort((a, b) => nodeOrder(a) - nodeOrder(b));
  for (const node of nodes) {
    if (node.type !== "page") {
      sortNodes(node.children);
    }
  }
}

function buildDocsNavTree(docs: Doc[]): DocsNavNode[] {
  const byCategory = new Map<string, Doc[]>();
  const uncategorized: Doc[] = [];

  for (const doc of docs) {
    const category = doc.frontmatter.category?.trim();
    if (category) {
      const list = byCategory.get(category) ?? [];
      list.push(doc);
      byCategory.set(category, list);
    } else {
      uncategorized.push(doc);
    }
  }

  const root: DocsNavNode[] = [];

  for (const doc of uncategorized) {
    insertDocByPath(root, doc);
  }

  for (const [label, docsInCategory] of byCategory) {
    const children: DocsNavNode[] = [];
    const stripDir = sharedLeadingDirectory(docsInCategory);
    for (const doc of docsInCategory) {
      insertDocByPath(children, doc, stripDir);
    }
    root.push({
      type: "category",
      label,
      children,
      order: nodeOrder({ type: "category", label, children, order: Infinity }),
    });
  }

  sortNodes(root);
  return root;
}

function navHrefs(nodes: DocsNavNode[]): string[] {
  return nodes.flatMap((node) => {
    if (node.type === "page") return [node.href];
    const own = node.type === "group" && node.href !== undefined ? [node.href] : [];
    return [...own, ...navHrefs(node.children)];
  });
}

const cachedProducts = new Map<Locale, DocsProduct[]>();

/** Every product in a language, each with the sidebar of its own pages. */
export function getDocsProducts(locale: Locale): DocsProduct[] {
  let products = cachedProducts.get(locale);
  if (!products) {
    const docs = getDocs(locale);
    products = DOCS_PRODUCT_IDS.map((id) => {
      const tree = buildDocsNavTree(docs.filter((doc) => docsProductId(doc.slug) === id));
      return { id, href: navHrefs(tree)[0], tree };
    });
    cachedProducts.set(locale, products);
  }
  return products;
}

export function getDocsProduct(slug: string, locale: Locale): DocsProduct {
  const id = docsProductId(slug);
  return getDocsProducts(locale).find((product) => product.id === id)!;
}

/** Every doc in a language, in the order the sidebars list them, product by product. */
export function getDocsInSidebarOrder(locale: Locale): Doc[] {
  const byHref = new Map(getDocs(locale).map((doc) => [doc.href, doc]));
  return getDocsProducts(locale)
    .flatMap((product) => navHrefs(product.tree))
    .flatMap((href) => byHref.get(href) ?? []);
}

function findNodePath(
  nodes: DocsNavNode[],
  href: string,
  path: DocsNavNode[] = [],
): DocsNavNode[] | null {
  for (const node of nodes) {
    if (node.type === "page" && node.href === href) {
      return [...path, node];
    }
    if (node.type !== "page") {
      if (node.type === "group" && node.href === href) {
        return [...path, node];
      }
      const found = findNodePath(node.children, href, [...path, node]);
      if (found) return found;
    }
  }
  return null;
}

export type DocsNavBranch = Extract<DocsNavNode, { type: "category" | "group" }>;

/** The section and groups a page sits under in its product's sidebar, outermost first. */
export function getDocAncestors(doc: Doc, locale: Locale): DocsNavBranch[] {
  const { tree } = getDocsProduct(doc.slug, locale);
  const path = findNodePath(tree, doc.href) ?? [];
  return path.slice(0, -1) as DocsNavBranch[];
}

/** The raw Markdown URL of a doc, in the language its content is written in. */
export function docMarkdownPath(doc: Doc): string {
  return withLocalePrefix(doc.slug === "" ? "/docs.md" : `/docs/${doc.slug}.md`, doc.locale);
}

/**
 * Resolves a raw Markdown URL such as `/docs/cli.md` or `/zh-CN/docs/cli.md`. Returns null when the
 * URL is not a docs Markdown URL, and `{ doc: undefined }` when it names no doc.
 */
export function resolveDocMarkdownPath(pathname: string): { doc: Doc | undefined } | null {
  const { locale, path } = splitLocalePath(pathname);
  if (path === "/docs.md") return { doc: getDoc("", locale) };
  const match = /^\/docs\/(.+)\.md$/.exec(path);
  return match ? { doc: getDoc(match[1], locale) } : null;
}
