import { randomUUID } from "node:crypto";
import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";
import { expect, metroTest, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  expectCommandCenterSublist,
  openCommandCenter,
  openCommandCenterWithShortcut,
} from "../support/helpers/command-center";
import { buildSeededHost } from "../support/helpers/daemon-registry";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  archiveWorkspaceFromSidebar,
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  openMobileAgentSidebar,
  selectSidebarGrouping,
} from "../support/helpers/sidebar";
import {
  archivedHeader,
  archivedRow,
  archivedTitles,
  expectArchivedRowsFewerThan,
  archiveInOrder,
  expectArchivedGroup,
  expectArchivedGroupInReach,
  expectFadeOnArchivedEdge,
  expectUnarchiving,
  expectArchivedList,
  expectRowsMarkedArchivedOnlyForScreenReaders,
  expectResultTimesUncut,
  failArchiveLookup,
  failArchiveSearch,
  expectArchiveTimeOnEveryRow,
  forgetArchivedWorkspaces,
  listCutOffFade,
  liveListScrollOffset,
  pointAtArchivedHeader,
  recordArchivedEdge,
  refuseFirstUnarchiveAndHoldSecond,
  liveRow,
  scrollLiveList,
  unarchiveFromContextMenu,
  unarchiveFromRowMenu,
  seedRepo,
  toggleArchivedGroup,
  type SeededRepo,
  archivedResult,
} from "../support/helpers/sidebar-archived";
import { openArchivedFromPhoneMore } from "../support/helpers/phone-sidebar";
import { undoButton } from "../support/helpers/workspace-archive-undo";
import { archivedWorkspaceName, unarchiveButton } from "../support/helpers/workspace-recovery";

