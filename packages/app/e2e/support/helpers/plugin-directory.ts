import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test as base, type Page } from "../fixtures";
import appPackage from "../../../package.json";
import { openSettings } from "./app";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";
import {
  expectToast,
  openHostPlugins,
  openPluginPage,
  openPluginsWithHosts,
  pluginPageName,
  selectInstalledTab,
  selectPluginPageAction,
} from "./plugin-gallery";
import { openSettingsSection, selectSettingsHost } from "./settings";
import { startHostDaemon } from "./versioned-host-daemon";

/**
 * Plugins → Browse against a host whose registry is a local server. The one listing
 * installs from a local Git repository, so installing needs no network.
 */

export const LISTING = {
  id: "acme/directory-example",
  name: "Directory example",
  description: "Adds a review checklist to every workspace",
  overview: "Directory example keeps a checklist beside your agents.",
};

/** Only the forked registry lists it. */
export const FORKED_LISTING = { id: "team/deploy-gate", name: "Deploy Gate" };

interface DirectoryHost {
  serverId: string;
  port: number;
  waitForDetailServed: (listingId: string) => Promise<void>;
}

type Registry = Awaited<ReturnType<typeof startRegistry>>;

/** The commit message is what makes one registry's copy of the plugin differ from another's. */
async function provideRegistry(
  { commitMessage, ownListings = [] }: { commitMessage: string; ownListings?: ListingSpec[] },
  provide: (registry: Registry) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "paseo-plugin-directory-"));
  const registry = await startRegistry(await createListedPlugin(root, commitMessage), ownListings);
  try {
    await provide(registry);
  } finally {
    await registry.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function provideDirectoryHost(
  registry: Registry,
  provide: (host: DirectoryHost) => Promise<void>,
): Promise<void> {
  const host = await startHostDaemon({
    version: appPackage.version,
    pluginRegistryUrl: registry.url,
  });
  try {
    await provide({
      serverId: host.serverId,
      port: host.port,
      waitForDetailServed: registry.waitForDetailServed,
    });
  } finally {
    await host.dispose();
  }
}

export const test = base.extend<{
  pluginRegistry: Registry;
  directoryHost: DirectoryHost;
  /** Another host on the same registry. */
  otherDirectoryHost: DirectoryHost;
  /** A host on a registry of its own: the same plugin at another commit, and one more plugin. */
  forkedDirectoryHost: DirectoryHost;
}>({
  pluginRegistry: async ({ e2eWorker }, provide) => {
    void e2eWorker;
    await provideRegistry({ commitMessage: "initial" }, provide);
  },
  directoryHost: async ({ pluginRegistry }, provide) => {
    await provideDirectoryHost(pluginRegistry, provide);
  },
  otherDirectoryHost: async ({ pluginRegistry }, provide) => {
    await provideDirectoryHost(pluginRegistry, provide);
  },
  forkedDirectoryHost: async ({ e2eWorker }, provide) => {
    void e2eWorker;
    await provideRegistry(
      {
        commitMessage: "forked",
        ownListings: [
          [FORKED_LISTING.id, FORKED_LISTING.name, "Holds a deploy until its checks pass.", 1300],
        ],
      },
      (registry) => provideDirectoryHost(registry, provide),
    );
  },
});

async function createListedPlugin(root: string, commitMessage: string) {
  const repository = path.join(root, "repository");
  execFileSync("git", ["init", "-b", "main", repository], { stdio: "ignore" });
  await writeFile(
    path.join(repository, "paseo-plugin.json"),
    JSON.stringify({
      id: "directory-example",
      name: LISTING.name,
      requirements: pluginRequirements,
    }),
  );
  await writeFile(
    path.join(repository, "index.client.ts"),
    "export default function () { return () => {}; }",
  );
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Paseo Tests", "-c", "user.email=e2e@paseo.test", ...args],
      {
        cwd: repository,
        encoding: "utf8",
      },
    ).trim();
  git("add", "-A");
  git("commit", "-m", commitMessage);
  const date = "2026-10-03T00:00:00.000Z";
  const commit = git("rev-parse", "HEAD");
  return {
    id: LISTING.id,
    name: LISTING.name,
    description: LISTING.description,
    license: "MIT",
    requirements: { paseo: ">=0.8.0" },
    categories: ["tools"],
    author: {
      github: "acme",
      name: "Acme",
      bio: "Building developer workflow plugins for Paseo.",
      website: "https://acme.dev",
    },
    repository: { url: "https://github.com/acme/directory-example", commit },
    artifact: {
      kind: "git",
      remote: pathToFileURL(repository).href,
      commit,
    },
    links: [
      { label: "Documentation", url: "https://acme.dev/docs", icon: "book" },
      {
        label: "Changelog",
        url: "https://github.com/acme/directory-example/releases",
        icon: "changelog",
      },
    ],
    funding: [
      { platform: "github", url: "https://github.com/sponsors/acme" },
      { platform: "kofi", url: "https://ko-fi.com/acme" },
    ],
    scorecardSummary: {
      health: { grade: "excellent" },
      review: { status: "passed", score: 4, noteCount: 0 },
    },
    media: [],
    submittedAt: date,
    reviewedAt: date,
    updatedAt: date,
    publishedAt: date,
    installs: 1200,
  };
}

