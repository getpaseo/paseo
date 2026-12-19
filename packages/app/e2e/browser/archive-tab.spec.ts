import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "../support/fixtures";
import { getServerId } from "../support/helpers/server-id";
import { connectSeedClient } from "../support/helpers/seed-client";
import { createTempGitRepo } from "../support/helpers/workspace";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import {
  closeActiveAgentWithShortcut,
  archiveAgentFromDaemon,
  createIdleAgent,
  createMockIdleAgent,
  expectWorkspaceArchiveOutcome,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  fetchAgentArchivedAt,
  openArchivedAgent,
  openWorkspaceWithAgents,
  primeAdditionalPage,
  resetSeededPageState,
  selectWorkspaceAgentTab,
  unarchiveAgentFromConversation,
  reloadWorkspace,
} from "../support/helpers/archive-tab";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  expectSubagentRowGone,
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
  seedParentWithSubagent,
  seedSubagent,
} from "../support/helpers/subagents";
import { expectComposerDraft, fillComposerDraft, submitMessage } from "../support/helpers/composer";
import { awaitAssistantMessage, expectAgentIdle } from "../support/helpers/agent-stream";
import { expectAgentTabActive } from "../support/helpers/launcher";
import { expectAppRoute } from "../support/helpers/route-assertions";

