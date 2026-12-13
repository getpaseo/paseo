import { test, expect } from "../support/fixtures";
import {
  forkMostRecentAssistantTurnToNewTab,
  expectChatHistoryAttachment,
} from "../support/helpers/assistant-fork";
import { submitMessage } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";

test("workspace fallback keeps a permission request visible while updates are delayed", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const gate = await installDaemonWebSocketGate(page);
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "workspace-delayed-status-",
    title: "Original chat",
    initialPrompt: "emit 1 coalesced agent stream updates for initial assistant fork turn.",
    model: "ten-second-stream",
  });
  const row = page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`);
  try {
    await workspace.client.waitForFinish(workspace.agentId, 45_000);
    await workspace.client.clearWorkspaceAttention(workspace.workspaceId);
    await openAgentRoute(page, workspace);
    await expect(async () => {
      await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();
    }).toPass({ timeout: 15_000 });

    await forkMostRecentAssistantTurnToNewTab(page);
    await expectChatHistoryAttachment(page);
    await submitMessage(page, "Please hold a running shell tool call for 90000ms.");
    let forkId = "";
    await expect
      .poll(
        async () => {
          const agents = await workspace.client.fetchAgents();
          forkId =
            agents.entries.map((entry) => entry.agent.id).find((id) => id !== workspace.agentId) ??
            "";
          return forkId;
        },
        { timeout: 15_000 },
      )
      .not.toBe("");
    await workspace.client.waitForAgentUpsert(
      forkId,
      (agent) => agent.status === "running",
      30_000,
    );
    await workspace.client.cancelAgent(forkId);
    await workspace.client.waitForFinish(forkId, 30_000);
    await workspace.client.clearWorkspaceAttention(workspace.workspaceId);
    await expect(async () => {
      await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible();
    }).toPass({ timeout: 15_000 });

    gate.setServerMessageSuppressed("workspace_update", true);
    await workspace.client.sendAgentMessage(workspace.agentId, "Emit synthetic plan approval.");
    const parked = await workspace.client.waitForFinish(workspace.agentId, 20_000);
    expect(parked.status).toBe("permission");
    await expect(async () => {
      await expect(
        page
          .getByTestId(`workspace-tab-agent_${workspace.agentId}`)
          .locator('[data-status-bucket="needs_input"]'),
      ).toBeVisible();
    }).toPass({ timeout: 15_000 });

    gate.holdNextServerMessage("workspace_update");
    await workspace.client.sendAgentMessage(
      forkId,
      "Please hold a running shell tool call for 90000ms.",
    );
    await workspace.client.waitForAgentUpsert(
      forkId,
      (agent) => agent.status === "running",
      30_000,
    );
    await expect(async () => {
      await expect(
        page.getByTestId(`workspace-tab-agent_${forkId}`).locator('[data-status-bucket="running"]'),
      ).toBeVisible();
      await expect(
        page
          .getByTestId(`workspace-tab-agent_${workspace.agentId}`)
          .locator('[data-status-bucket="needs_input"]'),
      ).toBeVisible();
      await expect(row.getByTestId("workspace-status-indicator-needs_input")).toBeVisible();
    }).toPass({ timeout: 15_000 });

    await gate.waitForHeldServerMessage("workspace_update");
    gate.setServerMessageSuppressed("workspace_update", false);
    gate.releaseHeldServerMessage("workspace_update");
    await expect(async () => {
      await expect(row.getByTestId("workspace-status-indicator-needs_input")).toBeVisible();
    }).toPass({ timeout: 15_000 });
  } finally {
    gate.restore();
    await workspace.cleanup();
  }
});