/** Only the detail document's README says this, so seeing it means the overview rendered. */
function relatedOverview(name: unknown) {
  return `What ${name} does once it is installed.`;
}

type ListingSpec = readonly [id: string, name: string, description: string, installs: number];

function createRelatedFixtures(date: string, ownListings: readonly ListingSpec[]) {
  const specs: ListingSpec[] = [
    ...ownListings,
    [
      "acme/pr-radar",
      "PR Radar",
      "Monitors pull requests and CI checks across connected hosts.",
      1400,
    ],
    [
      "acme/commit-diff",
      "Commit Diff",
      "Compact commit history and inline file tree diff viewer.",
      980,
    ],
    [
      "acme/sidebar-plus",
      "Sidebar Plus",
      "Groups workspaces into folders with custom status pills.",
      1120,
    ],
    [
      "acme/linear-sync",
      "Linear Sync",
      "Attaches Linear tickets to workspaces from slash commands.",
      860,
    ],
    [
      "acme/worktree-guard",
      "Worktree Guard",
      "Fast-forwards base branches before creating new worktrees.",
      740,
    ],
    [
      "acme/usage-meter",
      "Usage Meter",
      "Shows live token usage and session pacing in the sidebar.",
      650,
    ],
  ];
  return specs.map(([id, name, description, installs]) => {
    const entry: Record<string, unknown> = {
      id,
      name,
      description,
      license: "MIT",
      categories: ["tools"],
      author:
        id === "acme/pr-radar"
          ? {
              github: "acme",
              name: "Acme",
              bio: "Building developer workflow plugins for Paseo.",
              website: "https://acme.dev",
            }
          : { github: "acme", name: "Acme" },
      repository: { url: `https://github.com/${id}` },
      artifact: { kind: "git", remote: `https://github.com/${id}.git`, commit: "a".repeat(40) },
      scorecardSummary: {
        health: { grade: "good" },
        review: { status: "passed", score: 4, noteCount: 0 },
      },
      media: [],
      submittedAt: date,
      reviewedAt: date,
      updatedAt: date,
      publishedAt: date,
      installs,
    };
    return entry;
  });
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const LISTING_IMAGES = [1, 2, 3, 4, 5].map((number) => `/media/shot-${number}.png`);

async function startRegistry(
  listing: Record<string, unknown>,
  ownListings: readonly ListingSpec[],
) {
  const date = "2026-10-03T00:00:00.000Z";
  const commit = (listing.artifact as { commit: string }).commit;
  const related = createRelatedFixtures(date, ownListings);
  const prRadar = related.find((entry) => entry.id === "acme/pr-radar")!;
  const detailDocument: Record<string, unknown> = {
    ...listing,
    readme: `# ${LISTING.name}\n\n${LISTING.overview}\n\n## Capabilities\n\n- Adds a lightweight review checklist panel to every workspace.\n- Works across Desktop, Web, and Mobile without extra setup.`,
    health: {
      grade: "excellent",
      summary: "This plugin is actively maintained.",
      signals: [
        {
          id: "hygiene",
          summary: "Overview, MIT license, and Paseo version requirement present.",
        },
        {
          id: "maintenance",
          summary: "Last commit 2 days ago. 64 commits in the past year.",
        },
        {
          id: "responsiveness",
          summary: "Closed 94% of 18 issues. 2 active contributors.",
        },
        { id: "adoption", summary: "1.2k installations, 86 stars." },
      ],
    },
    review: {
      status: "passed",
      score: 4,
      reviewedAt: date,
      reviewUrl: "https://github.com/getpaseo/plugins/pull/2410",
      policyUrl: "https://github.com/getpaseo/plugins/blob/main/REVIEW.md",
      platforms: ["desktop", "web", "ios", "android"],
      notes: [],
      passed: [
        { id: "integrity", summary: "Artifact matches pinned Git commit hash." },
        { id: "lockfile", summary: "No external runtime dependencies or install scripts." },
        { id: "obfuscation", summary: "No obfuscation detected." },
        { id: "network", summary: "No suspicious network or exfiltration patterns found." },
      ],
      capabilities: [
        {
          id: "cap.workspace",
          label: "Workspace panel",
          summary: "Renders a checklist tab inside Paseo workspaces.",
          details:
            "Registers a client workspace panel via @getpaseo/plugin/client in index.client.ts.",
        },
        {
          id: "cap.storage",
          label: "Plugin settings",
          summary: "Stores checklist templates in plugin-scoped settings.",
          details:
            "Uses registerSettings with Zod schema validation; writes no files outside plugin storage.",
        },
      ],
    },
    history: [
      {
        label: "v1.2.0",
        kind: "git",
        commit,
        tag: "v1.2.0",
        publishedAt: date,
        url: "https://github.com/acme/directory-example/releases/tag/v1.2.0",
        reviewUrl: "https://github.com/getpaseo/plugins/pull/2410",
      },
      {
        label: "v1.1.0",
        kind: "git",
        commit: "b".repeat(40),
        tag: "v1.1.0",
        publishedAt: "2026-09-20T00:00:00.000Z",
        url: "https://github.com/acme/directory-example/releases/tag/v1.1.0",
        reviewUrl: "https://github.com/getpaseo/plugins/pull/2180",
      },
      {
        label: "c81a4f2",
        kind: "git",
        commit: "c81a4f2".padEnd(40, "0"),
        publishedAt: "2026-09-05T00:00:00.000Z",
        url: `https://github.com/acme/directory-example/commit/${"c81a4f2".padEnd(40, "0")}`,
      },
    ],
  };
  const documents: Record<string, unknown> = {
    "/index.json": {
      schemaVersion: 1,
      registry: { name: "Local", url: "http://127.0.0.1" },
      categories: [{ slug: "tools", label: "Tools" }],
      plugins: [listing, ...related],
      featured: ["acme/pr-radar"],
      generatedAt: date,
    },
    [`/plugins/${LISTING.id}.json`]: detailDocument,
  };
  for (const item of related) {
    documents[`/plugins/${item.id}.json`] = {
      ...item,
      readme: `# ${item.name}\n\n${relatedOverview(item.name)}`,
    };
  }
  const servedDetails = new Set<string>();
  const detailWaiters = new Map<string, Array<() => void>>();
  const markDetailServed = (requestUrl: string | undefined) => {
    const match = requestUrl ? /^\/plugins\/(.+)\.json$/.exec(requestUrl) : null;
    if (!match) return;
    const id = match[1]!;
    servedDetails.add(id);
    const waiters = detailWaiters.get(id);
    if (waiters) {
      detailWaiters.delete(id);
      for (const resolve of waiters) resolve();
    }
  };
  const server = createServer((request, response) => {
    if (request.url?.startsWith("/media/")) {
      response.writeHead(200, { "Content-Type": "image/png" }).end(PNG_1X1);
      return;
    }
    const document = request.url ? documents[request.url] : undefined;
    if (!document) {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(document), () => markDetailServed(request.url));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing registry address");
  const origin = `http://127.0.0.1:${address.port}`;
  listing.media = LISTING_IMAGES.map((image) => `${origin}${image}`);
  detailDocument.media = listing.media;
  prRadar.media = [`${origin}/media/en.png`];
  prRadar.translations = {
    "zh-CN": { name: "PR 雷达", media: [`${origin}/media/zh-CN.png`] },
  };
  (documents["/plugins/acme/pr-radar.json"] as Record<string, unknown>).media = prRadar.media;
  (documents["/plugins/acme/pr-radar.json"] as Record<string, unknown>).translations =
    prRadar.translations;
  return {
    url: origin,
    /** Puts another commit of the listing in the directory, as a maintainer would. */
    publish: (nextCommit: string) => {
      const artifact = { ...(listing.artifact as object), commit: nextCommit };
      documents[`/plugins/${LISTING.id}.json`] = { ...detailDocument, artifact };
    },
    waitForDetailServed: (listingId: string) => {
      if (servedDetails.has(listingId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = detailWaiters.get(listingId) ?? [];
        list.push(resolve);
        detailWaiters.set(listingId, list);
      });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Chromium opens spare connections that never send a request; close() waits for those.
        server.closeAllConnections();
      }),
  };
}

function listingRow(page: Page) {
  return page.getByTestId(`plugin-listing-${LISTING.id}`).filter({ visible: true });
}

function browseTab(page: Page) {
  return page.getByRole("button", { name: "Browse", exact: true });
}

/** With the directory's host as the only one, which has no plugins, Plugins opens on Browse. */
export async function openDirectory(page: Page, host: { serverId: string; port: number }) {
  await openPluginsWithHosts(page, [{ ...host, label: "Plugin directory" }]);
  await expect(browseTab(page)).toHaveAttribute("aria-selected", "true");
  await expect(listingRow(page)).toContainText(LISTING.description);
}

/** Install asks first, naming the author and version, then the row offers Uninstall. */
export async function installListingFromRow(page: Page) {
  await listingRow(page).getByTestId(`plugin-install-${LISTING.id}`).click();
  const sheet = page.getByTestId("plugin-install-sheet");
  await expect(sheet).toContainText("Acme");
  await sheet.getByTestId("plugin-install-confirm").click();
  await approveClientPluginsInUi(page, ["directory-example"]);
  await expect(listingRow(page).getByTestId(`plugin-uninstall-${LISTING.id}`)).toBeVisible({
    timeout: 60_000,
  });
}

/** Installing the first plugin keeps the user on Browse. */
export async function expectStillBrowsing(page: Page) {
  await expect(browseTab(page)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: /^Installed · 1/ })).toBeVisible();
}

