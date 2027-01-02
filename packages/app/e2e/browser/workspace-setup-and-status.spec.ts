import { existsSync } from "node:fs";
import { daemonTest, expect, test, type Page } from "../support/fixtures";
import {
  expectChatHistoryAttachment,
  forkMostRecentAssistantTurnToNewTab,
} from "../support/helpers/assistant-fork";
import { seedLeadAwaitingWorkers } from "../support/helpers/awaiting-agents";
import { submitMessage } from "../support/helpers/composer";
import { expectComposerVisible } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { expectExplorerEntryVisible, openFileExplorer } from "../support/helpers/file-explorer";
import {
  addHeartbeat,
  deleteHeartbeat,
  pauseHeartbeat,
  resumeHeartbeat,
  workspaceHeartbeatCount,
} from "../support/helpers/heartbeats";
import { clickNewChat, clickNewTerminal } from "../support/helpers/launcher";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  closeSidebarDisplayPreferences,
  openSidebarDisplayPage,
  selectSidebarStatusGrouping,
  workspaceRowTestId,
} from "../support/helpers/sidebar";
import { seedParentWithSubagent, seedSubagent } from "../support/helpers/subagents";
import {
  expectTerminalSurfaceVisible,
  waitForTerminalAttached,
} from "../support/helpers/terminal-perf";
import { createTempGitRepo } from "../support/helpers/workspace";
import {
  closeWorkspaceScriptsMenu,
  connectWorkspaceSetupClient,
  createWorkspaceThroughDaemon,
  expectSetupPanel,
  findWorktreeWorkspaceForProject,
  leaveWorkspaceViaSchedules,
  navigateToWorkspaceViaSidebar,
  observeSetupPanelTraffic,
  openHomeWithProject,
  openWorkspaceScriptsMenu,
  seedProjectForWorkspaceSetup,
  setupCommandOutput,
  startWorkspaceScriptFromMenu,
  waitForWorkspaceSetupProgress,
} from "../support/helpers/workspace-setup";
import {
  clickFirstTerminalTab,
  closeSetupTab,
  expectFailedSetupTabSeededInMainPane,
  expectFirstTerminalTabContains,
  expectNoTerminalTabs,
  expectSetupTabNotSeeded,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";

const BACKGROUND_COMMAND_MS = 20_000;

interface WorkspaceScriptStarter {
  startWorkspaceScript(
    workspaceId: string,
    scriptName: string,
  ): Promise<{
    workspaceId: string;
    scriptName: string;
    terminalId: string | null;
    error: string | null;
  }>;
}

function workspaceRow(page: Page, workspaceId: string) {
  return page.getByTestId(workspaceRowTestId(workspaceId));
}

function rowInStatusGroup(page: Page, bucket: string, workspaceId: string) {
  return page
    .getByTestId(`sidebar-status-group-rows-${bucket}`)
    .getByTestId(workspaceRowTestId(workspaceId));
}

function waitingCount(page: Page, workspaceId: string) {
  return page.getByTestId(`sidebar-workspace-waiting-count-${getServerId()}:${workspaceId}`);
}

async function toggleSidebarShowOption(
  page: Page,
  option: "Waiting count" | "Heartbeats",
): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-show");
  await page.getByRole("menuitem", { name: option, exact: true }).click();
  await closeSidebarDisplayPreferences(page);
}

async function seedBackgroundShellAgent(
  title: string,
  commandMs = BACKGROUND_COMMAND_MS,
): Promise<MockAgentWorkspace> {
  return await seedMockAgentWorkspace({
    repoPrefix: "waiting-status-",
    title,
    initialPrompt: `Please start a background shell command for ${commandMs}ms.`,
  });
}

async function seedFinishedAgent(repoPrefix: string, title: string): Promise<MockAgentWorkspace> {
  const subject = await seedMockAgentWorkspace({
    repoPrefix,
    title,
    initialPrompt: "Finish this turn.",
  });
  await subject.client.waitForFinish(subject.agentId, 20_000);
  await subject.client.clearWorkspaceAttention(subject.workspaceId);
  return subject;
}

