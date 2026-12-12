import { randomUUID } from "node:crypto";
import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";
import { expect, metroTest, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  expectCommandCenterTab,
  expectCommandCenterTabs,
  openCommandCenter,
  openCommandCenterWithShortcut,
} from "../support/helpers/command-center";
import { buildSeededHost } from "../support/helpers/daemon-registry";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { openArchivedFromPhoneMore } from "../support/helpers/phone-sidebar";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  openMobileAgentSidebar,
} from "../support/helpers/sidebar";
import {
  archiveInOrder,
  archivedResult,
  expectArchivedList,
  expectResultTimesUncut,
  failArchiveLookup,
  failArchiveSearch,
  forgetArchivedWorkspaces,
  liveRow,
  openArchivedTabFromSidebarFooter,
  refuseFirstUnarchiveAndHoldSecond,
  seedRepo,
  unarchiveResultButton,
  type SeededRepo,
} from "../support/helpers/sidebar-archived";
import { archivedWorkspaceName, unarchiveButton } from "../support/helpers/workspace-recovery";

test.describe("Archived Command Center tab and sidebar footer entry", () => {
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

  test("footer Archived button opens Command Center Archived tab, opens workspaces, searches, and unarchives inline", async ({
    page,
  }) => {
    const repo = await seedCleanRepo("Still working");
    const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
    const receipts = await repo.addWorkspace("Receipt export");
    const answerHeldUnarchive = await refuseFirstUnarchiveAndHoldSecond(page);
    await failArchiveSearch(page, "wombat");
    await gotoAppShell(page);

    await test.step("no bottom sidebar archived group renders; footer button opens empty Archived tab", async () => {
      await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("sidebar-archived-group")).toHaveCount(0);
      await expect(page.getByTestId("sidebar-archived-section-header")).toHaveCount(0);

      const panel = await openArchivedTabFromSidebarFooter(page);
      await expectCommandCenterTab(panel, "Archived");
      await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
      await expect(panel.getByTestId("command-center-empty")).toHaveText("No archived workspaces", {
        timeout: 30_000,
      });
      await page.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
    });

    await test.step("lists archived workspaces latest first and navigates to a workspace with chats or recovery screen", async () => {
      await archiveInOrder(repo.client, [billing, receipts]);

      const panel = await openArchivedTabFromSidebarFooter(page);
      await expectCommandCenterTab(panel, "Archived");
      await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);
      await expectResultTimesUncut(panel, 2);

      await archivedResult(page, billing).click();
      await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), billing));

      await openArchivedTabFromSidebarFooter(page);
      await archivedResult(page, receipts).click();
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({ timeout: 30_000 });
      await page.reload();
      await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({ timeout: 30_000 });

      await liveRow(page, repo.workspaceId).click();
    });

    await test.step("filters archived workspaces and reports host search errors", async () => {
      const panel = await openArchivedTabFromSidebarFooter(page);
      await panel.getByTestId("command-center-input").fill("Billing");
      await expectArchivedList(panel, ["Billing cleanup"]);

      await panel.getByTestId("command-center-input").fill("wombat");
      await expect(panel.getByTestId("command-center-search-error")).toHaveText(
        "Error: Test archive search failure.",
        { timeout: 30_000 },
      );
      await expect(panel.getByText("No matches", { exact: true })).toHaveCount(0);

      await page.keyboard.press("Escape");
      await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("wombat");
      await expect(panel.getByTestId("command-center-search-error")).toHaveText(
        "Error: Test archive search failure.",
        { timeout: 30_000 },
      );
      await page.keyboard.press("Escape");
    });

    await test.step("inline Unarchive handles errors, shows busy state, and restores without leaving Command Center", async () => {
      const panel = await openArchivedTabFromSidebarFooter(page);
      await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);

      await unarchiveResultButton(page, billing).click();
      await expect(page.getByTestId("app-toast-message")).toHaveText("Test unarchive failure.");
      await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);

      await unarchiveResultButton(page, billing).click();
      await expect(unarchiveResultButton(page, billing)).toHaveAttribute("aria-disabled", "true");

      answerHeldUnarchive();
      await expect(liveRow(page, billing)).toBeVisible({ timeout: 30_000 });
      await expectArchivedList(panel, ["Receipt export"]);

      await unarchiveResultButton(page, receipts).click();
      await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });
      await expect(panel.getByTestId("command-center-empty")).toHaveText("No archived workspaces", {
        timeout: 30_000,
      });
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

    await test.step("opening from the Archived tab keeps Enter ready on the recovery screen", async () => {
      const panel = await openArchivedTabFromSidebarFooter(page);
      await archivedResult(page, billing).click();
      await expect(panel).not.toBeVisible();
      await expect(archivedWorkspaceName(page)).toHaveText("Billing cleanup", { timeout: 30_000 });
      await page.keyboard.press("Enter");
      await expect(liveRow(page, billing)).toBeVisible({ timeout: 30_000 });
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

  test("a phone opens Archived from More onto the Archived tab, shows the tapped workspace, and keeps archive times whole", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const repo = await seedCleanRepo("Still working");
    const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
    const receipts = await repo.addWorkspace("Receipt export");
    await archiveInOrder(repo.client, [billing, receipts]);
    await gotoAppShell(page);
    await openMobileAgentSidebar(page);

    await test.step("More opens Command Center directly on the Archived tab, latest first", async () => {
      const panel = await openArchivedFromPhoneMore(page);
      await expectCommandCenterTab(panel, "Archived");
      await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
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
});

metroTest(
  "a host that cannot list archived workspaces adds no sidebar group and leaves Archived empty",
  async ({ page }) => {
    metroTest.setTimeout(180_000);
    const daemon = await startIsolatedHostDaemon(`srv_archive_old_${randomUUID()}`, {
      publishedVersion: "0.8.0",
    });
    try {
      const seeded = await seedWorkspace({
        repoPrefix: "sidebar-archived-old-",
        port: daemon.port,
      });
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
        await expect(page.getByTestId("sidebar-archived-group")).toHaveCount(0);

        const panel = await openArchivedTabFromSidebarFooter(page);
        await expectCommandCenterTab(panel, "Archived");
        await expect(panel.getByTestId("command-center-empty")).toHaveText(
          "No archived workspaces",
          {
            timeout: 30_000,
          },
        );
      } finally {
        await seeded.cleanup();
      }
    } finally {
      await daemon.close();
    }
  },
);
