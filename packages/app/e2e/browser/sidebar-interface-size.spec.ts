import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { createMockIdleAgent } from "../support/helpers/archive-tab";
import { gotoAppShell } from "../support/helpers/app";
import { getServerId } from "../support/helpers/server-id";
import { addHeartbeat } from "../support/helpers/heartbeats";
import { seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  archiveInOrder,
  listCutOffFade,
  scrollLiveList,
  seedRepo,
  toggleArchivedGroup,
  type SeededRepo,
} from "../support/helpers/sidebar-archived";
import {
  closeSidebarDisplayPreferences,
  openSidebarDisplayPage,
  selectSidebarGrouping,
} from "../support/helpers/sidebar";

async function expectCentred(title: Locator, other: Locator) {
  await expect(async () => {
    const titleBox = await title.boundingBox();
    const otherBox = await other.boundingBox();
    expect(titleBox).not.toBeNull();
    expect(otherBox).not.toBeNull();
    expect(
      Math.abs(titleBox!.y + titleBox!.height / 2 - otherBox!.y - otherBox!.height / 2),
    ).toBeLessThanOrEqual(1);
  }).toPass({ timeout: 15_000 });
}

async function fixture() {
  const repos: SeededRepo[] = [];
  for (const title of ["Orchard", "Harbor", "Studio"]) {
    const repo = await seedRepo(title);
    repos.push(repo);
    await repo.client.renameProject(repo.projectId, title);
    await repo.addWorkspace(`${title} second`);
    await repo.addWorkspace(`${title} third`);
  }
  const archived = [];
  for (const title of ["Completed alpha", "Completed beta", "Completed gamma"]) {
    archived.push(await repos[0]!.addWorkspace(title));
  }
  await archiveInOrder(repos[0]!.client, archived);
  return { repos, archived };
}

async function setInterfaceSize(page: import("@playwright/test").Page, size: number) {
  await page.evaluate((value) => {
    const settings = JSON.parse(localStorage.getItem("@paseo:app-settings") ?? "{}");
    localStorage.setItem(
      "@paseo:app-settings",
      JSON.stringify({ ...settings, uiBaseFontSize: value }),
    );
  }, size);
  await page.reload();
}