async function findSiblingAgentId(workspace: MockAgentWorkspace): Promise<string> {
  const agents = await workspace.client.fetchAgents();
  return (
    agents.entries.find(
      ({ agent }) => agent.workspaceId === workspace.workspaceId && agent.id !== workspace.agentId,
    )?.agent.id ?? ""
  );
}

test.describe("Workspace setup runtime and streaming", () => {
  test("opens a new worktree and starts its first terminal there", async ({ page }) => {
    test.setTimeout(90_000);

    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("workspace-setup-terminal-");

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);

      const workspace = await test.step("creates a worktree in its own directory", async () => {
        const result = await client.createPaseoWorktree({
          cwd: repo.path,
          worktreeSlug: `setup-terminal-${Date.now()}`,
        });
        if (!result.workspace || result.error) {
          throw new Error(result.error ?? "Failed to create workspace");
        }

        const listedWorkspace = await findWorktreeWorkspaceForProject(client, repo.path);
        expect(listedWorkspace.workspaceDirectory).toBe(result.workspace.workspaceDirectory);
        expect(listedWorkspace.workspaceDirectory).not.toBe(repo.path);
        expect(existsSync(listedWorkspace.workspaceDirectory)).toBe(true);
        return result.workspace;
      });

      await test.step("opens the worktree from the sidebar", async () => {
        await openHomeWithProject(page, repo.path);
        await navigateToWorkspaceViaSidebar(page, workspace.id);
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
      });

      const countWorktreeTerminals = async () =>
        (await client.listTerminals(workspace.workspaceDirectory)).terminals.length;
      await test.step("registers the first terminal under the worktree directory", async () => {
        await clickNewTerminal(page);
        await expectTerminalSurfaceVisible(page);

        await expect.poll(countWorktreeTerminals, { timeout: 30_000 }).toBeGreaterThan(0);
        expect((await client.listTerminals(repo.path)).terminals.length).toBe(0);
      });
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  test("does not seed the setup tab while workspace setup is running", async ({ page }) => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-open-", {
      paseoConfig: {
        worktree: {
          setup: [
            "sh -c 'echo starting setup; for i in $(seq 1 30); do echo tick $i; sleep 1; done; echo setup complete'",
          ],
        },
      },
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const workspace = await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: `setup-open-${Date.now()}`,
      });
      await openHomeWithProject(page, repo.path);
      await navigateToWorkspaceViaSidebar(page, workspace.id);

      await expectSetupTabNotSeeded(page, workspace.id);
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  test("runs setup, toggles setup panel subscription across tabs, and leaves the workspace usable", async ({
    page,
  }) => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-ui-flow-", {
      paseoConfig: {
        worktree: {
          setup: ["sh -c 'echo starting setup; echo setup complete'"],
        },
      },
      files: [{ path: "src/index.ts", content: "export const ready = true;\n" }],
    });
    const traffic = observeSetupPanelTraffic(page);

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const completed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "completed" &&
          setupCommandOutput(payload.detail).includes("setup complete"),
      );
      const workspace = await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: `setup-ui-flow-${Date.now()}`,
      });
      await completed;

      await openHomeWithProject(page, repo.path);
      await navigateToWorkspaceViaSidebar(page, workspace.id);

      await test.step("does not seed setup tab or request setup output until opened", async () => {
        await expectSetupTabNotSeeded(page, workspace.id);
        await traffic.expectNoDemand();
      });

      await test.step("subscribes when the setup panel opens, releases behind a chat tab, and resubscribes when shown", async () => {
        await expectSetupPanel(page);
        await traffic.expectSubscribed(workspace.id, 1);
        await expect(page.getByTestId("workspace-setup-log").first()).toContainText(
          "setup complete",
        );

        await waitForWorkspaceTabsVisible(page);
        await clickNewChat(page);
        await expectComposerVisible(page, { timeout: 30_000 });
        await traffic.expectReleased(0);

        await expectSetupPanel(page);
        await traffic.expectSubscribed(workspace.id, 2);
        await closeSetupTab(page, workspace.id);
        await traffic.expectReleased(1);
      });

      await test.step("workspace files remain browsable after closing setup", async () => {
        await openFileExplorer(page);
        await expectExplorerEntryVisible(page, "README.md");
        await expectExplorerEntryVisible(page, "src");
      });
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  daemonTest("streams running and completed setup snapshots for a successful setup", async () => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-success-", {
      paseoConfig: {
        worktree: {
          setup: ["sh -c 'echo starting setup; sleep 2; echo setup complete'"],
        },
      },
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const initialRunning = waitForWorkspaceSetupProgress(
        client,
        (payload) => payload.status === "running" && payload.detail.commands.length === 0,
      );
      const runningWithOutput = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "running" &&
          setupCommandOutput(payload.detail).includes("starting setup"),
      );
      const completed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "completed" &&
          setupCommandOutput(payload.detail).includes("setup complete"),
      );

      await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: "workspace-setup-success",
      });

      const initialPayload = await initialRunning;
      const runningPayload = await runningWithOutput;
      const completedPayload = await completed;

      expect(initialPayload.detail.log).toBe("");
      expect(setupCommandOutput(runningPayload.detail)).toContain("starting setup");
      expect(setupCommandOutput(completedPayload.detail)).toContain("setup complete");
      expect(completedPayload.error).toBeNull();
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  test("seeds a failed setup tab once in the main pane", async ({ page }) => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-failure-", {
      paseoConfig: {
        worktree: {
          setup: ["sh -c 'echo starting setup; sleep 2; echo setup failed 1>&2; exit 1'"],
        },
      },
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const failed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "failed" &&
          setupCommandOutput(payload.detail).includes("setup failed"),
      );

      const workspace = await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: "workspace-setup-failure",
      });

      const failedPayload = await failed;
      expect(setupCommandOutput(failedPayload.detail)).toContain("starting setup");
      expect(setupCommandOutput(failedPayload.detail)).toContain("setup failed");
      expect(failedPayload.error).toMatch(/failed/i);

      await openHomeWithProject(page, repo.path);
      await navigateToWorkspaceViaSidebar(page, workspace.id);
      await waitForWorkspaceTabsVisible(page);
      await expectFailedSetupTabSeededInMainPane(page, workspace.id);

      await closeSetupTab(page, workspace.id);
      await leaveWorkspaceViaSchedules(page);
      await navigateToWorkspaceViaSidebar(page, workspace.id);
      await expectSetupTabNotSeeded(page, workspace.id);
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  test("keeps a workspace usable when its setup config cannot be parsed", async ({ page }) => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-invalid-config-", {
      files: [{ path: "paseo.json", content: "{ invalid json\n" }],
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const failed = waitForWorkspaceSetupProgress(
        client,
        (payload) => payload.status === "failed",
      );
      const workspace = await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: "workspace-setup-invalid-config",
      });
      const failedPayload = await failed;
      expect(failedPayload.error).toContain("Failed to parse paseo.json");
      expect(failedPayload.detail.commands).toEqual([]);

      await openHomeWithProject(page, repo.path);
      await navigateToWorkspaceViaSidebar(page, workspace.id);
      await expectFailedSetupTabSeededInMainPane(page, workspace.id);
      await expect(page.getByText(/Failed to parse paseo\.json at/)).toBeVisible();
      await closeSetupTab(page, workspace.id);
      await clickNewChat(page);
      await expectComposerVisible(page);
      await openFileExplorer(page);
      await expectExplorerEntryVisible(page, "paseo.json");
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  daemonTest("emits a completed empty snapshot when no setup commands exist", async () => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-none-");

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const completed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "completed" &&
          payload.detail.commands.length === 0 &&
          payload.detail.log === "",
      );

      await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: "workspace-setup-none",
      });

      const completedPayload = await completed;
      expect(completedPayload.error).toBeNull();
      expect(completedPayload.detail.commands).toEqual([]);
      expect(completedPayload.detail.log).toBe("");
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  test("launches script terminals from the workspace scripts menu", async ({ page }) => {
    test.setTimeout(90_000);
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-svc-ui-", {
      paseoConfig: {
        worktree: {
          setup: ["sh -c 'echo bootstrapping; sleep 1; echo setup complete'"],
        },
        scripts: {
          web: {
            type: "service",
            command:
              "node -e \"const http = require('http'); const s = http.createServer((q,r) => r.end('ok')); s.listen(process.env.PORT || 3000, () => console.log('listening on ' + s.address().port))\"",
          },
        },
      },
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);

      const completed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "completed" &&
          setupCommandOutput(payload.detail).includes("setup complete"),
      );
      const workspace = await createWorkspaceThroughDaemon(client, {
        cwd: repo.path,
        worktreeSlug: `setup-svc-${Date.now()}`,
      });
      await completed;

      await openHomeWithProject(page, repo.path);
      await navigateToWorkspaceViaSidebar(page, workspace.id);

      await waitForWorkspaceTabsVisible(page);
      await expectNoTerminalTabs(page);
      await openWorkspaceScriptsMenu(page);
      await startWorkspaceScriptFromMenu(page, "web");
      await expect(page.getByTestId("workspace-scripts-menu")).toContainText("localhost:", {
        timeout: 15_000,
      });
      await closeWorkspaceScriptsMenu(page);
      await clickFirstTerminalTab(page);
      await expectTerminalSurfaceVisible(page, { timeout: 10_000 });
      await waitForTerminalAttached(page);
      await expectFirstTerminalTabContains(page, "web");
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });

  daemonTest("launches workspace scripts through an explicit daemon request", async () => {
    const client = await connectWorkspaceSetupClient();
    const repo = await createTempGitRepo("setup-scripts-", {
      paseoConfig: {
        worktree: {
          setup: ["sh -c 'echo bootstrapping; sleep 1; echo setup complete'"],
        },
        scripts: {
          editor: {
            command: "node -e \"console.log('editor ready'); setInterval(() => {}, 1000)\"",
          },
        },
      },
    });

    try {
      await seedProjectForWorkspaceSetup(client, repo.path);
      const completed = waitForWorkspaceSetupProgress(
        client,
        (payload) =>
          payload.status === "completed" &&
          setupCommandOutput(payload.detail).includes("setup complete"),
      );

      const result = await client.createPaseoWorktree({
        cwd: repo.path,
        worktreeSlug: "workspace-setup-scripts",
      });
      if (!result.workspace) {
        throw new Error(result.error ?? "Failed to create workspace");
      }
      const workspaceDir = result.workspace.workspaceDirectory;
      const workspaceId = result.workspace.id;

      await completed;

      const scriptClient = client as typeof client & WorkspaceScriptStarter;
      const startResult = await scriptClient.startWorkspaceScript(workspaceId, "editor");
      expect(startResult).toMatchObject({
        workspaceId,
        scriptName: "editor",
        terminalId: expect.any(String),
        error: null,
      });

      const findEditorTerminal = (terminal: { name: string }) => terminal.name === "editor";
      await expect
        .poll(async () => {
          const terminals = await client.listTerminals(workspaceDir);
          return terminals.terminals.find(findEditorTerminal) ?? null;
        })
        .toMatchObject({
          id: expect.any(String),
          name: "editor",
        });
    } finally {
      await client.close();
      await repo.cleanup();
    }
  });
});

