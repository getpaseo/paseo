import type { Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openWorkspaceSidebarKebab, selectSidebarGrouping } from "../support/helpers/sidebar";
import {
  expectOpenRowShownOnce,
  expectSidebarSection,
  sidebarRow,
  toggleProjectGroup,
  toggleSidebarSection,
  toggleStatusGroup,
} from "../support/helpers/sidebar-sections";

// Every collapsible sidebar container keeps the open workspace's row under its folded header, so
// you can see where you are. Archived does the same; its spec covers it.

function waitingCount(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-waiting-count-${getServerId()}:${workspaceId}`);
}

/** It still shows what the workspace is doing, and its menu still opens. */
async function expectRowStillAWorkspaceRow(page: Page, workspaceId: string): Promise<void> {
  await expect(waitingCount(page, workspaceId)).toHaveText("1");
  await expect(waitingCount(page, workspaceId).getByTestId("status-waiting-ring")).toBeVisible();
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  await expect(
    page.getByTestId(`sidebar-workspace-menu-pin-${serverId}:${workspaceId}`),
  ).toBeVisible();
  await page.keyboard.press("Escape");
}

test.describe("Collapsed sidebar containers", () => {
  test.describe.configure({ timeout: 180_000 });

  test("keep the open workspace's row under the folded header, and only that row", async ({
    page,
  }) => {
    const subject = await seedWorkspace({ repoPrefix: "collapsed-peek-", title: "Peek subject" });
    // Waits on a long background command, so its row carries the waiting mark and count.
    const agent = await subject.client.createAgent({
      provider: "mock",
      cwd: subject.repoPath,
      workspaceId: subject.workspaceId,
      title: "Peek agent",
      modeId: "load-test",
      model: "e2e-fast-stream",
      initialPrompt: "Please start a background shell command for 170000ms.",
    });
    const neighbour = await subject.client.createWorkspace({
      source: { kind: "directory", path: subject.repoPath, projectId: subject.projectId },
      title: "Peek neighbour",
    });
    const neighbourId = neighbour.workspace!.id;
    const pinned = await seedWorkspace({ repoPrefix: "collapsed-peek-pinned-", title: "Pinned" });
    await pinned.client.setWorkspacePinned(pinned.workspaceId, true);
    const projectKey = subject.projectKey;

    try {
      await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: agent.id });
      await expect(
        sidebarRow(page, subject.workspaceId).getByTestId("workspace-status-indicator-waiting"),
      ).toBeVisible({ timeout: 30_000 });

      await test.step("a folded project keeps the open row, a working row", async () => {
        await toggleProjectGroup(page, projectKey);
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await expect(
          sidebarRow(page, subject.workspaceId).getByTestId("workspace-status-indicator-waiting"),
        ).toBeVisible();
        await expectRowStillAWorkspaceRow(page, subject.workspaceId);

        await toggleProjectGroup(page, projectKey);
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
        await expectOpenRowShownOnce(page, subject.workspaceId);
      });

      await test.step("a folded Workspaces keeps it once, even over a folded project", async () => {
        await toggleSidebarSection(page, "workspaces");
        await expectSidebarSection(page, "workspaces", "closed");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await expectRowStillAWorkspaceRow(page, subject.workspaceId);

        await toggleSidebarSection(page, "workspaces");
        await toggleProjectGroup(page, projectKey);
        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);

        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await toggleProjectGroup(page, projectKey);
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
      });

      await test.step("a folded status group keeps it, and so does Workspaces", async () => {
        await selectSidebarGrouping(page, "status");
        await toggleStatusGroup(page, "waiting");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expectRowStillAWorkspaceRow(page, subject.workspaceId);

        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await toggleSidebarSection(page, "workspaces");
        await toggleStatusGroup(page, "waiting");
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
        await expectOpenRowShownOnce(page, subject.workspaceId);
      });

      await test.step("with no grouping, a folded Workspaces keeps it", async () => {
        await selectSidebarGrouping(page, "none");
        await toggleSidebarSection(page, "workspaces");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);
        await toggleSidebarSection(page, "workspaces");
        await selectSidebarGrouping(page, "project");
      });

      await test.step("a folded Pinned keeps its open row until another opens", async () => {
        await sidebarRow(page, pinned.workspaceId).click();
        await toggleSidebarSection(page, "pinned");
        await expectSidebarSection(page, "pinned", "closed");
        await expectOpenRowShownOnce(page, pinned.workspaceId);

        await sidebarRow(page, subject.workspaceId).click();
        await expect(sidebarRow(page, pinned.workspaceId)).toHaveCount(0);

        await toggleSidebarSection(page, "pinned");
        await expect(sidebarRow(page, pinned.workspaceId)).toHaveCount(1);
      });

      await test.step("a folded Workspaces stays folded after a reload", async () => {
        await toggleSidebarSection(page, "workspaces");
        await page.reload();
        await expectSidebarSection(page, "workspaces", "closed");
        await expectOpenRowShownOnce(page, subject.workspaceId);
        await expect(sidebarRow(page, neighbourId)).toHaveCount(0);

        await toggleSidebarSection(page, "workspaces");
        await expect(sidebarRow(page, neighbourId)).toBeVisible();
      });
    } finally {
      await pinned.cleanup();
      await subject.cleanup();
    }
  });
});