export async function openListingPage(page: Page) {
  await listingRow(page).getByText(LISTING.name, { exact: true }).click();
  await expect(pluginPageName(page)).toHaveText(LISTING.name);
  await expect(page.getByText(LISTING.overview, { exact: true })).toBeVisible();
}

export async function openForkedListing(page: Page) {
  await page
    .getByTestId(`plugin-listing-${FORKED_LISTING.id}`)
    .filter({ visible: true })
    .getByText(FORKED_LISTING.name, { exact: true })
    .click();
  await expect(pluginPageName(page)).toHaveText(FORKED_LISTING.name);
}

/**
 * Uninstalling keeps the plugin's page open on its listing, back on Install, whether the page was
 * opened from Browse or from the Installed tab.
 */
export async function uninstallFromPage(page: Page) {
  page.once("dialog", (dialog) => dialog.accept());
  await selectPluginPageAction(page, LISTING.name, "Uninstall");
  await expectToast(page, `Uninstalled ${LISTING.name}`);
  await expect(pluginPageName(page)).toHaveText(LISTING.name);
  await expect(
    page.getByTestId(`plugin-install-${LISTING.id}`).filter({ visible: true }),
  ).toBeVisible();
}

export async function installFromPage(page: Page) {
  await page.getByTestId(`plugin-install-${LISTING.id}`).filter({ visible: true }).click();
  await page.getByTestId("plugin-install-confirm").click();
  await approveClientPluginsInUi(page, ["directory-example"]);
  await expect(
    page.getByRole("switch", { name: `${LISTING.name}: Disable`, exact: true }),
  ).toBeVisible({ timeout: 60_000 });
}