test.describe("Sidebar Archived group", () => {
  test.describe.configure({ timeout: 180_000 });

  const repos: SeededRepo[] = [];

  async function seedCleanRepo(title: string): Promise<SeededRepo> {
    const repo = await seedRepo(title);
    repos.push(repo);
    await forgetArchivedWorkspaces(repo.client);
    return repo;
  }

  test.afterEach(async () => {
    for (const repo of repos.splice(0)) await repo.cleanup();
  });

  test("lists what was archived, keeps the open one in sight, and unarchives", async ({ page }) => {
    const repo = await seedCleanRepo("Still working");
    const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
    const receipts = await repo.addWorkspace("Receipt export");
    const drafts = await repo.addWorkspace("Draft notes");
    const answerHeldUnarchive = await refuseFirstUnarchiveAndHoldSecond(page);
    await gotoAppShell(page);

    await test.step("nothing archived, no group", async () => {
      await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });
      await expect(archivedHeader(page)).toHaveCount(0);
    });

    await test.step("archiving brings the group, closed, under every grouping", async () => {
      await archiveWorkspaceFromSidebar(page, billing);
      await expectArchivedGroup(page, "closed", []);
      for (const grouping of ["status", "none", "project"] as const) {
        await selectSidebarGrouping(page, grouping);
        await expectArchivedGroup(page, "closed", []);
      }
    });

    await test.step("open, it lists the latest archive first with its time", async () => {
      await archiveInOrder(repo.client, [receipts]);
      await toggleArchivedGroup(page);
      await expectArchivedGroup(page, "open", ["Receipt export", "Billing cleanup"]);
      await expectArchiveTimeOnEveryRow(page, 2);
      await expectRowsMarkedArchivedOnlyForScreenReaders(page, 2);
    });

    await test.step("an archive's Undo toast leaves the open group in reach", async () => {
      await archiveWorkspaceFromSidebar(page, drafts);
      await expect(undoButton(page)).toBeVisible();
      await expectArchivedGroupInReach(page, [drafts, receipts, billing]);

      await undoButton(page).click();
      await expect(liveRow(page, drafts)).toBeVisible({ timeout: 30_000 });
      await expectArchivedGroup(page, "open", ["Receipt export", "Billing cleanup"]);
    });

    await test.step("closed, it keeps only the archived workspace on screen", async () => {
      await archivedRow(page, billing).click();
      await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), billing));
      await toggleArchivedGroup(page);
      await expectArchivedGroup(page, "closed", ["Billing cleanup"]);

      await liveRow(page, repo.workspaceId).click();
      await expectArchivedGroup(page, "closed", []);
    });

    await test.step("one without chats opens on the archived screen, reload included", async () => {
      await toggleArchivedGroup(page);
      await archivedRow(page, receipts).click();
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({ timeout: 30_000 });
      await page.reload();
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({ timeout: 30_000 });

      await liveRow(page, repo.workspaceId).click();
      await toggleArchivedGroup(page);
      await expectArchivedGroup(page, "closed", []);
    });

    await test.step("a reload keeps it open or closed", async () => {
      await page.reload();
      await expectArchivedGroup(page, "closed", []);
      await toggleArchivedGroup(page);
      await page.reload();
      await expectArchivedGroup(page, "open", ["Receipt export", "Billing cleanup"]);
    });

    await test.step("an unarchive the host refuses says why and leaves the row to retry", async () => {
      await unarchiveFromRowMenu(page, billing);
      await expect(page.getByTestId("app-toast-message")).toHaveText("Test unarchive failure.");
      await expectArchivedGroup(page, "open", ["Receipt export", "Billing cleanup"]);
      await expectArchivedGroupInReach(page, [receipts, billing]);
    });

    await test.step("an unarchive in progress stays shown when the group closes and opens", async () => {
      await unarchiveFromRowMenu(page, billing);
      await expectUnarchiving(page, billing);
      await toggleArchivedGroup(page);
      await expectArchivedGroup(page, "closed", []);
      await toggleArchivedGroup(page);
      await expectUnarchiving(page, billing);
    });

    await test.step("unarchiving returns the workspace, and the last one takes the group", async () => {
      answerHeldUnarchive();
      await expect(liveRow(page, billing)).toBeVisible({ timeout: 30_000 });
      await expectArchivedGroup(page, "open", ["Receipt export"]);

      await unarchiveFromContextMenu(page, receipts);
      await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });
      await expect(archivedHeader(page)).toHaveCount(0);
    });
  });

  test("Enter unarchives from the archived screen, never with the press that opened it", async ({
    page,
  }) => {
    const repo = await seedCleanRepo("Still working");
    const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
    const receipts = await repo.addWorkspace("Receipt export");
    await archiveInOrder(repo.client, [billing, receipts]);
    await gotoAppShell(page);

    await test.step("the Enter that picks a search result, held, does not unarchive", async () => {
      await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });
      await openCommandCenterWithShortcut(page);
      const panel = page.getByTestId("command-center-panel");
      await panel.getByTestId("command-center-input").fill("Receipt export");
      await expectArchivedList(panel, ["Receipt export"]);
      await page.keyboard.down("Enter");
      await expect(archivedWorkspaceName(page)).toHaveText("Receipt export", { timeout: 30_000 });
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
      await expect(unarchiveButton(page)).toContainText("Unarchive");
      await expect(liveRow(page, receipts)).toHaveCount(0);
    });

    await test.step("the next press does", async () => {
      await page.keyboard.press("Enter");
      await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });
    });

    await test.step("a control the user tabs to keeps its own Enter", async () => {
      await toggleArchivedGroup(page);
      await archivedRow(page, billing).click();
      await expect(archivedWorkspaceName(page)).toHaveText("Billing cleanup", { timeout: 30_000 });
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(archivedRow(page, billing)).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(unarchiveButton(page)).toContainText("Unarchive");
      await expect(liveRow(page, billing)).toHaveCount(0);
    });

    await test.step("a clicked sidebar row keeps focus, and Enter still unarchives", async () => {
      await page.reload();
      await expect(archivedWorkspaceName(page)).toHaveText("Billing cleanup", { timeout: 30_000 });
      await archivedRow(page, billing).click();
      await page.keyboard.press("Enter");
      await expect(liveRow(page, billing)).toBeVisible({ timeout: 30_000 });
    });
  });

  test("Show more opens the command center's list of archived workspaces", async ({ page }) => {
    const repo = await seedCleanRepo("Still working");
    // The search also matches the seeded repo's random name, so it looks for words that name cannot spell.
    const titles = [
      "Finished otter",
      "Finished quokka",
      "Finished wombat",
      "Finished puffin",
      "Finished gecko",
      "Finished walrus",
      "Finished jackal",
      "Finished ferret",
      "Finished toucan",
    ];
    const ids: string[] = [];
    for (const title of titles) ids.push(await repo.addWorkspace(title));
    await archiveInOrder(repo.client, ids);
    const latestFirst = titles.toReversed();

    // Tall enough for the group's seven rows in half the sidebar.
    await page.setViewportSize({ width: 1280, height: 1000 });
    await failArchiveSearch(page, "wombat");
    await gotoAppShell(page);
    await toggleArchivedGroup(page);
    await expectArchivedGroup(page, "open", latestFirst.slice(0, 7));
    const showAll = page.getByTestId("sidebar-archived-show-more");

    await test.step("a short window shows fewer of the latest, and still offers the rest", async () => {
      await page.setViewportSize({ width: 1280, height: 600 });
      await expectArchivedRowsFewerThan(page, 7);
      const shown = await archivedTitles(page).count();
      await expect(archivedTitles(page)).toHaveText(latestFirst.slice(0, shown));
      await expect(showAll).toBeVisible();
      await page.setViewportSize({ width: 1280, height: 1000 });
      await expectArchivedGroup(page, "open", latestFirst.slice(0, 7));
    });

    await showAll.click();
    const panel = page.getByTestId("command-center-panel");
    await expectCommandCenterSublist(panel, "Archived workspaces", "Search archived workspaces...");
    await expectArchivedList(panel, latestFirst);
    await expect(panel.getByText("Archived", { exact: true })).toHaveCount(latestFirst.length);

    await panel.getByTestId("command-center-input").fill("quokka");
    await expectArchivedList(panel, ["Finished quokka"]);

    await panel.getByTestId("command-center-input").fill("wombat");
    await expect(panel.getByTestId("command-center-search-error")).toHaveText(
      "Error: Test archive search failure.",
      { timeout: 30_000 },
    );
    await expect(panel.getByText("No matches", { exact: true })).toHaveCount(0);

    await test.step("main search says the same when the host cannot be asked", async () => {
      await page.keyboard.press("Escape");
      await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("wombat");
      await expect(panel.getByTestId("command-center-search-error")).toHaveText(
        "Error: Test archive search failure.",
        { timeout: 30_000 },
      );
    });
  });

  test("a workspace without chats still opens when the host fails the archive lookup", async ({
    page,
  }) => {
    const repo = await seedCleanRepo("Still working");
    const receipts = await repo.addWorkspace("Receipt export");
    await archiveInOrder(repo.client, [receipts]);
    await failArchiveLookup(page, receipts);

    await page.goto(buildHostWorkspaceRoute(getServerId(), receipts));

    await expect(archivedWorkspaceName(page)).toHaveText("Receipt export", { timeout: 60_000 });
    await unarchiveButton(page).click();
    await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });
  });

  test("a phone opens Archived from More, shows the tapped workspace, and keeps archive times whole", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const repo = await seedCleanRepo("Still working");
    const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
    const receipts = await repo.addWorkspace("Receipt export");
    await archiveInOrder(repo.client, [billing, receipts]);
    await gotoAppShell(page);
    await openMobileAgentSidebar(page);

    await test.step("More opens the Archived list, latest first", async () => {
      const panel = await openArchivedFromPhoneMore(page);
      await expectCommandCenterSublist(
        panel,
        "Archived workspaces",
        "Search archived workspaces...",
      );
      await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);
      await expectResultTimesUncut(panel, 2);
    });

    await test.step("one with a chat", async () => {
      await archivedResult(page, billing).click();
      await expect(page.getByTestId("command-center-panel")).toBeHidden();
      await expectMobileAgentSidebarHidden(page);
      await expect(archivedWorkspaceName(page)).toHaveText("Billing cleanup", { timeout: 30_000 });
    });

    await test.step("one without", async () => {
      await openMobileAgentSidebar(page);
      await expectMobileAgentSidebarVisible(page);
      await openArchivedFromPhoneMore(page);
      await archivedResult(page, receipts).click();
      await expectMobileAgentSidebarHidden(page);
      await expect(archivedWorkspaceName(page)).toHaveText("Receipt export", { timeout: 30_000 });
    });

    await test.step("search keeps each result's time whole beside the Archived mark", async () => {
      await openMobileAgentSidebar(page);
      await page.getByTestId("sidebar-search").filter({ visible: true }).click();
      const panel = page.getByTestId("command-center-panel");
      await panel.getByTestId("command-center-input").fill("Billing");
      await expectArchivedList(panel, ["Billing cleanup"]);
      await expectResultTimesUncut(panel, 1);
    });
  });

  test("a group opened at the bottom shows its rows, and Archived stays docked without moving the list", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 560 });
    const repo = await seedCleanRepo("Pinned task 1");
    await repo.client.setWorkspacePinned(repo.workspaceId, true);
    for (let index = 2; index <= 5; index += 1) {
      const pinned = await repo.addWorkspace(`Pinned task ${index}`);
      await repo.client.setWorkspacePinned(pinned, true);
    }
    const doneIds: string[] = [];
    for (let index = 1; index <= 3; index += 1) {
      doneIds.push(await repo.addWorkspace(`Done task ${index}`));
    }
    const archived = await repo.addWorkspace("Old task");
    await archiveInOrder(repo.client, [archived]);

    await gotoAppShell(page);
    await selectSidebarGrouping(page, "status");
    const done = page.getByTestId("sidebar-status-group-done");
    const lastDoneRow = page
      .getByTestId("sidebar-status-group-rows-done")
      .getByRole("button")
      .last();

    await test.step("a status group", async () => {
      await done.click();
      await expect(lastDoneRow).toHaveCount(0);
      await scrollLiveList(page, "end");
      await done.click();
      await expect(lastDoneRow).toBeInViewport({ ratio: 1 });
    });

    await test.step("Archived stays above the footer at every scroll position", async () => {
      await scrollLiveList(page, "top");
      await expect(archivedHeader(page)).toBeInViewport({ ratio: 1 });
      await scrollLiveList(page, "end");
      await expect(archivedHeader(page)).toBeInViewport({ ratio: 1 });
    });

    await test.step("the list fades into Archived only while rows run on under it", async () => {
      await scrollLiveList(page, "top");
      await expect(listCutOffFade(page)).toBeAttached();
      await scrollLiveList(page, "end");
      await expect(listCutOffFade(page)).toHaveCount(0);
    });

    await test.step("the fade rides Archived's top edge while it opens and closes over rows", async () => {
      await scrollLiveList(page, "top");
      const pointer = await pointAtArchivedHeader(page);
      expectFadeOnArchivedEdge(await recordArchivedEdge(page, pointer, 2), "always");
      await scrollLiveList(page, "end");
      expectFadeOnArchivedEdge(await recordArchivedEdge(page, pointer, 2), "while-rows-are-up");
    });

    await test.step("Archived opens and closes under one pointer, and leaves the list where it was", async () => {
      const offset = await liveListScrollOffset(page);
      expect(offset).toBeGreaterThan(0);
      const pointer = await pointAtArchivedHeader(page);
      await page.mouse.click(pointer.x, pointer.y);
      await expectArchivedGroup(page, "open", ["Old task"]);
      await expect(archivedRow(page, archived)).toBeInViewport({ ratio: 1 });
      expect(await liveListScrollOffset(page)).toBe(offset);
      // The open group covers the list's last rows.
      await expect(listCutOffFade(page)).toBeAttached();
      await page.mouse.click(pointer.x, pointer.y);
      await expectArchivedGroup(page, "closed", []);
      expect(await liveListScrollOffset(page)).toBe(offset);
      await expect(listCutOffFade(page)).toHaveCount(0);
    });
  });
});

