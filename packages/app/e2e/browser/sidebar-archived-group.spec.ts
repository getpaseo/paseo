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
import { createMockIdleAgent } from "../support/helpers/archive-tab";
import { seedArchivedAgents } from "../support/helpers/archived-agents";
import {
  describeRows,
  expectFirstResultIsFinal,
  recordCommandCenterFrames,
  type CommandCenterFrame,
} from "../support/helpers/command-center-frames";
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
  holdArchivedListAnswers,
  liveRow,
  openArchivedTabFromSidebarFooter,
  refuseFirstUnarchiveAndHoldSecond,
  seedRepo,
  unarchiveResultButton,
  type HeldArchiveAnswers,
  type SeededRepo,
} from "../support/helpers/sidebar-archived";
import { archivedWorkspaceName, unarchiveButton } from "../support/helpers/workspace-recovery";

function rowId(row: string): string {
  return row.split("@")[0];
}

function isArchivedAgentRow(row: string): boolean {
  return row.includes("command-center-archived-agent-");
}

function isBlank(frame: CommandCenterFrame): boolean {
  return frame.rows.length === 0;
}

function rowCount(frame: CommandCenterFrame): number {
  return frame.rows.length;
}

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
    await gotoAppShell(page);

    await test.step("no bottom sidebar archived group renders; footer button opens empty Archived tab", async () => {
      await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("sidebar-archived-group")).toHaveCount(0);
      await expect(page.getByTestId("sidebar-archived-section-header")).toHaveCount(0);

      const panel = await openArchivedTabFromSidebarFooter(page);
      await expectCommandCenterTab(panel, "Archived");
      await expectCommandCenterTabs(panel, [
        "All",
        "Workspaces",
        "Projects",
        "Archived",
        "Actions",
      ]);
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

    await test.step("filters archived workspaces", async () => {
      const panel = await openArchivedTabFromSidebarFooter(page);
      await panel.getByTestId("command-center-input").fill("Billing");
      await expectArchivedList(panel, ["Billing cleanup"]);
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

  test("a search past a cut archive head asks the host, and reports when it fails", async ({
    page,
  }) => {
    const repo = await seedCleanRepo("Still working");
    const crowded = await repo.addWorkspace("Crowded archive");
    // A head row carries 50 of a workspace's chats; one more cuts the head.
    await Promise.all(
      Array.from({ length: 51 }, (_, index) =>
        createMockIdleAgent(repo.client, {
          cwd: repo.repoPath,
          workspaceId: crowded,
          title: `Chat ${index}`,
        }),
      ),
    );
    await archiveInOrder(repo.client, [crowded]);
    await failArchiveSearch(page, "wombat");
    await gotoAppShell(page);
    await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });

    const panel = await openArchivedTabFromSidebarFooter(page);
    await expectArchivedList(panel, ["Crowded archive"]);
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

  test("the Archived tab lands whole: one list, at its final place, however late each host list answers", async ({
    page,
  }) => {
    const repo = await seedCleanRepo("Still working");
    const workspace = { cwd: repo.repoPath, workspaceId: repo.workspaceId };
    await createMockIdleAgent(repo.client, { ...workspace, title: "Live agent" });
    await seedArchivedAgents(repo.client, { ...workspace, titles: ["Archived alpha"] });
    const archivedWorkspaces = [
      await repo.addWorkspace("Billing cleanup"),
      await repo.addWorkspace("Receipt export"),
    ];
    await archiveInOrder(repo.client, archivedWorkspaces);
    const other = await repo.addWorkspace("Other active");
    const otherWorkspace = { cwd: repo.repoPath, workspaceId: other };
    await createMockIdleAgent(repo.client, { ...otherWorkspace, title: "Other live" });
    const [otherArchived] = await seedArchivedAgents(repo.client, {
      ...otherWorkspace,
      titles: ["Other archived"],
    });
    const agents = await holdArchivedListAnswers(page, "archived-agents");
    const workspaces = await holdArchivedListAnswers(page, "archived-workspaces");
    // Cold: neither archive head has arrived when Archived first opens.
    workspaces.hold();
    agents.hold();
    await page.goto(buildHostWorkspaceRoute(getServerId(), repo.workspaceId));
    await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 60_000 });
    const panel = page.getByTestId("command-center-panel");
    let settled: string[] = [];

    /**
     * Opens Archived with `lateAnswers` held, then lets each answer in order, checking the tab still
     * shows its skeleton until the last one lands.
     */
    async function openArchived(lateAnswers: readonly HeldArchiveAnswers[] = []) {
      for (const list of lateAnswers) list.hold();
      const stop = await recordCommandCenterFrames(page);
      await openArchivedTabFromSidebarFooter(page);
      for (const list of lateAnswers) {
        await page.waitForTimeout(400);
        await expect(panel.getByTestId("command-center-archived-skeleton")).toBeVisible();
        list.release();
      }
      await expect(panel.getByTestId("command-center-archived-skeleton")).toHaveCount(0, {
        timeout: 30_000,
      });
      await expect(archivedResult(page, archivedWorkspaces[0])).toBeVisible({ timeout: 30_000 });
      // Every late answer has landed and painted.
      await page.waitForTimeout(500);
      return expectFirstResultIsFinal(await stop(), "Archived");
    }

    async function closeArchived() {
      await page.keyboard.press("Escape");
      await expect(panel).not.toBeVisible();
    }

    await test.step("cold: the workspaces answer first, and still wait for the agents", async () => {
      const { final } = await openArchived([workspaces, agents]);
      expect(final.map(rowId)).toEqual([
        expect.stringContaining("command-center-archived-agent-"),
        `command-center-workspace-${getServerId()}:${archivedWorkspaces[1]}`,
        `command-center-workspace-${getServerId()}:${archivedWorkspaces[0]}`,
      ]);
      settled = final;
      await closeArchived();
    });

    await test.step("warm: opens on the list it showed last, with no skeleton", async () => {
      const { final, skeletonFrames } = await openArchived();
      expect(skeletonFrames).toBe(0);
      expect(final).toEqual(settled);
    });

    await test.step("clearing a query returns to the whole list in one step", async () => {
      const stop = await recordCommandCenterFrames(page);
      await panel.getByTestId("command-center-input").fill("Receipt");
      await expect(archivedResult(page, archivedWorkspaces[0])).toBeHidden();
      await panel.getByTestId("command-center-input").fill("");
      await expect(archivedResult(page, archivedWorkspaces[0])).toBeVisible();
      await page.waitForTimeout(500);
      const frames = await stop();
      // Typing narrows the list it shows; no frame goes blank on the way.
      expect(frames.filter(isBlank)).toEqual([]);
      const lastFiltered = frames.map(rowCount).lastIndexOf(1);
      const cleared = frames.slice(lastFiltered + 1);
      expect(cleared.length).toBeGreaterThan(0);
      for (const frame of cleared) {
        expect(describeRows(frame)).toEqual(settled);
      }
      await closeArchived();
    });

    await test.step("a new agent leaves the archive as it was, so it still opens warm", async () => {
      await createMockIdleAgent(repo.client, { ...workspace, title: "Another live agent" });
      await page.waitForTimeout(500);
      const { final, skeletonFrames } = await openArchived();
      expect(skeletonFrames).toBe(0);
      expect(final).toEqual(settled);
      await closeArchived();
    });

    await test.step("an agent archived while closed is in the list it opens on", async () => {
      await seedArchivedAgents(repo.client, { ...workspace, titles: ["Archived beta"] });
      await page.waitForTimeout(500);
      const { final, skeletonFrames } = await openArchived();
      expect(skeletonFrames).toBe(0);
      expect(final).toHaveLength(settled.length + 1);
      await closeArchived();
    });

    await test.step("a workspace archived while closed is in the list it opens on", async () => {
      const fresh = await repo.addWorkspace("Fresh archive");
      await archiveInOrder(repo.client, [fresh]);
      await page.waitForTimeout(500);
      const { final, skeletonFrames } = await openArchived();
      expect(skeletonFrames).toBe(0);
      expect(final).toContainEqual(
        expect.stringContaining(`command-center-workspace-${getServerId()}:${fresh}@`),
      );
      await closeArchived();
    });

    await test.step("another workspace never shows the last workspace's archived agents", async () => {
      // Its archived agents have not arrived when Archived opens.
      agents.hold();
      await liveRow(page, other).click();
      await expect(liveRow(page, other)).toHaveAttribute("aria-selected", "true");
      const { final } = await openArchived([agents]);
      expect(final[0]).toContain(`command-center-archived-agent-${otherArchived.id}@`);
      expect(final.filter(isArchivedAgentRow)).toHaveLength(1);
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
      await expectCommandCenterTabs(panel, [
        "All",
        "Workspaces",
        "Projects",
        "Archived",
        "Actions",
      ]);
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