test.describe("Workspace delayed status", () => {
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
    const row = workspaceRow(page, workspace.workspaceId);
    try {
      await workspace.client.waitForFinish(workspace.agentId, 45_000);
      await workspace.client.clearWorkspaceAttention(workspace.workspaceId);
      await openAgentRoute(page, workspace);
      await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible({
        timeout: 15_000,
      });

      await forkMostRecentAssistantTurnToNewTab(page);
      await expectChatHistoryAttachment(page);
      await submitMessage(page, "Please hold a running shell tool call for 90000ms.");
      let forkId = "";
      await expect
        .poll(
          async () => {
            forkId = await findSiblingAgentId(workspace);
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
      await expect(row.getByTestId("workspace-status-indicator-done")).toBeVisible({
        timeout: 15_000,
      });

      gate.setServerMessageSuppressed("workspace_update", true);
      await workspace.client.sendAgentMessage(workspace.agentId, "Emit synthetic plan approval.");
      const parked = await workspace.client.waitForFinish(workspace.agentId, 20_000);
      expect(parked.status).toBe("permission");
      await expect(
        page
          .getByTestId(`workspace-tab-agent_${workspace.agentId}`)
          .locator('[data-status-bucket="needs_input"]'),
      ).toBeVisible({ timeout: 15_000 });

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
      await expect(
        page.getByTestId(`workspace-tab-agent_${forkId}`).locator('[data-status-bucket="running"]'),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page
          .getByTestId(`workspace-tab-agent_${workspace.agentId}`)
          .locator('[data-status-bucket="needs_input"]'),
      ).toBeVisible({ timeout: 15_000 });
      await expect(row.getByTestId("workspace-status-indicator-needs_input")).toBeVisible({
        timeout: 15_000,
      });

      await gate.waitForHeldServerMessage("workspace_update");
    } finally {
      gate.restore();
      await workspace.cleanup();
    }
  });
});