test("sidebar dimensions follow interface size", async ({ page }) => {
  test.setTimeout(180_000);
  const { repos, archived } = await fixture();
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "project");
    await toggleArchivedGroup(page);
    const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${repos[0]!.workspaceId}`);
    const archiveRow = page.getByTestId(`sidebar-archived-row-${getServerId()}:${archived[2]}`);
    for (const size of [14, 17, 21]) {
      await setInterfaceSize(page, size);
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(archiveRow).toBeVisible({ timeout: 30_000 });
      await expect(async () => {
        const dimensions = await Promise.all([
          row.boundingBox(),
          archiveRow.boundingBox(),
          page.locator('[data-testid^="sidebar-project-row-"]').first().boundingBox(),
          page.getByTestId("sidebar-workspaces-section-header").boundingBox(),
          row.locator('[data-testid^="sidebar-workspace-title-"]').boundingBox(),
        ]);
        const measured = [
          "workspace row",
          "archived row",
          "project row",
          "section header",
          "title line",
        ];
        for (const [index, base] of [36, 36, 30, 32, 20].entries()) {
          expect(dimensions[index], measured[index]).not.toBeNull();
          expect(
            Math.abs(dimensions[index]!.height - Math.round((base * size) / 14)),
            measured[index],
          ).toBeLessThanOrEqual(1);
        }
      }).toPass({ timeout: 15_000 });
    }
  } finally {
    for (const repo of repos) await repo.cleanup();
  }
});

test("centres project avatars on active and Archived workspace titles", async ({ page }) => {
  const repo = await seedRepo("Avatar alignment");
  try {
    const archived = await repo.addWorkspace("Archived avatar");
    await archiveInOrder(repo.client, [archived]);
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "none");
    await toggleArchivedGroup(page);
    for (const size of [17, 21]) {
      await setInterfaceSize(page, size);
      for (const [rowId, workspaceId] of [
        ["sidebar-workspace-row", repo.workspaceId],
        ["sidebar-archived-row", archived],
      ]) {
        const key = `${getServerId()}:${workspaceId}`;
        const row = page.getByTestId(`${rowId}-${key}`);
        const title = row.getByTestId(`sidebar-workspace-title-${key}`);
        const avatar = row
          .getByTestId(`sidebar-row-project-icon-${key}`)
          .locator(":scope > div")
          .first();
        await expect(avatar).toBeVisible({ timeout: 30_000 });
        await expectCentred(title, avatar);
      }
    }
  } finally {
    await repo.cleanup();
  }
});

test("centres diff statistics on the workspace title", async ({ page }) => {
  const repo = await seedWorkspace({
    repoPrefix: "sidebar-diff-alignment-",
    title: "Diff alignment",
    repo: { withRemote: true },
  });
  try {
    await rm(path.join(repo.repoPath, "remote.git"), { recursive: true });
    await writeFile(path.join(repo.repoPath, "README.md"), "Changed line\n".repeat(12));
    await repo.client.checkoutRefresh(repo.repoPath);
    await expect
      .poll(async () => {
        const { entries } = await repo.client.fetchWorkspaces();
        return entries.find((entry) => entry.id === repo.workspaceId)?.diffStat?.additions;
      })
      .toBe(12);
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await openSidebarDisplayPage(page, "sidebar-display-show");
    await page.getByRole("menuitem", { name: "Diff stats", exact: true }).click();
    await closeSidebarDisplayPreferences(page);
    await page.mouse.move(0, 0);
    for (const size of [17, 21]) {
      await setInterfaceSize(page, size);
      const key = `${getServerId()}:${repo.workspaceId}`;
      const row = page.getByTestId(`sidebar-workspace-row-${key}`);
      const stat = row.getByTestId("sidebar-workspace-diff-stat");
      await expect(stat).toBeVisible({ timeout: 30_000 });
      await expectCentred(row.getByTestId(`sidebar-workspace-title-${key}`), stat);
    }
  } finally {
    await repo.cleanup();
  }
});

test("centres waiting and heartbeat counts on the workspace title", async ({ page }) => {
  test.setTimeout(180_000);
  const subject = await seedMockAgentWorkspace({
    repoPrefix: "sidebar-badge-alignment-",
    title: "Badge alignment",
    initialPrompt: "Please start a background shell command for 150000ms.",
  });
  try {
    await addHeartbeat(subject, "Alignment heartbeat");
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    for (const size of [17, 21]) {
      await setInterfaceSize(page, size);
      const key = `${getServerId()}:${subject.workspaceId}`;
      const row = page.getByTestId(`sidebar-workspace-row-${key}`);
      const title = row.getByTestId(`sidebar-workspace-title-${key}`);
      for (const name of ["waiting", "heartbeat"]) {
        const badge = row.getByTestId(`sidebar-workspace-${name}-count-${key}`);
        await expect(badge).toBeVisible({ timeout: 30_000 });
        await expectCentred(title, badge);
      }
    }
  } finally {
    await subject.cleanup();
  }
});

test("keeps the default sidebar dimensions", async ({ page }) => {
  const { repos, archived } = await fixture();
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "project");
    await toggleArchivedGroup(page);
    const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${repos[0]!.workspaceId}`);
    const archiveRow = page.getByTestId(`sidebar-archived-row-${getServerId()}:${archived[2]}`);
    await expect(archiveRow).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      const dimensions = await Promise.all([
        row.boundingBox(),
        archiveRow.boundingBox(),
        page.locator('[data-testid^="sidebar-project-row-"]').first().boundingBox(),
        page.getByTestId("sidebar-workspaces-section-header").boundingBox(),
        row.locator('[data-testid^="sidebar-workspace-title-"]').boundingBox(),
      ]);
      expect(dimensions.map((box) => box?.height)).toEqual([36, 36, 30, 32, 20]);
    }).toPass({ timeout: 15_000 });
  } finally {
    for (const repo of repos) await repo.cleanup();
  }
});

