import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test as base, type Page } from "../fixtures";
import appPackage from "../../../package.json";
import { gotoAppShell, openSettings } from "./app";
import { addConnectedHostAndReload } from "./hosts";
import { approveClientPluginsInUi } from "./plugin-execution-approval";
import { pluginRequirements } from "./plugin-fixture";
import {
  expectToast,
  openPluginPage,
  pluginPageName,
  selectInstalledTab,
  selectPluginPageAction,
} from "./plugin-gallery";
import { openHostSection, openSettingsSection, selectSettingsHost } from "./settings";
import { startHostDaemon } from "./versioned-host-daemon";

/**
 * Settings → Plugins → Browse against a host whose registry is a local server. The one listing
 * installs from a local Git repository, so installing needs no network.
 */

export const LISTING = {
  id: "acme/directory-example",
  name: "Directory example",
  description: "Adds a review checklist to every workspace",
  overview: "Directory example keeps a checklist beside your agents.",
};

export const test = base.extend<{
  directoryHost: {
    serverId: string;
    port: number;
    setDetailDelayMs: (ms: number) => void;
    waitForDetailServed: (listingId: string) => Promise<void>;
  };
}>({
  directoryHost: async ({ e2eWorker }, provide) => {
    void e2eWorker;
    const root = await mkdtemp(path.join(tmpdir(), "paseo-plugin-directory-"));
    const registry = await startRegistry(await createListedPlugin(root));
    try {
      const host = await startHostDaemon({
        version: appPackage.version,
        pluginRegistryUrl: registry.url,
      });
      try {
        await provide({
          serverId: host.serverId,
          port: host.port,
          setDetailDelayMs: registry.setDetailDelayMs,
          waitForDetailServed: registry.waitForDetailServed,
        });
      } finally {
        await host.dispose();
      }
    } finally {
      await registry.close();
      await rm(root, { recursive: true, force: true });
    }
  },
});

async function createListedPlugin(root: string) {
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
  git("commit", "-m", "initial");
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
    funding: [{ platform: "github", url: "https://github.com/sponsors/acme" }],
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

function createRelatedFixtures(date: string) {
  const specs = [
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
  ] as const;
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
    if (id === "acme/pr-radar") {
      entry.funding = [
        { platform: "github", url: "https://github.com/sponsors/acme" },
        { platform: "kofi", url: "https://ko-fi.com/acme" },
        { platform: "buymeacoffee", url: "https://buymeacoffee.com/acme" },
        { platform: "opencollective", url: "https://opencollective.com/acme" },
        { platform: "patreon", url: "https://patreon.com/acme" },
        { platform: "polar", url: "https://polar.sh/acme" },
        { platform: "liberapay", url: "https://liberapay.com/acme" },
        { platform: "paypal", url: "https://paypal.me/acme" },
        { url: "https://ifdian.net/a/acme" },
      ];
    }
    return entry;
  });
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