test.describe("Waiting on background work", () => {
  test.describe.configure({ timeout: 120_000 });

  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("the agent's tab shows waiting, not running, once its turn has ended", async ({ page }) => {
    const subject = await seedBackgroundShellAgent("Tab subject", 90_000);
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });

    await expect(page.getByLabel("Agent waiting").first()).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel("Agent running")).toHaveCount(0);
    const pill = page.getByTestId("background-work");
    await expect(pill.getByTestId("status-waiting-ring")).toBeVisible();
    await expect(pill.getByTestId("status-ring")).toHaveCount(0);
  });

  test("the row shows the waiting mark, then the unread dot when the command ends", async ({
    page,
  }) => {
    const other = await seedFinishedAgent("waiting-status-other-", "Other agent");
    seeded.push(other);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    // The command's timer starts when the agent is seeded, so seed it once the app is open.
    const subject = await seedBackgroundShellAgent("Row subject");
    seeded.push(subject);
    const row = workspaceRow(page, subject.workspaceId);

    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
      timeout: 30_000,
    });
    await expect(row.getByTestId("workspace-status-indicator-attention")).toBeVisible({
      timeout: BACKGROUND_COMMAND_MS + 15_000,
    });
  });

  test("status grouping files the row under Waiting, then under Ready to review", async ({
    page,
  }) => {
    const other = await seedFinishedAgent("waiting-status-other-", "Other agent");
    seeded.push(other);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });
    await selectSidebarStatusGrouping(page);

    const subject = await seedBackgroundShellAgent("Grouped subject");
    seeded.push(subject);

    await expect(rowInStatusGroup(page, "waiting", subject.workspaceId)).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("sidebar-status-group-waiting")).toContainText("Waiting");
    await expect(rowInStatusGroup(page, "running", subject.workspaceId)).toHaveCount(0);

    await expect(rowInStatusGroup(page, "attention", subject.workspaceId)).toBeVisible({
      timeout: BACKGROUND_COMMAND_MS + 15_000,
    });
    await expect(rowInStatusGroup(page, "waiting", subject.workspaceId)).toHaveCount(0);
  });

  test("the row counts the background work and follows the Waiting count toggle", async ({
    page,
  }) => {
    const other = await seedFinishedAgent("waiting-status-other-", "Other agent");
    seeded.push(other);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    const subject = await seedBackgroundShellAgent("Counted subject", 90_000);
    seeded.push(subject);
    const row = workspaceRow(page, subject.workspaceId);
    const count = waitingCount(page, subject.workspaceId);

    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
      timeout: 30_000,
    });
    await expect(count).toHaveText("1");
    await expect(count.getByTestId("status-waiting-ring")).toBeVisible();

    await toggleSidebarShowOption(page, "Waiting count");
    await expect(count).toHaveCount(0);
    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible();

    await toggleSidebarShowOption(page, "Waiting count");
    await expect(count).toHaveText("1");
  });

  test("a lead waiting on agents in other workspaces shows waiting and a count that drops as each reports", async ({
    page,
  }) => {
    const fleet = await seedLeadAwaitingWorkers(3);
    try {
      await openAgentRoute(page, {
        workspaceId: fleet.lead.workspaceId,
        agentId: fleet.lead.agentId,
      });
      const row = workspaceRow(page, fleet.lead.workspaceId);
      const count = waitingCount(page, fleet.lead.workspaceId);

      await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
        timeout: 30_000,
      });
      await expect(count).toHaveText("3");

      await fleet.workers[0]?.finish();
      await expect(count).toHaveText("2", { timeout: 30_000 });
      await fleet.workers[1]?.finish();
      await expect(count).toHaveText("1", { timeout: 30_000 });
      await fleet.workers[2]?.finish();
      await expect(count).toHaveCount(0, { timeout: 30_000 });
      await expect(row.getByTestId("workspace-status-indicator-waiting")).toHaveCount(0);
    } finally {
      await fleet.cleanup();
    }
  });

  test("the subagent pill counts a child that only waits on background work as waiting", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "waiting-status-pill-" });
    try {
      const agents = await seedParentWithSubagent(workspace, {
        parentTitle: "Pill parent",
        childTitle: "Working child",
      });
      const waitingChild = await seedSubagent(workspace, {
        parentId: agents.parent.id,
        title: "Waiting child",
      });
      await workspace.client.sendAgentMessage(
        agents.child.id,
        "Please hold a running shell tool call for 90000ms.",
      );
      await workspace.client.sendAgentMessage(
        waitingChild.id,
        "Please start a background shell command for 90000ms.",
      );
      await openAgentRoute(page, { workspaceId: agents.workspaceId, agentId: agents.parent.id });

      const pill = page.getByTestId("subagents-track-header");
      await expect(pill).toContainText("1 working", { timeout: 30_000 });
      await expect(pill).toContainText("1 waiting");
      await expect(pill.getByTestId("status-waiting-ring")).toHaveCount(1);
    } finally {
      await workspace.cleanup();
    }
  });
});

