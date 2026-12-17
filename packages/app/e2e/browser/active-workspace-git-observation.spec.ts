import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { metroTest as test } from "../support/fixtures";
import {
  appendExternalGitEdit,
  connectObservationClient,
  expectDaemonGitObservationCount,
  expectSidebarRowShowsAdditions,
  expectSidebarRowShowsBranch,
  openAppWithBranchAndDiffColumns,
  seedManyWorktreeDaemon,
} from "../support/helpers/active-workspace-observation";
import { switchWorkspaceViaSidebar } from "../support/helpers/workspace-ui";

test.describe("Active workspace git observation", () => {
  test.describe.configure({ retries: 0, timeout: 180_000 });

  test("observes only active and opened workspaces, preserves idle cold-start branch, and resumes live updates on reopen", async ({
    page,
  }) => {
    const serverId = `srv_obs_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const fixture = await seedManyWorktreeDaemon({ serverId, idleCount: 24 });
    const observerClient = await connectObservationClient(fixture.daemon.port);

    try {
      const targetIdle = fixture.idleWorkspaces[0]!;

      await test.step("daemon watches only the 1 active workspace out of 25 unarchived worktrees", async () => {
        const fetched = await observerClient.fetchWorkspaces({ subscribe: {} });
        expect(fetched.entries).toHaveLength(25);
        await expectDaemonGitObservationCount(observerClient, 1);
      });

      await test.step("cold-start sidebar shows the persisted branch on an idle unwatched workspace", async () => {
        await openAppWithBranchAndDiffColumns(page, {
          serverId,
          port: fixture.daemon.port,
        });
        await expectSidebarRowShowsBranch(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          branch: targetIdle.branch,
        });
      });

      await test.step("opening an idle workspace after an external edit promotes it, catches up the diff, and resumes live updates", async () => {
        appendExternalGitEdit(targetIdle.cwd, ["edit line 1", "edit line 2", "edit line 3"]);

        // Reopening the idle workspace in the app triggers checkout_status_request catch-up
        // and promotes the worktree into Tier 1 observation.
        await switchWorkspaceViaSidebar({
          page,
          serverId,
          workspaceId: targetIdle.workspaceId,
        });
        await expectSidebarRowShowsAdditions(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          additions: 3,
        });

        // Confirm daemon diagnostics also reflect Tier 1 promotion on an observer session.
        const status = await observerClient.getCheckoutStatus(targetIdle.cwd);
        expect(status.currentBranch).toBe(targetIdle.branch);
        expect(status.isDirty).toBe(true);
        await expectDaemonGitObservationCount(observerClient, 2);

        // Subsequent external edits while the workspace is promoted flow through live watchers
        // without manual refresh or navigation.
        appendExternalGitEdit(targetIdle.cwd, ["live line 4", "live line 5"]);
        await expectSidebarRowShowsAdditions(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          additions: 5,
        });
      });
    } finally {
      await observerClient.close().catch(() => undefined);
      await fixture.cleanup();
    }
  });
});