metroTest("a host that cannot list archived workspaces adds no group", async ({ page }) => {
  metroTest.setTimeout(180_000);
  const daemon = await startIsolatedHostDaemon(`srv_archive_old_${randomUUID()}`, {
    publishedVersion: "0.8.0",
  });
  try {
    const seeded = await seedWorkspace({ repoPrefix: "sidebar-archived-old-", port: daemon.port });
    try {
      const second = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: "Archived on an old host",
      });
      await archiveInOrder(seeded.client, [second.workspace!.id]);
      const host = buildSeededHost({
        serverId: daemon.serverId,
        endpoint: `127.0.0.1:${daemon.port}`,
        nowIso: new Date().toISOString(),
      });
      await page.addInitScript((seededHost) => {
        localStorage.setItem("@paseo:e2e", "1");
        localStorage.setItem("@paseo:daemon-registry", JSON.stringify([seededHost]));
      }, host);
      await page.goto(buildHostWorkspaceRoute(daemon.serverId, seeded.workspaceId));

      const row = page.getByTestId(
        `sidebar-workspace-row-${daemon.serverId}:${seeded.workspaceId}`,
      );
      await expect(row).toBeVisible({ timeout: 60_000 });
      await row.click();
      await expect(row).toHaveAttribute("aria-selected", "true");
      await expect(archivedHeader(page)).toHaveCount(0);
    } finally {
      await seeded.cleanup();
    }
  } finally {
    await daemon.close();
  }
});
