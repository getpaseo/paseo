import path from "node:path";
import { expect } from "../support/fixtures";
import {
  test,
  expectStillBrowsing,
  installFromPage,
  installListingFromRow,
  openDirectory,
  openFromInstalledTab,
  openListingPage,
  uninstallFromPage,
} from "../support/helpers/plugin-directory";

test("installs a listed plugin from Browse and uninstalls it from either of its pages", async ({
  page,
  directoryHost,
}) => {
  await openDirectory(page, directoryHost);
  await installListingFromRow(page);
  await expectStillBrowsing(page);
  await openListingPage(page);
  await uninstallFromPage(page);
  await installFromPage(page);
  await openFromInstalledTab(page);
  await uninstallFromPage(page);
});

test("shows scorecard progressive disclosure, updates, custom links, and related plugins", async ({
  page,
  directoryHost,
}) => {
  const captureDir = process.env.PASEO_CAPTURE_DIR;
  if (captureDir) {
    await page.emulateMedia({ colorScheme: "dark" });
  }
  await page.setViewportSize({ width: 1280, height: 960 });
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  await expect(page.getByText("Related plugins", { exact: true })).toBeVisible();
  await expect(page.getByTestId("plugin-related-acme/pr-radar")).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-desktop-overview.png") });
  }

  // Open Scorecard tab and expand a capability row.
  await page.getByTestId("plugin-page-tab-scorecard").click();
  await expect(page.getByText("This plugin is actively maintained.")).toBeVisible();
  const panelRow = page.getByRole("button", { name: /Workspace panel/ });
  await panelRow.click();
  await expect(page.getByText(/index\.client\.ts/)).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-desktop-scorecard.png") });
  }

  // Open Updates tab and custom actions menu.
  await page.getByTestId("plugin-page-tab-updates").click();
  await expect(page.getByText("v1.2.0", { exact: true })).toBeVisible();
  await expect(page.getByText("c81a4f2", { exact: true })).toBeVisible();
  await page.getByTestId("plugin-actions-acme/directory-example").click();
  await expect(page.getByText("Documentation", { exact: true })).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-desktop-updates.png") });
  }
  await page.keyboard.press("Escape");

  // Verify compact mobile layout on the same listing page.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId("plugin-page-tab-scorecard").click();
  await expect(page.getByText("This plugin is actively maintained.")).toBeVisible();

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "live-app-mobile-scorecard.png") });
  }
});

test("renders branded sponsor buttons for single and stacked platforms in light and dark themes", async ({
  page,
  directoryHost,
}) => {
  const captureDir = process.env.PASEO_CAPTURE_DIR;
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.emulateMedia({ colorScheme: "dark" });
  await openDirectory(page, directoryHost);
  await openListingPage(page);

  const singleGithub = page.getByTestId("funding-button-github");
  await expect(singleGithub).toBeVisible();
  await expect(singleGithub).toContainText("Sponsor on GitHub");
  await expect(singleGithub).toHaveCSS("background-color", "rgba(219, 97, 162, 0.1)");
  await expect(singleGithub).toHaveCSS("border-top-color", "rgba(219, 97, 162, 0.32)");
  await expect(singleGithub.locator("svg")).toHaveAttribute("fill", "#ea7bb3");

  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-single-dark.png") });
  }

  await page.emulateMedia({ colorScheme: "light" });
  await expect(singleGithub).toBeVisible();
  await expect(singleGithub).toHaveCSS("background-color", "rgba(191, 57, 137, 0.08)");
  await expect(singleGithub).toHaveCSS("border-top-color", "rgba(191, 57, 137, 0.3)");
  await expect(singleGithub.locator("svg")).toHaveAttribute("fill", "#bf3989");
  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-single-light.png") });
  }

  await page.getByTestId("plugin-related-acme/pr-radar").click();
  const platforms = [
    ["github", "Sponsor on GitHub"],
    ["kofi", "Support on Ko-fi"],
    ["buymeacoffee", "Buy Me a Coffee"],
    ["opencollective", "Sponsor on Open Collective"],
    ["patreon", "Support on Patreon"],
    ["polar", "Sponsor on Polar"],
    ["liberapay", "Donate on Liberapay"],
    ["paypal", "Donate via PayPal"],
    ["custom", "Sponsor"],
  ] as const;

  for (const [platform, label] of platforms) {
    const btn = page.getByTestId(`funding-button-${platform}`).filter({ visible: true });
    await expect(btn).toBeVisible();
    await expect(btn).toContainText(label);
  }
  const stackedKofi = page.getByTestId("funding-button-kofi").filter({ visible: true });
  await expect(stackedKofi).toHaveCSS("background-color", "rgba(217, 67, 64, 0.08)");
  await expect(stackedKofi.locator("svg")).toHaveAttribute("fill", "#d94340");
  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-stacked-light.png") });
  }

  await page.emulateMedia({ colorScheme: "dark" });
  for (const [platform] of platforms) {
    await expect(
      page.getByTestId(`funding-button-${platform}`).filter({ visible: true }),
    ).toBeVisible();
  }
  await expect(stackedKofi).toHaveCSS("background-color", "rgba(255, 94, 91, 0.1)");
  await expect(stackedKofi.locator("svg")).toHaveAttribute("fill", "#ff7a78");
  if (captureDir) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(captureDir, "app-gallery-stacked-dark.png") });
  }
});

