import { test, expect } from "../support/fixtures";
import { openAgentRoute } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  openSubagentsTrackRecordingRow,
  seedSubagentInOtherProject,
  watchProvidersSnapshot,
} from "../support/helpers/subagents";

test("a subagent row opens with its final model name and project, and nothing moves", async ({
  page,
}) => {
  const parentWorkspace = await seedWorkspace({ repoPrefix: "subagent-open-parent-" });
  const childWorkspace = await seedWorkspace({ repoPrefix: "subagent-open-child-" });
  try {
    const parent = await parentWorkspace.client.createAgent({
      provider: "mock",
      cwd: parentWorkspace.repoPath,
      workspaceId: parentWorkspace.workspaceId,
      title: "Parent agent",
      modeId: "load-test",
      model: "ten-second-stream",
    });
    // Another project's directory, so the row reads a model catalog the parent's composer has not.
    const child = await seedSubagentInOtherProject(parentWorkspace, childWorkspace, {
      parentId: parent.id,
      title: "Subagent in another project",
    });
    const childCatalog = await watchProvidersSnapshot(page, child.cwd);

    await openAgentRoute(page, { workspaceId: parentWorkspace.workspaceId, agentId: parent.id });
    await expect(page.getByTestId("subagents-track-header")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => childCatalog.settled(), {
        message: "the subagent's model catalog loads while the pill is on screen, before it opens",
        timeout: 15_000,
      })
      .toBe(true);

    const frames = await openSubagentsTrackRecordingRow(page, child.id);

    expect(frames.length).toBeGreaterThan(0);
    const settled = frames[frames.length - 1]!;
    expect(settled.facts).toBe("Ten second stream · High · Load test");
    expect(settled.meta).toContain(childWorkspace.projectDisplayName);
    // Every painted frame, the first included, shows the settled row at the settled size.
    expect(frames).toEqual(frames.map(() => settled));
  } finally {
    await parentWorkspace.cleanup();
    await childWorkspace.cleanup();
  }
});
