import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { getServerId } from "../support/helpers/server-id";
import { addConnectedHostAndReload, waitForConnectedHost } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  openCommandCenter,
  openCommandCenterWithShortcut,
} from "../support/helpers/command-center";
import {
  connectNoProjectHost,
  expectNoProjectGroupExpanded,
  noProjectGroup,
  toggleNoProjectGroup,
} from "../support/helpers/no-project";
import { openFilesPanel } from "../support/helpers/workspace-tabs";
import { sidebarRow } from "../support/helpers/sidebar-sections";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { connectSeedClient, seedWorkspace } from "../support/helpers/seed-client";
import {
  closeSidebarDisplayPreferences,
  openMobileAgentSidebar,
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  openSidebarProjectFilter,
  selectSidebarGrouping,
} from "../support/helpers/sidebar";

const PROJECT_COUNT = 36;
const LAST_PROJECT_NAME = `Project ${String(PROJECT_COUNT - 1).padStart(2, "0")}`;

interface SeededProjects {
  cleanup(): Promise<void>;
}

/**
 * Adds enough projects to overflow the display-preferences popover. Each project
 * owns its own directory under one temporary parent, removed with the daemon
 * records in `cleanup`.
 */
async function seedManyProjects(): Promise<SeededProjects> {
  const parentDirectory = await mkdtemp(path.join(tmpdir(), "paseo-e2e-project-filter-"));
  const client = await connectSeedClient();
  try {
    const directoryPaths = Array.from({ length: PROJECT_COUNT }, (_, index) =>
      path.join(parentDirectory, `Project ${String(index).padStart(2, "0")}`),
    );
    await Promise.all(directoryPaths.map((directoryPath) => mkdir(directoryPath)));
    const addedProjectIds = await Promise.all(
      directoryPaths.map(async (directoryPath) => {
        const added = await client.addProject(directoryPath);
        if (!added.project) throw new Error(`The daemon did not add ${directoryPath}`);
        return added.project.projectId;
      }),
    );
    return {
      cleanup: async () => {
        await Promise.all(
          addedProjectIds.map((projectId) =>
            client.removeProject(projectId).catch(() => undefined),
          ),
        );
        await client.close().catch(() => undefined);
        await rm(parentDirectory, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    await rm(parentDirectory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function projectFilterFlyout(page: Page): Locator {
  return page.getByTestId("sidebar-display-preferences-content-projectFilter");
}

function viewportHeight(page: Page): number {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("The page has no viewport");
  return viewport.height;
}

async function openProjectFilter(page: Page): Promise<Locator> {
  await gotoAppShell(page);
  await expect(page.getByTestId("sidebar-display-preferences-menu")).toBeVisible({
    timeout: 30_000,
  });
  await openSidebarProjectFilter(page);

  const flyout = projectFilterFlyout(page);
  await expect(flyout).toBeVisible();
  // The flyout paints off-screen until it has measured its anchor and content.
  await expect.poll(async () => (await flyout.boundingBox())?.y ?? -9999).toBeGreaterThan(0);
  return flyout;
}

async function requireBox(locator: Locator): Promise<{ y: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${locator.toString()} has no box`);
  return box;
}

/** The flyout must sit entirely inside the window, not run past its bottom edge. */
async function expectProjectFilterInsideWindow(flyout: Locator, height: number): Promise<void> {
  await expect(async () => {
    const box = await requireBox(flyout);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    expect(box.height).toBeLessThan(height);
  }).toPass({ timeout: 10_000 });
}

/** The row exists in the list but starts below the visible window. */
async function expectBelowWindow(row: Locator, height: number): Promise<void> {
  const box = await requireBox(row);
  expect(box.y).toBeGreaterThan(height);
}

/** The row is reachable inside the flyout's viewport after scrolling. */
async function expectInsideFlyout(flyout: Locator, row: Locator): Promise<void> {
  const surface = await requireBox(flyout);
  const box = await requireBox(row);
  expect(box.y).toBeGreaterThanOrEqual(surface.y);
  expect(box.y + box.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
}

function scrollTopOf(flyout: Locator): Promise<number | null> {
  return flyout.evaluate((root) => {
    const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
    const found = candidates.find((candidate) => {
      const overflowY = getComputedStyle(candidate).overflowY;
      return (
        (overflowY === "auto" || overflowY === "scroll") &&
        candidate.scrollHeight > candidate.clientHeight + 1
      );
    });
    return found ? found.scrollTop : null;
  });
}

/** Drives the flyout with the mouse wheel until the target row lands inside its viewport. */
async function scrollToLastProject(page: Page, flyout: Locator, lastRow: Locator): Promise<void> {
  await flyout.hover();
  await expect(async () => {
    await page.mouse.wheel(0, 2_000);
    const surface = await requireBox(flyout);
    const row = await requireBox(lastRow);
    expect(row.y).toBeGreaterThanOrEqual(surface.y);
    expect(row.y + row.height).toBeLessThanOrEqual(surface.y + surface.height + 1);
    expect(await scrollTopOf(flyout)).toBeGreaterThan(0);
  }).toPass({ timeout: 10_000 });
}

// #9182: with more projects than fit in the window, the project filter grew past
// the bottom edge and had no scroll container, so the rows below the fold could
// not be reached or toggled.
test("the project filter stays inside the window and scrolls to its last row", async ({ page }) => {
  const projects = await seedManyProjects();

  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    const flyout = await openProjectFilter(page);
    const lastRow = flyout.getByText(LAST_PROJECT_NAME, { exact: true });

    await test.step("the flyout fits inside the window while the last project starts below it", async () => {
      const height = viewportHeight(page);
      await expectProjectFilterInsideWindow(flyout, height);
      await expectBelowWindow(lastRow, height);
    });

    await test.step("mouse wheel scrolling reaches the last project inside the flyout", async () => {
      await scrollToLastProject(page, flyout, lastRow);
      await expectInsideFlyout(flyout, lastRow);
    });

    await test.step("shrinking the window keeps the flyout inside the viewport and scrollable", async () => {
      await page.setViewportSize({ width: 1280, height: 540 });
      await expectProjectFilterInsideWindow(flyout, viewportHeight(page));
      await scrollToLastProject(page, flyout, lastRow);
      await expectInsideFlyout(flyout, lastRow);
      await closeSidebarDisplayPreferences(page);
    });
  } finally {
    await projects.cleanup();
  }
});

test("a workspace jump opens its project and scrolls the row into the sidebar", async ({
  page,
}) => {
  const projects = await seedManyProjects();
  const subject = await seedWorkspace({ repoPrefix: "sidebar-jump-", title: "Navigation target" });
  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await gotoAppShell(page);
    const scroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    const header = page.getByTestId(
      `sidebar-project-row-${projectEquivalenceViewKey(subject.projectKey)}`,
    );
    if ((await header.getAttribute("aria-expanded")) === "true") await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    // Start at the opposite end regardless of the directory's sort order.
    await expect(scroll.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(
      PROJECT_COUNT + 1,
    );
    const start = await requireBox(scroll);
    const heading = await requireBox(header);
    await scroll.evaluate((node, relativeY) => {
      const position = node.scrollTop + relativeY;
      node.scrollTop = position < node.scrollHeight / 2 ? node.scrollHeight : 0;
    }, heading.y - start.y);
    await expect(header).not.toBeInViewport();
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill("Navigation target");
    await expect(panel.getByText("Navigation target", { exact: true })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(header).toHaveAttribute("aria-expanded", "true");
    await expect(async () => {
      const row = await requireBox(sidebarRow(page, subject.workspaceId));
      expect(Math.abs(row.y - (await requireBox(scroll)).y)).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 10000 });

    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    const peek = sidebarRow(page, subject.workspaceId);
    await peek.scrollIntoViewIfNeeded();
    await expectInsideFlyout(scroll, peek);
    const previousOffset = await scroll.evaluate((node) => node.scrollTop);
    await openCommandCenterWithShortcut(page);
    await panel.getByTestId("command-center-input").fill("Navigation target");
    await panel
      .getByTestId(`command-center-workspace-${getServerId()}:${subject.workspaceId}`)
      .click();
    await expect(panel).toBeHidden();
    await expect(header).toHaveAttribute("aria-expanded", "false");
    expect(await scroll.evaluate((node) => node.scrollTop)).toBe(previousOffset);
  } finally {
    await subject.cleanup();
    await projects.cleanup();
  }
});

test("Cmd-K reveals an empty project while keeping the active workspace", async ({ page }) => {
  const projects = await seedManyProjects();
  const title = "Drawer return target";
  const subject = await seedWorkspace({ repoPrefix: "current-chat-", title });
  try {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), subject.workspaceId));
    const scroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    const candidates = scroll
      .locator('[data-testid^="sidebar-project-row-"]')
      .filter({ hasText: /Project [0-9]{2}/ });
    await expect(candidates).toHaveCount(PROJECT_COUNT);
    const target = await candidates.evaluateAll((nodes) => {
      const heading = nodes.find(
        (node) =>
          node.getBoundingClientRect().top > window.innerHeight ||
          node.getBoundingClientRect().bottom < 0,
      );
      if (!heading) throw new Error("Expected an offscreen project");
      return {
        id: heading.getAttribute("data-testid")!,
        name: heading.textContent!.match(/Project [0-9]{2}/)![0],
      };
    });
    await selectSidebarGrouping(page, "status");
    const originalUrl = page.url();
    await page.setViewportSize({ width: 390, height: 844 });
    await expectMobileAgentSidebarHidden(page);
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill(target.name);
    await expect(
      panel.getByTestId(target.id.replace("sidebar-project-row-", "command-center-project-")),
    ).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expect(async () => {
      await expectInsideFlyout(scroll, page.getByTestId(target.id));
      const heading = await requireBox(page.getByTestId(target.id));
      const controls = await requireBox(page.getByTestId("sidebar-search"));
      expect(heading.y + heading.height).toBeLessThanOrEqual(controls.y + 1);
    }).toPass({ timeout: 10000 });
    expect(page.url()).toBe(originalUrl);
    await expectMobileAgentSidebarVisible(page);

    // Open a workspace from the drawer. It closes as usual and follows the route when reopened.
    const switcher = await openCommandCenter(page);
    await switcher.getByTestId("command-center-input").fill(title);
    await switcher
      .getByTestId(`command-center-workspace-${getServerId()}:${subject.workspaceId}`)
      .click();
    await expectMobileAgentSidebarHidden(page);
    await openMobileAgentSidebar(page);
    await expect(async () => {
      await expectInsideFlyout(scroll, sidebarRow(page, subject.workspaceId));
    }).toPass({ timeout: 10000 });
  } finally {
    await subject.cleanup();
    await projects.cleanup();
  }
});

test("Cmd-K shows the project overlay when Explorer leaves too little room for a dock", async ({
  page,
}) => {
  const subject = await seedWorkspace({ repoPrefix: "overlay-jump-" });
  try {
    await page.setViewportSize({ width: 780, height: 844 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), subject.workspaceId));
    await openFilesPanel(page);
    await expect(page.getByTestId("workspace-explorer-sidebar")).toBeVisible();
    const key = projectEquivalenceViewKey(subject.projectKey);
    const header = page.getByTestId(`sidebar-project-row-${key}`);
    await expect(header).not.toBeInViewport();
    const url = page.url();
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill(path.basename(subject.repoPath));
    await expect(panel.getByTestId(`command-center-project-${key}`)).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expectMobileAgentSidebarVisible(page);
    await expect(header).toBeInViewport();
    expect(page.url()).toBe(url);
  } finally {
    await subject.cleanup();
  }
});

test("Cmd-K in Settings offers matching workspaces and omits project jumps", async ({ page }) => {
  const subject = await seedWorkspace({ repoPrefix: "settings-jump-" });
  try {
    await page.goto("/settings/appearance");
    await expect(page.getByTestId("settings-detail-pane")).toBeVisible();
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    await panel.getByTestId("command-center-input").fill(path.basename(subject.repoPath));
    const workspace = panel.getByTestId(
      `command-center-workspace-${getServerId()}:${subject.workspaceId}`,
    );
    await expect(workspace).toBeVisible();
    await expect(panel.locator('[data-testid^="command-center-project-"]')).toHaveCount(0);
    await workspace.click();
    await expect(page).toHaveURL(new RegExp(subject.workspaceId));
  } finally {
    await subject.cleanup();
  }
});

test("Cmd-K reveals a workspace from a folded offscreen No project group", async ({
  page,
}, testInfo) => {
  const host = await connectNoProjectHost();
  const projects = await seedManyProjects();
  const current = await seedWorkspace({
    repoPrefix: "current-project-",
    title: "Billing dashboard",
  });
  try {
    const subject = await host.createWorkspace("Invoice notes");
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(buildHostWorkspaceRoute(getServerId(), current.workspaceId));

    const scroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    await expect(scroll.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(
      PROJECT_COUNT + 1,
    );
    await toggleNoProjectGroup(page, false);
    // The web modal restores focus to its opener. Open it outside the scrolling list.
    const panel = await openCommandCenter(page);
    await panel.getByTestId("command-center-input").fill(subject.title);
    await expect(
      panel.getByTestId(`command-center-workspace-${getServerId()}:${subject.workspaceId}`),
    ).toBeVisible();
    await scroll.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(noProjectGroup(page)).not.toBeInViewport();
    await page.keyboard.press("Enter");

    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(new RegExp(subject.workspaceId));
    const row = sidebarRow(page, subject.workspaceId);
    await expect(row).toBeVisible({ timeout: 10_000 });
    await expectNoProjectGroupExpanded(page, true);
    await expect(async () => {
      const target = await requireBox(row);
      expect(Math.abs(target.y - (await requireBox(scroll)).y)).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 10_000 });
    const screenshot = testInfo.outputPath("sidebar-jump-no-project.png");
    await scroll.screenshot({ path: screenshot, animations: "disabled" });
    await testInfo.attach("Sidebar jump to a workspace without a project", {
      path: screenshot,
      contentType: "image/png",
    });
  } finally {
    await current.cleanup();
    await projects.cleanup();
    await host.close();
  }
});

test("Cmd-K lists project placements and filters hosts from the search row", async ({
  page,
}, testInfo) => {
  const root = await mkdtemp(
    path.join(process.platform === "win32" ? tmpdir() : "/tmp", "paseo-demo-"),
  );
  const remote = await startIsolatedHostDaemon("command-center-projects");
  const localClient = await connectSeedClient();
  const remoteClient = await connectSeedClient({ port: remote.port });
  const projects = [];
  try {
    for (const [client, name] of [
      [localClient, "Linux"],
      [remoteClient, "Mac"],
    ] as const) {
      const cwd = path.join(root, name, "Atlas");
      await mkdir(cwd, { recursive: true });
      const { workspace, error } = await client.createWorkspace({
        source: { kind: "directory", path: cwd },
        title: `${name} chat`,
      });
      if (!workspace) throw new Error(error ?? "Expected seeded workspace");
      projects.push({ client, workspace });
    }

    const route = buildHostWorkspaceRoute(getServerId(), projects[0].workspace.id);
    await page.goto(route);
    await addConnectedHostAndReload(page, {
      serverId: remote.serverId,
      port: remote.port,
      label: "Mac Demo",
      primaryLabel: "Linux Demo",
    });
    await waitForConnectedHost(page, {
      serverId: remote.serverId,
      endpoint: `localhost:${remote.port}`,
    });
    await expect(sidebarRow(page, projects[0].workspace.id)).toBeVisible();
    const originalUrl = page.url();
    await openCommandCenterWithShortcut(page);
    const panel = page.getByTestId("command-center-panel");
    const input = panel.getByTestId("command-center-input");
    await input.fill("Atlas");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(input).toHaveAttribute("placeholder", "Search projects...");
    const results = panel.locator('[data-testid^="command-center-project-"]');
    await expect(results).toHaveCount(2);
    await expect(results.filter({ hasText: "Linux Demo" })).toHaveCount(1);
    await expect(results.filter({ hasText: "Mac Demo" })).toHaveCount(1);
    await panel.screenshot({ path: testInfo.outputPath("projects-all-hosts.png") });

    await page.keyboard.press("F2");
    await page.getByRole("menuitem", { name: "Mac Demo", exact: true }).click();
    await expect(results).toHaveCount(1);
    await expect(results.first()).toContainText("Mac Demo");
    const selector = panel
      .getByTestId("command-center-header")
      .getByTestId("command-center-host-scope");
    await expect(selector).toHaveText("Mac Demo");
    await panel.screenshot({ path: testInfo.outputPath("projects-scoped-desktop.png") });

    const originalViewport = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(selector).toBeInViewport();
    const field = await input.boundingBox();
    const trigger = await selector.boundingBox();
    if (!field || !trigger) throw new Error("Expected the search row to be visible");
    expect(trigger.x).toBeGreaterThanOrEqual(field.x + field.width);
    expect(Math.abs(trigger.y + trigger.height / 2 - field.y - field.height / 2)).toBeLessThan(2);
    await panel.screenshot({ path: testInfo.outputPath("projects-scoped-narrow.png") });
    await page.setViewportSize(originalViewport);

    await page.keyboard.press("Shift+Tab");
    await expect(input).toHaveAttribute("placeholder", "Search workspaces...");
    await input.fill("chat");
    await expect(panel.getByText("Mac chat", { exact: true })).toBeVisible();
    await expect(panel.getByText("Linux chat", { exact: true })).toHaveCount(0);

    await page.keyboard.press("Tab");
    await input.fill("Atlas");
    await expect(results).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expect(page).toHaveURL(originalUrl);

    await openCommandCenterWithShortcut(page);
    await expect(selector).toHaveText("All hosts");
  } finally {
    await Promise.allSettled(
      projects.map(({ client, workspace }) => client.removeProject(workspace.projectId)),
    );
    await Promise.allSettled([localClient.close(), remoteClient.close(), remote.close()]);
    await rm(root, { force: true, recursive: true });
  }
});