interface PluginFrameSample {
  url: string;
  stacked: boolean;
  hasSkeleton: boolean;
  updatesLabel: string | null;
  overviewHeight: number | null;
  overviewTextLen: number;
  glanceX: number | null;
  licenseY: number | null;
  relatedY: number | null;
}

async function sampleFramesDuring(
  page: import("@playwright/test").Page,
  action: () => Promise<void>,
  waitUntilSettled: () => Promise<void>,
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

    const findOverviewCard = (tabsEl: Element | null, stacked: boolean): Element | null => {
      if (!tabsEl) return null;
      const container = stacked
        ? (tabsEl.closest('[style*="overflow"]')?.parentElement ??
          tabsEl.parentElement?.parentElement?.parentElement)
        : tabsEl.parentElement?.parentElement;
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
      const glanceRect = roundRect(
        queryVisible('[data-testid="plugin-glance-card"], [data-testid="plugin-glance-health"]'),
      );
      const licenseRect = roundRect(findVisibleText("License"));
      const relatedRect = roundRect(findVisibleText("Related plugins"));
      const overviewCard = findOverviewCard(tabsEl, stacked);
      const overviewRect = roundRect(overviewCard);

      samples.push({
        url: location.pathname,
        stacked,
        hasSkeleton: Boolean(skeletonEl),
        updatesLabel: updatesTabEl?.textContent?.trim() ?? null,
        overviewHeight: overviewRect ? Math.round(overviewRect.height) : null,
        overviewTextLen: overviewCard?.textContent?.trim().length ?? 0,
        glanceX: glanceRect ? Math.round(glanceRect.x) : null,
        licenseY: licenseRect ? Math.round(licenseRect.y) : null,
        relatedY: relatedRect ? Math.round(relatedRect.y) : null,
      });

      if (running) requestAnimationFrame(record);
    };
    requestAnimationFrame(record);
  });

  await action();
  await waitUntilSettled();
  // Capture two settled animation frames before stopping.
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