export async function openFromInstalledTab(page: Page) {
  await page.getByRole("button", { name: "Back to plugins", exact: true }).click();
  await selectInstalledTab(page);
  await openPluginPage(page, LISTING.name, "directory-example");
}

function visibleTestId(page: Page, testId: string) {
  return page.getByTestId(testId).filter({ visible: true });
}

/** The strip's arrows reach the images that do not fit, and each side's arrow goes at its end. */
export async function browseListingImages(page: Page) {
  const images = page.getByRole("button", { name: "Open image", exact: true });
  const previous = visibleTestId(page, "plugin-media-previous");
  const next = visibleTestId(page, "plugin-media-next");
  await expect(images).toHaveCount(LISTING_IMAGES.length);
  await expect(images.last()).not.toBeInViewport();
  await expect(previous).toHaveCount(0);

  await next.click();
  await expect(previous).toBeVisible();
  await expect(async () => {
    if (await next.isVisible()) await next.click({ timeout: 1_000 });
    await expect(images.last()).toBeInViewport({ ratio: 0.99, timeout: 1_000 });
  }).toPass();
  await expect(next).toHaveCount(0);
  await expect(images.first()).not.toBeInViewport();
}

async function expectOpenImage(page: Page, image: string) {
  await expect(page.getByTestId("attachment-lightbox-image").locator("img")).toHaveAttribute(
    "src",
    new RegExp(`${image}$`),
  );
}