async function startRegistry(listing: Record<string, unknown>) {
  const date = "2026-10-03T00:00:00.000Z";
  const commit = (listing.artifact as { commit: string }).commit;
  const related = createRelatedFixtures(date);
  const prRadar = related.find((entry) => entry.id === "acme/pr-radar")!;
  const detailDocument = {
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
      readme: `# ${item.name}\n\n${item.description}`,
    };
  }
  let detailDelayMs = 0;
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
    if (request.url === "/media/en.png" || request.url === "/media/zh-CN.png") {
      response.writeHead(200, { "Content-Type": "image/png" }).end(PNG_1X1);
      return;
    }
    const document = request.url ? documents[request.url] : undefined;
    if (!document) {
      response.writeHead(404).end();
      return;
    }
    const respond = () => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(document), () => markDetailServed(request.url));
    };
    if (detailDelayMs > 0 && request.url?.startsWith("/plugins/")) {
      setTimeout(respond, detailDelayMs);
    } else {
      respond();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing registry address");
  const origin = `http://127.0.0.1:${address.port}`;
  prRadar.media = [`${origin}/media/en.png`];
  prRadar.translations = {
    "zh-CN": { name: "PR 雷达", media: [`${origin}/media/zh-CN.png`] },
  };
  (documents["/plugins/acme/pr-radar.json"] as Record<string, unknown>).media = prRadar.media;
  (documents["/plugins/acme/pr-radar.json"] as Record<string, unknown>).translations =
    prRadar.translations;
  return {
    url: origin,
    setDetailDelayMs: (ms: number) => {
      detailDelayMs = ms;
    },
    waitForDetailServed: (listingId: string) => {
      if (servedDetails.has(listingId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = detailWaiters.get(listingId) ?? [];
        list.push(resolve);
        detailWaiters.set(listingId, list);
      });
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function listingRow(page: Page) {
  return page.getByTestId(`plugin-listing-${LISTING.id}`).filter({ visible: true });
}

function browseTab(page: Page) {
  return page.getByRole("button", { name: "Browse", exact: true });
}

/** A host with no plugins opens Plugins on Browse. */
export async function openDirectory(page: Page, host: { serverId: string; port: number }) {
  await gotoAppShell(page);
  await addConnectedHostAndReload(page, { ...host, label: "Plugin directory" });
  await openSettings(page);
  await selectSettingsHost(page, host.serverId);
  await openHostSection(page, host.serverId, "plugins");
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
    page.getByRole("button", { name: `Actions for ${LISTING.name}`, exact: true }),
  ).toBeVisible({ timeout: 60_000 });
}

export async function openFromInstalledTab(page: Page) {
  await page.getByRole("button", { name: "Back to plugins", exact: true }).click();
  await selectInstalledTab(page);
  await openPluginPage(page, LISTING.name, "directory-example");
}

interface PluginFrameSample {
  url: string;
  stacked: boolean;
  hasSkeleton: boolean;
  updatesLabel: string | null;
  overviewHeight: number | null;
  overviewTextLen: number;
  licenseY: number | null;
  relatedY: number | null;
}

async function sampleFramesDuring(
  page: Page,
  {
    action,
    waitUntilSettled,
  }: { action: () => Promise<void>; waitUntilSettled: () => Promise<void> },
): Promise<PluginFrameSample[]> {
  await page.evaluate(() => {
    const samples: PluginFrameSample[] = [];
    const host = window as unknown as {
      __pluginFrameSamples?: PluginFrameSample[];
      __stopPluginFrameSampling?: () => void;
    };
    host.__pluginFrameSamples = samples;
    let running = true;
    host.__stopPluginFrameSampling = () => {
      running = false;
    };

    const isVisible = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const queryVisible = (selector: string): Element | null => {
      const nodes = Array.from(document.querySelectorAll(selector));
      for (let i = nodes.length - 1; i >= 0; i -= 1) {
        if (isVisible(nodes[i]!)) return nodes[i]!;
      }
      return null;
    };
    const findVisibleText = (text: string): Element | null => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      let match: Element | null = null;
      while ((node = walker.nextNode())) {
        if (
          node.textContent?.trim() === text &&
          node.parentElement &&
          isVisible(node.parentElement)
        ) {
          match = node.parentElement;
        }
      }
      return match;
    };
    const findOverviewCard = (tabsEl: Element | null): Element | null => {
      if (!tabsEl) return null;
      const container =
        tabsEl.closest('[style*="overflow"]')?.parentElement ??
        tabsEl.parentElement?.parentElement?.parentElement;
      if (!container) return null;
      const visibleChildren = Array.from(container.children).filter(isVisible);
      return visibleChildren[visibleChildren.length - 1] ?? null;
    };
    const roundRect = (el: Element | null) => el?.getBoundingClientRect() ?? null;

    const record = () => {
      const tabsEl = queryVisible('[data-testid="plugin-page-tabs"]');
      const stacked = Boolean(queryVisible('[data-testid="plugin-page-tab-details"]'));
      const updatesTabEl = queryVisible('[data-testid="plugin-page-tab-updates"]');
      const skeletonEl = queryVisible('[data-testid="plugin-overview-skeleton"]');
      const licenseRect = roundRect(findVisibleText("License"));
      const relatedRect = roundRect(findVisibleText("Related plugins"));
      const overviewCard = findOverviewCard(tabsEl);
      const overviewRect = roundRect(overviewCard);

      samples.push({
        url: location.pathname,
        stacked,
        hasSkeleton: Boolean(skeletonEl),
        updatesLabel: updatesTabEl?.textContent?.trim() ?? null,
        overviewHeight: overviewRect ? Math.round(overviewRect.height) : null,
        overviewTextLen: overviewCard?.textContent?.trim().length ?? 0,
        licenseY: licenseRect ? Math.round(licenseRect.y) : null,
        relatedY: relatedRect ? Math.round(relatedRect.y) : null,
      });

      if (running) requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  });

  await action();
  await waitUntilSettled();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  return page.evaluate(() => {
    const host = window as unknown as {
      __pluginFrameSamples?: PluginFrameSample[];
      __stopPluginFrameSampling?: () => void;
    };
    host.__stopPluginFrameSampling?.();
    return host.__pluginFrameSamples ?? [];
  });
}

function assertOverviewNeverCollapsed(
  frames: PluginFrameSample[],
  { minHeight }: { minHeight: number },
) {
  const withOverview = frames.filter((frame) => frame.overviewHeight !== null);
  expect(withOverview.length).toBeGreaterThan(0);
  for (const frame of withOverview) {
    expect(frame.hasSkeleton || frame.overviewTextLen > 0).toBe(true);
    expect(frame.overviewHeight).toBeGreaterThanOrEqual(minHeight);
  }
}

/** Opens the example listing without hovering first and verifies zero collapse or layout shift. */
export async function expectStableUncachedListingOpen(page: Page) {
  const frames = await sampleFramesDuring(page, {
    action: async () => {
      await listingRow(page).getByText(LISTING.name, { exact: true }).click();
    },
    waitUntilSettled: async () => {
      await expect(page.getByText(LISTING.overview, { exact: true })).toBeVisible();
    },
  });
  const onPage = frames.filter((frame) => frame.url.endsWith(`/${LISTING.id}`));
  expect(onPage.length).toBeGreaterThan(0);
  for (const frame of onPage) {
    expect(frame.stacked).toBe(false);
    expect(frame.updatesLabel).not.toBe("Updates · 1");
  }
  assertOverviewNeverCollapsed(onPage, { minHeight: 200 });
  const licensePositions = new Set(
    onPage.map((frame) => frame.licenseY).filter((y): y is number => y !== null),
  );
  expect(licensePositions.size).toBe(1);
  const relatedPositions = new Set(
    onPage.map((frame) => frame.relatedY).filter((y): y is number => y !== null),
  );
  expect(relatedPositions.size).toBe(1);
}

/** Hovers a related plugin to prefetch it, clicks it, and asserts Markdown lands on frame 1. */
export async function expectInstantPrefetchedRelatedOpen(
  page: Page,
  { waitForDetailServed }: { waitForDetailServed: (listingId: string) => Promise<void> },
) {
  const relatedCard = page.getByTestId("plugin-related-acme/pr-radar").filter({ visible: true });
  await relatedCard.hover();
  await waitForDetailServed("acme/pr-radar");
  // Allow the local daemon WebSocket response to reach the browser query cache.
  await page.waitForTimeout(200);
  const frames = await sampleFramesDuring(page, {
    action: async () => {
      await relatedCard.click();
    },
    waitUntilSettled: async () => {
      await expect(pluginPageName(page)).toHaveText("PR Radar");
      await expect(
        page
          .getByText("Monitors pull requests and CI checks across connected hosts.")
          .filter({ visible: true })
          .nth(1),
      ).toBeVisible();
    },
  });
  const onPage = frames.filter((frame) => frame.url.endsWith("/acme/pr-radar"));
  expect(onPage.length).toBeGreaterThan(0);
  for (const frame of onPage) {
    expect(frame.hasSkeleton).toBe(false);
    expect(frame.overviewTextLen).toBeGreaterThan(0);
  }
}

/** Goes back to the previous plugin page and asserts it stays two-column on every frame. */
export async function expectStableDesktopBackToListing(page: Page) {
  const frames = await sampleFramesDuring(page, {
    action: async () => {
      await page.goBack();
    },
    waitUntilSettled: async () => {
      await expect(pluginPageName(page)).toHaveText(LISTING.name);
    },
  });
  const onPage = frames.filter((frame) => frame.url.endsWith(`/${LISTING.id}`));
  expect(onPage.length).toBeGreaterThan(0);
  for (const frame of onPage) {
    expect(frame.stacked).toBe(false);
  }
}

/** Opens a listing in a narrow desktop split (< 700px detail width) and asserts stacked frame 1. */
export async function expectStackedFirstFrameOnNarrowDesktop(page: Page) {
  await page
    .getByRole("button", { name: "Back to plugins", exact: true })
    .filter({ visible: true })
    .click();
  await expect(listingRow(page)).toBeVisible();
  await page.setViewportSize({ width: 920, height: 960 });
  const frames = await sampleFramesDuring(page, {
    action: async () => {
      await page
        .getByTestId("plugin-listing-acme/commit-diff")
        .filter({ visible: true })
        .getByText("Commit Diff", { exact: true })
        .click();
    },
    waitUntilSettled: async () => {
      await expect(pluginPageName(page)).toHaveText("Commit Diff");
      await expect(
        page
          .getByText("Compact commit history and inline file tree diff viewer.")
          .filter({ visible: true })
          .nth(1),
      ).toBeVisible();
    },
  });
  const onPage = frames.filter((frame) => frame.url.endsWith("/acme/commit-diff"));
  expect(onPage.length).toBeGreaterThan(0);
  for (const frame of onPage) {
    expect(frame.stacked).toBe(true);
  }
  assertOverviewNeverCollapsed(onPage, { minHeight: 80 });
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
  await openSettingsSection(page, "general");
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "简体中文 - Simplified Chinese", exact: true }).click();
  await expect(page.getByText("语言", { exact: true }).first()).toBeVisible();

  await openHostSection(page, host.serverId, "plugins");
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