test.describe("Archive tab reconciliation", () => {
  let client: Awaited<ReturnType<typeof connectSeedClient>>;
  let tempRepo: { path: string; cleanup: () => Promise<void> };
  let projectId: string;
  let workspaceId: string;

  test.describe.configure({ timeout: 300_000 });

  test.beforeAll(async () => {
    tempRepo = await createTempGitRepo("archive-tab-");
    client = await connectSeedClient();
    const created = await client.createWorkspace({
      source: { kind: "directory", path: tempRepo.path },
    });
    if (!created.workspace) {
      throw new Error(created.error ?? `Failed to create workspace ${tempRepo.path}`);
    }
    projectId = created.workspace.projectId;
    workspaceId = created.workspace.id;
  });

  test.afterAll(async () => {
    await client?.removeProject(projectId).catch(() => undefined);
    await client?.close().catch(() => undefined);
    await tempRepo?.cleanup();
  });

  test("restoring a closed agent retains its unsent composer draft after reload", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "archived-composer-",
      title: "Restore unsent draft",
    });
    try {
      await openAgentRoute(page, agent);
      await submitMessage(page, "A completed conversation before closing");
      await awaitAssistantMessage(page);
      await expectAgentIdle(page);
      await fillComposerDraft(page, "Keep this unsent message after closing");
      await expectComposerDraft(page, "Keep this unsent message after closing");
      await closeActiveAgentWithShortcut(page, agent.agentId);
      await expect.poll(() => fetchAgentArchivedAt(agent.client, agent.agentId)).not.toBeNull();
      await page.reload();
      await openArchivedAgent(page, { agentId: agent.agentId });
      await unarchiveAgentFromConversation(page);
      await expectComposerDraft(page, "Keep this unsent message after closing");
    } finally {
      await agent.cleanup();
    }
  });

  test("non-UI archive prunes the archived tab across open pages and reload", async ({ page }) => {
    const archived = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `cli-archive-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `cli-control-${randomUUID().slice(0, 8)}`,
    });
    const passivePage = await page.context().newPage();

    try {
      await primeAdditionalPage(passivePage);
      await resetSeededPageState(page);
      await resetSeededPageState(passivePage);
      await openWorkspaceWithAgents(page, [archived, surviving]);
      await openWorkspaceWithAgents(passivePage, [archived, surviving]);
      await archiveAgentFromDaemon(client, archived.id);
      await expectWorkspaceArchiveOutcome(page, {
        archivedAgentId: archived.id,
        survivingAgentId: surviving.id,
      });
      await expectWorkspaceArchiveOutcome(passivePage, {
        archivedAgentId: archived.id,
        survivingAgentId: surviving.id,
      });
      await reloadWorkspace(passivePage, surviving.workspaceId);
      await expectWorkspaceTabHidden(passivePage, archived.id);
    } finally {
      await passivePage.close();
    }
  });

  test("UI archive prunes the archived tab across open pages", async ({ page }) => {
    const archived = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `ui-archive-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `ui-control-${randomUUID().slice(0, 8)}`,
    });
    const passivePage = await page.context().newPage();

    try {
      await primeAdditionalPage(passivePage);
      await resetSeededPageState(page);
      await resetSeededPageState(passivePage);
      await openWorkspaceWithAgents(page, [archived, surviving]);
      await openWorkspaceWithAgents(passivePage, [archived, surviving]);
      await page
        .getByTestId(`workspace-tab-agent_${archived.id}`)
        .filter({ visible: true })
        .first()
        .click();
      await closeActiveAgentWithShortcut(page, archived.id);
      await expect.poll(() => fetchAgentArchivedAt(client, archived.id)).not.toBeNull();
      await reloadWorkspace(page, surviving.workspaceId);
      await expectWorkspaceTabHidden(page, archived.id);
      await expectWorkspaceArchiveOutcome(passivePage, {
        archivedAgentId: archived.id,
        survivingAgentId: surviving.id,
      });
    } finally {
      await passivePage.close();
    }
  });

  test("opening an archived agent navigates without unarchiving it", async ({ page }) => {
    const archived = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `unarchive-archived-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `unarchive-control-${randomUUID().slice(0, 8)}`,
    });

    await resetSeededPageState(page);
    await openWorkspaceWithAgents(page, [archived, surviving]);
    await archiveAgentFromDaemon(client, archived.id);
    const archivedAt = await fetchAgentArchivedAt(client, archived.id);
    expect(archivedAt).not.toBeNull();

    await openArchivedAgent(page, { agentId: archived.id });

    await expectAgentTabActive(page, archived.id);
    expect(await fetchAgentArchivedAt(client, archived.id)).toBe(archivedAt);

    await expectAppRoute(
      page,
      `${buildHostWorkspaceRoute(getServerId(), archived.workspaceId)}?agent=${archived.id}`,
      { timeout: 30_000 },
    );
  });

  test("closing a read-only archived preview tab fires no archive RPC and shows no Undo toast", async ({
    page,
  }) => {
    const gate = await installDaemonWebSocketGate(page);
    const archived = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `preview-archived-${randomUUID().slice(0, 8)}`,
    });
    const surviving = await createIdleAgent(client, {
      cwd: tempRepo.path,
      workspaceId,
      title: `preview-control-${randomUUID().slice(0, 8)}`,
    });

    await resetSeededPageState(page);
    await openWorkspaceWithAgents(page, [archived, surviving]);
    await archiveAgentFromDaemon(client, archived.id);
    await openArchivedAgent(page, { agentId: archived.id });
    await expect(page.getByTestId("agent-archived-callout")).toBeVisible({ timeout: 15_000 });

    const archiveBefore = gate.getClientRequestCount("archive_agent_request");
    const closeItemsBefore = gate.getClientRequestCount("close_items_request");

    await closeActiveAgentWithShortcut(page, archived.id);
    await expectWorkspaceTabHidden(page, archived.id);
    await expect(page.getByText("Agent archived", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);

    const settleDeadline = Date.now() + 400;
    await expect.poll(() => Date.now()).toBeGreaterThanOrEqual(settleDeadline);
    expect(gate.getClientRequestCount("archive_agent_request")).toBe(archiveBefore);
    expect(gate.getClientRequestCount("close_items_request")).toBe(closeItemsBefore);
  });
});

test.describe("Subagent tab close policy", () => {
  test("closing a cross-workspace sub-agent tab archives it, removes it from parent track, and stays closed after reload (#10927)", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "subagent-cross-ws-" });
    try {
      const { parent, child } = await seedParentWithCrossWorkspaceSubagent(workspace, {
        parentTitle: "Cross WS Parent",
        childTitle: "Cross WS Child",
      });
      const survivingSibling = await seedSubagent(workspace, {
        parentId: parent.id,
        title: "Surviving Same WS Subagent",
      });
      const keepSibling = await createMockIdleAgent(workspace.client, {
        cwd: workspace.repoPath,
        workspaceId: child.workspaceId,
        title: "Cross WS Sibling",
      });

      await openWorkspaceWithAgents(page, [
        keepSibling,
        {
          id: child.id,
          title: "Cross WS Child",
          cwd: workspace.repoPath,
          workspaceId: child.workspaceId,
        },
      ]);

      page.once("dialog", (dialog) => void dialog.accept());
      await selectWorkspaceAgentTab(page, child.id);
      await closeActiveAgentWithShortcut(page, child.id);

      await expect(page.getByText("Agent archived", { exact: true })).toBeVisible({
        timeout: 10_000,
      });
      await expect
        .poll(() => fetchAgentArchivedAt(workspace.client, child.id), { timeout: 15_000 })
        .not.toBeNull();

      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: parent.id });
      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, survivingSibling.id);
      await expectSubagentRowGone(page, child.id);

      await reloadWorkspace(page, child.workspaceId);
      await expectWorkspaceTabVisible(page, keepSibling.id);
      await expect(page.getByTestId(`workspace-tab-agent_${child.id}`)).toHaveCount(0);
    } finally {
      await workspace.cleanup();
    }
  });

  test("closing a same-workspace sub-agent tab completes immediately without waiting on update_agent_request", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "subagent-same-ws-" });
    try {
      const gate = await installDaemonWebSocketGate(page);
      const { parent, child } = await seedParentWithSubagent(workspace, {
        parentTitle: "Same WS Parent",
        childTitle: "Same WS Child",
      });

      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: parent.id });
      await openSubagentsTrack(page);
      await page.getByTestId(`subagents-track-row-${child.id}`).click();
      await expectWorkspaceTabVisible(page, child.id);
      await expect
        .poll(() => gate.getClientRequestCount("update_agent_request"))
        .toBeGreaterThanOrEqual(1);

      gate.holdNextClientRequest("update_agent_request");
      await selectWorkspaceAgentTab(page, child.id);
      await closeActiveAgentWithShortcut(page, child.id);

      // Tab closes immediately even while update_agent_request is still held on the wire.
      await expectWorkspaceTabHidden(page, child.id);
      await gate.waitForHeldClientRequest();
      expect(gate.getClientRequestCount("archive_agent_request")).toBe(0);
      await expect(page.getByText("Agent archived", { exact: true })).toHaveCount(0);

      gate.releaseHeldClientRequest();
      expect(await fetchAgentArchivedAt(workspace.client, child.id)).toBeNull();
    } finally {
      await workspace.cleanup();
    }
  });
});