test("keeps the title and trailing time centred at enlarged sizes", async ({ page }) => {
  const repo = await seedRepo("Time alignment");
  try {
    await createMockIdleAgent(repo.client, {
      cwd: repo.repoPath,
      workspaceId: repo.workspaceId,
      title: "Time agent",
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await page.evaluate(() => {
      const settings = JSON.parse(localStorage.getItem("@paseo:app-settings") ?? "{}");
      localStorage.setItem(
        "@paseo:app-settings",
        JSON.stringify({ ...settings, sidebarWorkspaceTrailing: "timestamp" }),
      );
    });
    const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${repo.workspaceId}`);
    for (const size of [17, 21]) {
      await setInterfaceSize(page, size);
      const title = row.getByTestId(`sidebar-workspace-title-${getServerId()}:${repo.workspaceId}`);
      const timestamp = row.getByTestId("sidebar-workspace-timestamp");
      await expect(timestamp).toBeVisible({ timeout: 30_000 });
      await expect(async () => {
        const titleBox = await title.boundingBox();
        const timeBox = await timestamp.boundingBox();
        expect(titleBox).not.toBeNull();
        expect(timeBox).not.toBeNull();
        expect(
          Math.abs(titleBox!.y + titleBox!.height / 2 - timeBox!.y - timeBox!.height / 2),
        ).toBeLessThanOrEqual(1);
      }).toPass({ timeout: 15_000 });
      await row.hover();
      const kebab = row.getByLabel("Workspace actions", { exact: true });
      await expect(kebab).toBeVisible();
      await expectCentred(title, kebab);
    }
  } finally {
    await repo.cleanup();
  }
});

test("keeps the live row and Archived header still when toggled at size 21", async ({ page }) => {
  const { repos, archived } = await fixture();
  try {
    await page.addInitScript(() => {
      localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiBaseFontSize: 21 }));
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "project");
    await toggleArchivedGroup(page);
    const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${repos[0]!.workspaceId}`);
    const header = page.getByTestId("sidebar-archived-section-header");
    await expect(
      page.getByTestId(`sidebar-archived-row-${getServerId()}:${archived[2]}`),
    ).toBeVisible({ timeout: 30_000 });
    const rowBefore = await row.boundingBox();
    const headerBefore = await header.boundingBox();
    expect(rowBefore).not.toBeNull();
    expect(headerBefore).not.toBeNull();
    await toggleArchivedGroup(page);
    await expect(async () => {
      expect(Math.abs((await row.boundingBox())!.y - rowBefore!.y)).toBeLessThanOrEqual(1);
      const closedHeader = await header.boundingBox();
      const list = await page.getByTestId("sidebar-project-workspace-list-scroll").boundingBox();
      expect(closedHeader).not.toBeNull();
      expect(list).not.toBeNull();
      expect(Math.abs(closedHeader!.y - headerBefore!.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(list!.y + list!.height - closedHeader!.y)).toBeLessThanOrEqual(1);
    }).toPass({ timeout: 15_000 });
  } finally {
    for (const repo of repos) await repo.cleanup();
  }
});

test("keeps workspace metadata inside the enlarged row", async ({ page }) => {
  const repo = await seedRepo("Metadata example");
  try {
    await page.addInitScript(() => {
      localStorage.setItem(
        "@paseo:app-settings",
        JSON.stringify({ uiBaseFontSize: 21, sidebarRowItems: { branch: true } }),
      );
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "project");
    const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${repo.workspaceId}`);
    const title = row.getByTestId(`sidebar-workspace-title-${getServerId()}:${repo.workspaceId}`);
    const branch = row.getByTestId("sidebar-workspace-branch");
    await expect(branch).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      const rowBox = await row.boundingBox();
      const titleBox = await title.boundingBox();
      const branchBox = await branch.boundingBox();
      expect(rowBox).not.toBeNull();
      expect(titleBox).not.toBeNull();
      expect(branchBox).not.toBeNull();
      expect(titleBox!.y).toBeGreaterThanOrEqual(rowBox!.y);
      expect(branchBox!.y + branchBox!.height).toBeLessThanOrEqual(rowBox!.y + rowBox!.height);
      expect(branchBox!.y).toBeGreaterThanOrEqual(titleBox!.y + titleBox!.height - 1);
    }).toPass({ timeout: 15_000 });
  } finally {
    await repo.cleanup();
  }
});

test("keeps no cut-off fade on the Archived edge at a large interface size", async ({ page }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiBaseFontSize: 21 }));
  });
  await page.setViewportSize({ width: 1280, height: 560 });
  const repo = await seedRepo("Pinned task 1");
  try {
    await repo.client.setWorkspacePinned(repo.workspaceId, true);
    for (let index = 2; index <= 5; index += 1) {
      const pinned = await repo.addWorkspace(`Pinned task ${index}`);
      await repo.client.setWorkspacePinned(pinned, true);
    }
    for (let index = 1; index <= 3; index += 1) await repo.addWorkspace(`Done task ${index}`);
    const archived = await repo.addWorkspace("Old task");
    await archiveInOrder(repo.client, [archived]);
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "status");
    await scrollLiveList(page, "top");
    await expect(listCutOffFade(page)).toHaveCount(0);
    await scrollLiveList(page, "end");
    await expect(listCutOffFade(page)).toHaveCount(0);
  } finally {
    await repo.cleanup();
  }
});

test("sizes the Archived show-more link with the interface", async ({ page }) => {
  test.setTimeout(120_000);
  const repo = await seedRepo("Show more example");
  try {
    const ids: string[] = [];
    for (let index = 0; index < 9; index += 1)
      ids.push(await repo.addWorkspace(`Archived ${index}`));
    await archiveInOrder(repo.client, ids);
    await page.setViewportSize({ width: 1280, height: 600 });
    await gotoAppShell(page);
    await toggleArchivedGroup(page);
    const link = page.getByTestId("sidebar-archived-show-more");
    for (const size of [14, 17, 21]) {
      await page.evaluate((value) => {
        const settings = JSON.parse(localStorage.getItem("@paseo:app-settings") ?? "{}");
        localStorage.setItem(
          "@paseo:app-settings",
          JSON.stringify({ ...settings, uiBaseFontSize: value }),
        );
      }, size);
      await page.reload();
      await expect(link).toBeVisible({ timeout: 30_000 });
      let measured = 0;
      await expect
        .poll(
          async () => {
            measured = (await link.boundingBox())?.height ?? 0;
            return measured;
          },
          { timeout: 15_000 },
        )
        .toBe(Math.round((24 * size) / 14));
    }
  } finally {
    await repo.cleanup();
  }
});

test("resizes the docked sidebar with large interface text", async ({ page }) => {
  const repo = await seedRepo("Resize example");
  try {
    await page.addInitScript(() => {
      localStorage.setItem("@paseo:app-settings", JSON.stringify({ uiBaseFontSize: 21 }));
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await expect(
      page.getByTestId(`sidebar-workspace-row-${getServerId()}:${repo.workspaceId}`),
    ).toBeVisible({ timeout: 30_000 });
    let handleBox: { x: number; y: number; width: number; height: number } | null = null;
    await expect
      .poll(
        async () => {
          handleBox = await page.getByTestId("left-sidebar-resize-handle").boundingBox();
          return handleBox !== null && handleBox.width > 0 && handleBox.height > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    const handle = handleBox as { x: number; y: number; width: number; height: number } | null;
    if (!handle) throw new Error("Sidebar handle has no bounds");
    const y = handle.y + handle.height / 2;
    await page.mouse.move(handle.x + handle.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(handle.x - 30, y, { steps: 8 });
    await page.mouse.move(10, y, { steps: 16 });
    await page.mouse.up();
    await expect
      .poll(async () => (await page.getByTestId("sidebar-footer").boundingBox())?.width, {
        timeout: 15_000,
      })
      .toBeLessThanOrEqual(200);
  } finally {
    await repo.cleanup();
  }
});

test("grows the ruled Workspaces header when a workspace is pinned above", async ({ page }) => {
  test.setTimeout(180_000);
  const repo = await seedRepo("Ruled header");
  try {
    await repo.client.setWorkspacePinned(repo.workspaceId, true);
    await page.setViewportSize({ width: 1280, height: 900 });
    await gotoAppShell(page);
    await selectSidebarGrouping(page, "status");
    const header = page.getByTestId("sidebar-workspaces-section-header");
    // boundingBox of this element, the same measurement as the sidebar
    // dimensions cases above. That box does not include the unscaled 1px rule.
    let base = 0;
    await setInterfaceSize(page, 14);
    await expect(page.getByTestId("sidebar-pinned-section")).toBeVisible({
      timeout: 30_000,
    });
    await expect(header).toBeVisible({ timeout: 30_000 });
    await expect(async () => {
      const box = await header.boundingBox();
      expect(box, "ruled Workspaces section header height").not.toBeNull();
      base = box!.height;
      expect(base, "ruled Workspaces section header height").toBeGreaterThanOrEqual(31);
      expect(base, "ruled Workspaces section header height").toBeLessThanOrEqual(34);
    }).toPass({ timeout: 15_000 });
    for (const size of [17, 21]) {
      await setInterfaceSize(page, size);
      await expect(page.getByTestId("sidebar-pinned-section")).toBeVisible({
        timeout: 30_000,
      });
      await expect(header).toBeVisible({ timeout: 30_000 });
      await expect(async () => {
        const box = await header.boundingBox();
        expect(box, "ruled Workspaces section header height").not.toBeNull();
        const expected = Math.round((base * size) / 14);
        expect(box!.height, "ruled Workspaces section header height").toBeGreaterThanOrEqual(
          expected - 1,
        );
        expect(box!.height, "ruled Workspaces section header height").toBeLessThanOrEqual(
          expected + 1,
        );
      }).toPass({ timeout: 15_000 });
    }
  } finally {
    await repo.cleanup();
  }
});