async function readWaitingOn(
  client: MockAgentWorkspace["client"],
  agentId: string,
): Promise<number> {
  const result = await client.fetchAgent({ agentId });
  const waitingOn = (result?.agent as { waitingOn?: number } | undefined)?.waitingOn;
  return typeof waitingOn === "number" ? waitingOn : 0;
}

test.describe("Waiting on provider subagents", () => {
  test.describe.configure({ timeout: 120_000 });
  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("the agent's tab shows waiting, not the finished dot, while a provider subagent runs", async ({
    page,
  }) => {
    const subject = await seedMockAgentWorkspace({
      repoPrefix: "provider-waiting-tab-",
      title: "Provider child parent",
      initialPrompt: "Please start a provider subagent for 90000ms.",
    });
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    const tab = page.getByTestId(`workspace-tab-agent_${subject.agentId}`).first();
    await expect(tab.getByLabel("Agent waiting")).toBeVisible({ timeout: 30_000 });
  });

  test("the tab leaves the waiting mark and the row shows the unread dot once the provider subagent ends", async ({
    page,
  }) => {
    const other = await seedMockAgentWorkspace({
      repoPrefix: "provider-waiting-other-",
      title: "Other agent",
      initialPrompt: "Finish this turn.",
    });
    seeded.push(other);
    await other.client.waitForFinish(other.agentId, 20_000);
    await other.client.clearWorkspaceAttention(other.workspaceId);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    // Stay here. The subject's turn ends as soon as the provider subagent
    // starts, and that finish marks the workspace unread. Opening the subject
    // clears the unread, and the subagent's own end does not mark it again.
    // The row is not a clock: while the subagent runs the workspace bucket is
    // running, which outranks waiting, so the waiting mark never shows.
    // waitingOn on the daemon client does count that subagent.
    const subject = await seedMockAgentWorkspace({
      repoPrefix: "provider-waiting-end-",
      title: "Provider child parent",
      initialPrompt: `Please start a provider subagent for ${BACKGROUND_COMMAND_MS}ms.`,
    });
    seeded.push(subject);
    await expect
      .poll(async () => readWaitingOn(subject.client, subject.agentId), {
        timeout: 30_000,
        intervals: [250],
        message:
          "a running provider subagent must raise waitingOn; 0 means the row is the finished unread dot",
      })
      .toBeGreaterThan(0);
    await expect
      .poll(async () => readWaitingOn(subject.client, subject.agentId), {
        timeout: BACKGROUND_COMMAND_MS + 15_000,
        intervals: [250],
        message: "waitingOn must return to 0 once the provider subagent ends",
      })
      .toBe(0);

    const row = workspaceRow(page, subject.workspaceId);
    await expect(row.getByTestId("workspace-status-indicator-attention")).toBeVisible({
      timeout: 15_000,
    });
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    const tab = page.getByTestId(`workspace-tab-agent_${subject.agentId}`).first();
    await expect(tab.getByLabel("Agent waiting")).toHaveCount(0);
  });
});