/** The full-size view steps with its buttons and the arrow keys, and wraps at both ends. */
export async function stepThroughOpenListingImages(page: Page) {
  await page.getByRole("button", { name: "Open image", exact: true }).last().click();
  await expectOpenImage(page, "/media/shot-5.png");
  await page.getByTestId("attachment-lightbox-next").click();
  await expect(page.getByTestId("attachment-lightbox-close")).toHaveCSS("opacity", "1");
  await expect(page.getByTestId("zoomable-viewport-zoom-in")).toHaveCSS("opacity", "1");
  await expectOpenImage(page, "/media/shot-1.png");
  await page.keyboard.press("ArrowLeft");
  await expectOpenImage(page, "/media/shot-5.png");
  await page.getByTestId("attachment-lightbox-previous").click();
  await expectOpenImage(page, "/media/shot-4.png");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("attachment-lightbox")).toHaveCount(0);
}

/** Hovering a related plugin fetches its page before the click. */
export async function openRelatedPlugin(
  page: Page,
  { waitForDetailServed }: { waitForDetailServed: (listingId: string) => Promise<void> },
) {
  const relatedCard = page.getByTestId("plugin-related-acme/pr-radar").filter({ visible: true });
  await relatedCard.hover();
  await waitForDetailServed("acme/pr-radar");
  await relatedCard.click();
  await expect(pluginPageName(page)).toHaveText("PR Radar");
  await expect(page.getByText(relatedOverview("PR Radar"), { exact: true })).toBeVisible();
}

export async function goBackToListing(page: Page) {
  await page.goBack();
  await expect(pluginPageName(page)).toHaveText(LISTING.name);
}

/** A narrow desktop split moves the sidebar facts behind a Details tab. */
export async function openListingInNarrowWindow(page: Page) {
  await page
    .getByRole("button", { name: "Back to plugins", exact: true })
    .filter({ visible: true })
    .click();
  await expect(listingRow(page)).toBeVisible();
  await page.setViewportSize({ width: 920, height: 960 });
  await page
    .getByTestId("plugin-listing-acme/commit-diff")
    .filter({ visible: true })
    .getByText("Commit Diff", { exact: true })
    .click();
  await expect(pluginPageName(page)).toHaveText("Commit Diff");
  await expect(page.getByText(relatedOverview("Commit Diff"), { exact: true })).toBeVisible();
  await expect(page.getByTestId("plugin-page-tab-details").filter({ visible: true })).toBeVisible();
}

/** Verifies featured card and detail media strip switch screenshots with the app language. */
export async function verifyLocalizedMediaInDirectory(
  page: Page,
  host: { serverId: string; port: number },
) {
  await openDirectory(page, host);
  const enCard = page.getByTestId("plugin-featured-acme/pr-radar").filter({ visible: true });
  await expect(enCard.locator("img").first()).toHaveAttribute("src", /\/media\/en\.png$/);

  await enCard.click();
  await expect(pluginPageName(page)).toHaveText("PR Radar");
  await expect(
    page.getByRole("button", { name: "Open image", exact: true }).locator("img"),
  ).toHaveAttribute("src", /\/media\/en\.png$/);

  await page
    .getByRole("button", { name: "Back to plugins", exact: true })
    .filter({ visible: true })
    .click();
  await openSettings(page);
  await openSettingsSection(page, "general");
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "简体中文 - Simplified Chinese", exact: true }).click();
  await expect(page.getByText("语言", { exact: true }).first()).toBeVisible();

  await selectSettingsHost(page, host.serverId);
  await openHostPlugins(page);
  await page.getByTestId("plugin-tab-browse").filter({ visible: true }).click();

  const zhCard = page.getByTestId("plugin-featured-acme/pr-radar").filter({ visible: true });
  await expect(zhCard).toContainText("PR 雷达");
  await expect(zhCard.locator("img").first()).toHaveAttribute("src", /\/media\/zh-CN\.png$/);

  await zhCard.click();
  await expect(pluginPageName(page)).toHaveText("PR 雷达");
  await expect(
    page.getByRole("button", { name: "打开图片", exact: true }).locator("img"),
  ).toHaveAttribute("src", /\/media\/zh-CN\.png$/);
}
