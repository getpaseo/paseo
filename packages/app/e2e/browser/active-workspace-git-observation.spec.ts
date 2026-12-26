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

  test("keeps live watchers at zero for idle worktrees, hydrates idle sidebar metadata via one-shot refresh, and promotes on open", async ({
    page,
  }) => {
    const serverId = `srv_obs_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const fixture = await seedManyWorktreeDaemon({ serverId, idleCount: 24 });
    const observerClient = await connectObservationClient(fixture.daemon.port);

    try {
      const targetIdle = fixture.idleWorkspaces[0]!;
      // Seed an uncommitted diff on an idle worktree before any client connects so cold-start
      // sidebar hydration can only come from the Mode 2 prioritized one-shot refresh queue.
      appendExternalGitEdit(targetIdle.cwd, ["hydrated line 1", "hydrated line 2"]);

      await test.step("daemon installs zero persistent live watchers across 25 idle worktrees (including pinned)", async () => {
        const fetched = await observerClient.fetchWorkspaces({ subscribe: {} });
        expect(fetched.entries).toHaveLength(25);
        await expectDaemonGitObservationCount(observerClient, 0);
      });

      await test.step("cold-start sidebar hydrates branch and diff metadata for an unwatched idle workspace via one-shot refresh", async () => {
        await openAppWithBranchAndDiffColumns(page, {
          serverId,
          port: fixture.daemon.port,
        });
        await expectSidebarRowShowsBranch(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          branch: targetIdle.branch,
        });
        await expectSidebarRowShowsAdditions(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          additions: 2,
        });
        // One-shot refresh populated the sidebar without turning idle workspaces into live watchers.
        await expectDaemonGitObservationCount(observerClient, 0);
      });

      await test.step("opening an idle workspace after an external edit promotes it, catches up the diff, and resumes live updates", async () => {
        appendExternalGitEdit(targetIdle.cwd, ["edit line 3", "edit line 4", "edit line 5"]);

        // Reopening the idle workspace in the app triggers checkout_status_request catch-up
        // and promotes the worktree into Mode 1 live observation.
        await switchWorkspaceViaSidebar({
          page,
          serverId,
          workspaceId: targetIdle.workspaceId,
        });
        await expectSidebarRowShowsAdditions(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          additions: 5,
        });

        // Confirm daemon diagnostics also reflect Mode 1 promotion on an observer session.
        const status = await observerClient.getCheckoutStatus(targetIdle.cwd);
        expect(status.currentBranch).toBe(targetIdle.branch);
        expect(status.isDirty).toBe(true);
        await expectDaemonGitObservationCount(observerClient, 1);

        // Subsequent external edits while the workspace is promoted flow through live watchers
        // without manual refresh or navigation.
        appendExternalGitEdit(targetIdle.cwd, ["live line 6", "live line 7"]);
        await expectSidebarRowShowsAdditions(page, {
          serverId,
          workspaceId: targetIdle.workspaceId,
          additions: 7,
        });
      });
    } finally {
      await observerClient.close().catch(() => undefined);
      await fixture.cleanup();
    }
  });
});
