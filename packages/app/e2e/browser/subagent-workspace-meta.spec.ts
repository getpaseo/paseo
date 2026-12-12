import { getServerId } from "../support/helpers/server-id";
import { getE2EDaemonPort, getE2EMcpRequestInit } from "../support/helpers/daemon-port";
import { execFileSync } from "node:child_process";
import { test, expect } from "../support/fixtures";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  detachSubagentFromTrack,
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

test("delegated worktree stays in Subagents until detached", async ({ page }) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const { z } = await import("zod");
  const seeded = await seedWorkspace({ repoPrefix: "parser-" });
  const mcp = new Client({ name: "isolated-worker", version: "1" });
  try {
    const parent = await seeded.client.createAgent({
      provider: "mock",
      model: "e2e-fast-stream",
      modeId: "load-test",
      cwd: seeded.repoPath,
      workspaceId: seeded.workspaceId,
      title: "Parser migration",
    });
    await mcp.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${getE2EDaemonPort()}/mcp/agents?callerAgentId=${parent.id}`),
        { requestInit: getE2EMcpRequestInit() },
      ),
    );
    const launch = (branchName: string) =>
      mcp.callTool({
        name: "create_agent",
        arguments: {
          title: "Check parser edge cases",
          provider: "mock/e2e-fast-stream",
          settings: { modeId: "load-test" },
          initialPrompt: "Check parser edge cases",
          worktree: { branchName },
        },
      });
    const response = await launch("review-parser");
    expect(response.isError).toBeFalsy();
    const child = z
      .object({ agentId: z.string(), workspaceId: z.string() })
      .parse(response.structuredContent);
    await gotoWorkspace(page, seeded.workspaceId);
    await waitForSidebarHydration(page);
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, child.agentId);
    await expect(page.getByTestId(`subagents-track-row-meta-${child.agentId}`)).toContainText(
      "review-parser",
    );
    const sidebar = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${child.workspaceId}`);
    await expect(sidebar).toHaveCount(0);
    await expect(page.getByTestId("sidebar-background-worktrees")).toHaveCount(0);
    await page.getByTestId(`subagents-track-row-${child.agentId}`).click();
    await expectWorkspaceTabVisible(page, child.agentId);
    await expect(sidebar).toHaveCount(0);
    await gotoWorkspace(page, seeded.workspaceId);
    await waitForSidebarHydration(page);
    await openSubagentsTrack(page);
    await detachSubagentFromTrack(page, child.agentId);
    await expect(sidebar).toBeVisible();
    const sibling = z
      .object({ workspaceId: z.string() })
      .parse((await launch("review-sibling")).structuredContent);
    await seeded.client.archiveAgent(parent.id);
    await page.reload();
    await waitForSidebarHydration(page);
    const recovered = page.getByTestId(
      `sidebar-workspace-row-${getServerId()}:${sibling.workspaceId}`,
    );
    await expect(recovered).toHaveCount(0);
    const toggle = page.getByTestId("sidebar-background-worktrees");
    await toggle.click();
    await expect(recovered).toBeVisible();
    await toggle.click();
    await expect(recovered).toHaveCount(0);
    await expect(sidebar).toBeVisible();
  } finally {
    await mcp.close();
    await seeded.cleanup();
  }
});