test("opens plugin pages without empty markdown collapse, stacked back flash, or layout shift", async ({
  page,
  directoryHost,
}) => {
  await page.setViewportSize({ width: 1280, height: 960 });
  directoryHost.setDetailDelayMs(250);
  await openDirectory(page, directoryHost);

  const row = page.getByTestId("plugin-listing-acme/directory-example").filter({ visible: true });

  // 1. Uncached click from Browse on desktop: never collapses to an empty card, never fabricates
  //    "Updates · 1", keeps listing metadata rows fixed, and lands Related plugins once.
  const openFrames = await sampleFramesDuring(
    page,
    async () => {
      await row.getByText("Directory example", { exact: true }).click();
    },
    async () => {
      await expect(
        page.getByText("Directory example keeps a checklist beside your agents.", { exact: true }),
      ).toBeVisible();
    },
  );
  const onDirectoryExample = openFrames.filter((frame) =>
    frame.url.endsWith("/acme/directory-example"),
  );
  expect(onDirectoryExample.length).toBeGreaterThan(0);
  for (const frame of onDirectoryExample) {
    expect(frame.stacked).toBe(false);
    expect(frame.updatesLabel).not.toBe("Updates · 1");
    if (frame.overviewHeight !== null) {
      expect(frame.hasSkeleton || frame.overviewTextLen > 0).toBe(true);
      expect(frame.overviewHeight).toBeGreaterThanOrEqual(200);
    }
  }
  const licensePositions = new Set(
    onDirectoryExample.map((frame) => frame.licenseY).filter((y): y is number => y !== null),
  );
  expect(licensePositions.size).toBe(1);
  const relatedPositions = new Set(
    onDirectoryExample.map((frame) => frame.relatedY).filter((y): y is number => y !== null),
  );
  expect(relatedPositions.size).toBe(1);

  // 2. Hover-prefetched click on a related plugin lands rendered markdown on its first frame.
  const relatedCard = page.getByTestId("plugin-related-acme/pr-radar").filter({ visible: true });
  await relatedCard.hover();
  await page.waitForTimeout(350);
  const prefetchedFrames = await sampleFramesDuring(
    page,
    async () => {
      await relatedCard.click();
    },
    async () => {
      await expect(page.getByTestId("plugin-page-name").filter({ visible: true })).toHaveText(
        "PR Radar",
      );
      await expect(
        page
          .getByText("Monitors pull requests and CI checks across connected hosts.")
          .filter({ visible: true })
          .nth(1),
      ).toBeVisible();
    },
  );
  const onPrRadar = prefetchedFrames.filter((frame) => frame.url.endsWith("/acme/pr-radar"));
  expect(onPrRadar.length).toBeGreaterThan(0);
  for (const frame of onPrRadar) {
    expect(frame.hasSkeleton).toBe(false);
    expect(frame.overviewTextLen).toBeGreaterThan(0);
  }

  // 3. Browser Back to the previous plugin stays two-column on every frame (hidden width=0 ignored).
  const backFrames = await sampleFramesDuring(
    page,
    async () => {
      await page.goBack();
    },
    async () => {
      await expect(page.getByTestId("plugin-page-name").filter({ visible: true })).toHaveText(
        "Directory example",
      );
    },
  );
  const backOnDirectoryExample = backFrames.filter((frame) =>
    frame.url.endsWith("/acme/directory-example"),
  );
  expect(backOnDirectoryExample.length).toBeGreaterThan(0);
  for (const frame of backOnDirectoryExample) {
    expect(frame.stacked).toBe(false);
  }

  // 4. Narrow desktop width (< 700px content area) paints stacked on the very first frame.
  await page
    .getByRole("button", { name: "Back to plugins", exact: true })
    .filter({ visible: true })
    .click();
  await expect(row).toBeVisible();
  await page.setViewportSize({ width: 920, height: 960 });
  const narrowFrames = await sampleFramesDuring(
    page,
    async () => {
      await page
        .getByTestId("plugin-listing-acme/commit-diff")
        .filter({ visible: true })
        .getByText("Commit Diff", { exact: true })
        .click();
    },
    async () => {
      await expect(page.getByTestId("plugin-page-name").filter({ visible: true })).toHaveText(
        "Commit Diff",
      );
      await expect(
        page
          .getByText("Compact commit history and inline file tree diff viewer.")
          .filter({ visible: true })
          .nth(1),
      ).toBeVisible();
    },
  );
  const onCommitDiff = narrowFrames.filter((frame) => frame.url.endsWith("/acme/commit-diff"));
  expect(onCommitDiff.length).toBeGreaterThan(0);
  for (const frame of onCommitDiff) {
    expect(frame.stacked).toBe(true);
    if (frame.overviewHeight !== null) {
      expect(frame.hasSkeleton || frame.overviewTextLen > 0).toBe(true);
      expect(frame.overviewHeight).toBeGreaterThanOrEqual(80);
    }
  }
});
