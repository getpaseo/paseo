import { execFileSync } from "node:child_process";
import { test, expect } from "../support/fixtures";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
  seedSubagent,
} from "../support/helpers/subagents";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

test("a subagent in another workspace of the same project adds no meta line and no branch", async ({
  page,
}) => {
  const seeded = await seedWorkspace({ repoPrefix: "subagent-workspace-meta-" });
  try {
    const branch = execFileSync("git", ["-C", seeded.repoPath, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim();
    const agents = await seedParentWithCrossWorkspaceSubagent(seeded, {
      parentTitle: "Parent agent",
      childTitle: "Cross-workspace subagent",
    });
    const sibling = await seedSubagent(seeded, {
      parentId: agents.parent.id,
      title: "Same-workspace subagent",
    });

    await gotoWorkspace(page, agents.parent.workspaceId);
    await waitForSidebarHydration(page);
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, agents.child.id);
    await expectSubagentRowVisible(page, sibling.id);

    // Same project, no change request and no diff: nothing to add, and never the branch.
    const childRow = page.getByTestId(`subagents-track-row-${agents.child.id}`);
    await expect(childRow).not.toContainText(branch);
    await expect(page.getByTestId(`subagents-track-row-meta-${agents.child.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`subagents-track-row-meta-${sibling.id}`)).toHaveCount(0);

    await page.getByTestId(`subagents-track-row-${agents.child.id}`).click();
    await expectWorkspaceTabVisible(page, agents.child.id);
  } finally {
    await seeded.cleanup();
  }
});