test.describe("Heartbeats on the workspace row", () => {
  test.describe.configure({ timeout: 120_000 });

  const seeded: MockAgentWorkspace[] = [];

  test.afterEach(async () => {
    for (const workspace of seeded.splice(0)) await workspace.cleanup();
  });

  test("a done row counts its heartbeats as they change, follows the Heartbeats toggle, and stays done", async ({
    page,
  }) => {
    const subject = await seedFinishedAgent("heartbeat-count-", "Heartbeat subject");
    seeded.push(subject);
    await openAgentRoute(page, { workspaceId: subject.workspaceId, agentId: subject.agentId });
    await selectSidebarStatusGrouping(page);

    const row = workspaceRow(page, subject.workspaceId);
    const count = workspaceHeartbeatCount(page, subject.workspaceId);
    await expect(rowInStatusGroup(page, "done", subject.workspaceId)).toBeVisible();
    await expect(count).toHaveCount(0);

    const first = await addHeartbeat(subject, "Check CI");
    await expect(count).toHaveText("1");
    await expect(count).toHaveAccessibleName("1 heartbeat");
    const second = await addHeartbeat(subject, "Check reviews");
    await expect(count).toHaveText("2");
    await expect(count).toHaveAccessibleName("2 heartbeats");

    await expect(rowInStatusGroup(page, "done", subject.workspaceId)).toBeVisible();
    await expect(row.getByTestId("workspace-status-indicator-waiting")).toHaveCount(0);
    await expect(waitingCount(page, subject.workspaceId)).toHaveCount(0);

    await test.step("the Heartbeats item in the Show menu hides and shows the count", async () => {
      await toggleSidebarShowOption(page, "Heartbeats");
      await expect(count).toHaveCount(0);

      await toggleSidebarShowOption(page, "Heartbeats");
      await expect(count).toHaveText("2");
    });

    await test.step("pausing, resuming, and deleting updates the count back to zero", async () => {
      await pauseHeartbeat(subject, first);
      await expect(count).toHaveText("1");
      await resumeHeartbeat(subject, first);
      await expect(count).toHaveText("2");
      await deleteHeartbeat(subject, first);
      await deleteHeartbeat(subject, second);
      await expect(count).toHaveCount(0);
    });
  });

  test("a heartbeat sits beside the waiting count without adding to it", async ({ page }) => {
    const other = await seedFinishedAgent("heartbeat-count-", "Other agent");
    seeded.push(other);
    await openAgentRoute(page, { workspaceId: other.workspaceId, agentId: other.agentId });

    const subject = await seedMockAgentWorkspace({
      repoPrefix: "heartbeat-waiting-",
      title: "Waiting subject",
      initialPrompt: "Please start a background shell command for 90000ms.",
    });
    seeded.push(subject);
    await addHeartbeat(subject, "Check CI");

    const row = workspaceRow(page, subject.workspaceId);
    await expect(row.getByTestId("workspace-status-indicator-waiting")).toBeVisible({
      timeout: 30_000,
    });
    await expect(waitingCount(page, subject.workspaceId)).toHaveText("1");
    await expect(workspaceHeartbeatCount(page, subject.workspaceId)).toHaveText("1");
  });
});
