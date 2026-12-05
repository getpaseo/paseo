import type { Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { expect, test as base } from "../support/fixtures";
import { awaitAssistantMessage } from "../support/helpers/agent-stream";
import {
  expectChatHistoryAttachment,
  expectInFlightForkAvailable,
  expectLiveAssistantText,
  forkInFlightTurnToNewTab,
  forkMostRecentAssistantTurnToNewTab,
  forkMostRecentAssistantTurnToNewWorkspace,
  observeForkAttachment,
} from "../support/helpers/assistant-fork";
import { expectComposerVisible, submitMessage } from "../support/helpers/composer";
import { daemonWsRoutePattern, getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentOptions,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { seedSavedSettingsHosts } from "../support/helpers/settings";
import {
  expectPickerSelected,
  openStartingRefPicker,
  startingRefRow,
  selectWorkspaceIsolation,
  submitNewWorkspaceEmpty,
} from "../support/helpers/new-workspace";
import {
  createTempGitRepo,
  commitLocalOnly,
  readWorktreeBranchInfo,
} from "../support/helpers/workspace";

const test = base.extend<{
  seedForkWorkspace: (options: MockAgentOptions) => Promise<MockAgentWorkspace>;
}>({
  seedForkWorkspace: async ({ browserName: _browserName }, provide) => {
    const sessions: MockAgentWorkspace[] = [];
    await provide(async (options) => {
      const session = await seedMockAgentWorkspace(options);
      sessions.push(session);
      return session;
    });
    await Promise.allSettled(sessions.map((session) => session.cleanup()));
  },
});

test.describe("Assistant fork menu", () => {
  test.describe.configure({ timeout: 180_000 });

  test("forks a failed assistant turn that has no provider message id", async ({
    page,
    seedForkWorkspace,
  }) => {
    const session = await seedForkWorkspace({
      repoPrefix: "assistant-fork-failed-turn-",
      title: "Assistant fork failed turn",
      model: "ten-second-stream",
    });

    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await submitMessage(page, "Emit a synthetic turn failure.");
    await expect(page.getByText("[System Error] Requested mock provider failure")).toBeVisible({
      timeout: 30_000,
    });

    await forkMostRecentAssistantTurnToNewTab(page);
    await expectChatHistoryAttachment(page);
  });

  test("forks a streaming assistant turn without interrupting it", async ({
    page,
    seedForkWorkspace,
  }) => {
    const visibleBeforeFork = "where the auto-scroll logic actually lives";
    const visibleAfterFork = "the first useful step is to read the relevant files";
    const sourceAgentTitle = "Assistant fork in flight";
    const forkAttachment = observeForkAttachment(page);

    const session = await seedForkWorkspace({
      repoPrefix: "assistant-fork-in-flight-",
      title: sourceAgentTitle,
      model: "thirty-minute-stream",
    });

    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await submitMessage(page, "Walk me through the scroll anchor behavior.");

    await expectInFlightForkAvailable(page);
    await expectLiveAssistantText(page, visibleBeforeFork);

    await forkInFlightTurnToNewTab(page);
    await expectChatHistoryAttachment(page);
    expect(await forkAttachment.waitForText()).toContain(visibleBeforeFork);
    await expect(page.getByRole("button", { name: "Menu backdrop", exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: sourceAgentTitle }).click();
    await expectLiveAssistantText(page, visibleAfterFork);
  });

  test("focuses a forked assistant turn in a new workspace draft tab", async ({
    page,
    seedForkWorkspace,
  }) => {
    const session = await seedForkWorkspace({
      repoPrefix: "assistant-fork-focused-tab-",
      title: "Assistant fork focused tab",
      initialPrompt: "emit 1 coalesced agent stream updates for initial assistant fork turn.",
      model: "ten-second-stream",
    });

    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await awaitAssistantMessage(page);
    await session.client.waitForFinish(session.agentId, 45_000);

    await submitMessage(page, "emit 1 coalesced agent stream updates while this tab is visible.");
    await session.client.waitForFinish(session.agentId, 45_000);
    await awaitAssistantMessage(page);

    const agentTab = page.getByTestId(`workspace-tab-agent_${session.agentId}`);
    await expect(agentTab).toHaveAttribute("aria-selected", "true");

    await forkMostRecentAssistantTurnToNewTab(page);

    const selectedTab = page
      .getByTestId("workspace-tabs-row")
      .getByRole("button")
      .and(page.locator('[aria-selected="true"]'));
    await expect(selectedTab).toHaveAttribute("data-testid", /^workspace-tab-draft_/, {
      timeout: 30_000,
    });
    await expect(agentTab).toHaveAttribute("aria-selected", "false");
    await expectChatHistoryAttachment(page);
  });

  test("keeps the fork attachment after submitting an existing-workspace draft tab", async ({
    page,
    seedForkWorkspace,
  }) => {
    const session = await seedForkWorkspace({
      repoPrefix: "assistant-fork-tab-submit-",
      title: "Assistant fork tab submit",
      initialPrompt: "emit 1 coalesced agent stream updates for assistant fork tab submit.",
      model: "ten-second-stream",
    });

    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await awaitAssistantMessage(page);
    await session.client.waitForFinish(session.agentId, 45_000);

    await forkMostRecentAssistantTurnToNewTab(page);
    await expectChatHistoryAttachment(page);

    await submitMessage(page, "");

    const userMessage = page.getByTestId("user-message").filter({ hasText: "Chat history" }).last();
    await expect(userMessage).toBeVisible({ timeout: 30_000 });
    await expect(userMessage).not.toContainText("Source agent:");
  });

  test("forks an assistant turn into New Workspace and keeps the attachment across host changes", async ({
    page,
    seedForkWorkspace,
  }) => {
    await seedSavedSettingsHosts(page, [
      {
        serverId: getServerId(),
        label: "localhost",
        endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
      },
      {
        serverId: "secondary-assistant-fork-host",
        label: "Secondary host",
        // The host does not need to be reachable; this pins that the draft-scoped
        // attachment survives changing the selected target host.
        endpoint: "127.0.0.1:9",
      },
    ]);

    const session = await seedForkWorkspace({
      repoPrefix: "assistant-fork-workspace-",
      title: "Assistant fork workspace",
      initialPrompt: "emit 1 coalesced agent stream updates for assistant fork new workspace.",
      model: "ten-second-stream",
    });

    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await awaitAssistantMessage(page);
    await session.client.waitForFinish(session.agentId, 45_000);

    await forkMostRecentAssistantTurnToNewWorkspace(page);

    await expect(page).toHaveURL(/\/new\?.*draftId=/, { timeout: 30_000 });
    await expectChatHistoryAttachment(page);

    await page.getByTestId("host-picker-trigger").click();
    await page
      .getByTestId("new-workspace-host-picker-option-secondary-assistant-fork-host")
      .click();
    await expectChatHistoryAttachment(page);
  });

  test("requires an explicit starting ref when forking a detached source", async ({
    page,
    seedForkWorkspace,
  }) => {
    const session = await seedForkWorkspace({
      repoPrefix: "assistant-fork-detached-",
      repo: { withRemote: true },
      title: "Assistant fork submit",
      initialPrompt: "emit 1 coalesced agent stream updates for assistant fork submit.",
      model: "ten-second-stream",
    });

    await openAgentRoute(page, session);
    await expectComposerVisible(page);
    await awaitAssistantMessage(page);
    await session.client.waitForFinish(session.agentId, 45_000);

    const before = await session.client.fetchWorkspaces();
    const localHead = commitLocalOnly(session.cwd, "fork-source-only");
    execFileSync("git", ["checkout", "--detach", "refs/remotes/origin/main"], { cwd: session.cwd });
    await session.client.checkoutRefresh(session.cwd);
    await forkMostRecentAssistantTurnToNewWorkspace(page);
    await expectChatHistoryAttachment(page);
    await selectWorkspaceIsolation(page, "worktree");
    await expectPickerSelected(page, "Choose where to start from");
    await submitNewWorkspaceEmpty(page);
    await expect(page.getByTestId("composer-error")).toContainText("Choose where to start from");
    expect(
      (await session.client.fetchWorkspaces()).entries.map((entry) => entry.id).sort(),
    ).toEqual(before.entries.map((entry) => entry.id).sort());
    await openStartingRefPicker(page);
    await startingRefRow(page, "main, origin branch").click();

    await submitNewWorkspaceEmpty(page);

    await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
    const { entries } = await session.client.fetchWorkspaces();
    const created = entries.find((entry) =>
      page.url().includes(buildHostWorkspaceRoute(getServerId(), entry.id)),
    );
    expect(created).toBeDefined();
    if (!created) throw new Error("Fork workspace was not created");
    const branchInfo = await readWorktreeBranchInfo({ worktreePath: created.workspaceDirectory });
    expect(branchInfo.hasAncestor(localHead)).toBe(false);
    await session.client.archiveWorkspace(created.id);
  });

  test("forks from an agent repository attached to a different project repository", async ({
    page,
    seedForkWorkspace,
  }) => {
    const session = await seedForkWorkspace({
      repoPrefix: "fork-source-repository-",
      title: "Fork source repository",
    });
    const projectRepo = await createTempGitRepo("fork-project-repository-", { withRemote: false });
    const added = await session.client.addProject(projectRepo.path);
    if (!added.project) throw new Error(added.error ?? "Project was not created");
    const projectId = added.project.projectId;
    try {
      execFileSync("git", ["switch", "-c", "source-only"], { cwd: session.cwd });
      const localHead = commitLocalOnly(session.cwd, "cross-project-source-only");
      const placed = await session.client.createWorkspace({
        source: { kind: "directory", path: session.cwd, projectId },
      });
      if (!placed.workspace) throw new Error(placed.error ?? "Source workspace was not created");
      const agent = await session.client.createAgent({
        provider: "mock",
        cwd: session.cwd,
        workspaceId: placed.workspace.id,
        title: "Cross repository fork",
        model: "e2e-fast-stream",
        modeId: "load-test",
        initialPrompt: "emit 1 coalesced agent stream updates for cross repository fork.",
      });
      await openAgentRoute(page, { workspaceId: placed.workspace.id, agentId: agent.id });
      await expectComposerVisible(page);
      await awaitAssistantMessage(page);
      await session.client.waitForFinish(agent.id, 45_000);
      await forkMostRecentAssistantTurnToNewWorkspace(page);
      await selectWorkspaceIsolation(page, "worktree");
      await expectPickerSelected(page, "source-only");
      await submitNewWorkspaceEmpty(page);
      await expect(
        page.getByTestId("user-message").filter({ hasText: "Chat history" }).last(),
      ).toBeVisible({ timeout: 30_000 });
      const { entries } = await session.client.fetchWorkspaces();
      const created = entries.find((entry) =>
        page.url().includes(buildHostWorkspaceRoute(getServerId(), entry.id)),
      );
      if (!created) throw new Error("Fork workspace was not created");
      expect(created.projectId).toBe(projectId);
      const branchInfo = await readWorktreeBranchInfo({ worktreePath: created.workspaceDirectory });
      expect(branchInfo.hasAncestor(localHead)).toBe(true);
      await session.client.archiveWorkspace(created.id);
    } finally {
      await session.client.removeProject(projectId);
      await projectRepo.cleanup();
    }
  });

  for (const canonicalHost of [true, false]) {
    test(`keeps the fork attachment after the new agent receives its user message (${canonicalHost ? "canonical" : "legacy"} host)`, async ({
      page,
      seedForkWorkspace,
    }) => {
      if (!canonicalHost) await replayLegacyForkHost(page);
      const session = await seedForkWorkspace({
        repoPrefix: "assistant-fork-submit-",
        repo: { withRemote: true },
        title: "Assistant fork submit",
        initialPrompt: "emit 1 coalesced agent stream updates for assistant fork submit.",
        model: "ten-second-stream",
      });

      await openAgentRoute(page, session);
      await expectComposerVisible(page);
      await awaitAssistantMessage(page);
      await session.client.waitForFinish(session.agentId, 45_000);

      execFileSync("git", ["checkout", "-b", "release"], { cwd: session.cwd });
      execFileSync("git", ["push", "-u", "origin", "release"], { cwd: session.cwd });
      execFileSync("git", ["tag", "release"], { cwd: session.cwd });
      const localHead = commitLocalOnly(session.cwd, "fork-source-only");
      await session.client.checkoutRefresh(session.cwd);
      await forkMostRecentAssistantTurnToNewWorkspace(page);
      await expectChatHistoryAttachment(page);
      await selectWorkspaceIsolation(page, "worktree");
      await expectPickerSelected(page, "release");

      await submitNewWorkspaceEmpty(page);

      const userMessage = page
        .getByTestId("user-message")
        .filter({ hasText: "Chat history" })
        .last();
      await expect(userMessage).toBeVisible({ timeout: 30_000 });
      await expect(userMessage).not.toContainText("Source agent:");
      const { entries } = await session.client.fetchWorkspaces();
      const created = entries.find((entry) =>
        page.url().includes(buildHostWorkspaceRoute(getServerId(), entry.id)),
      );
      expect(created).toBeDefined();
      if (!created) throw new Error("Fork workspace was not created");
      const branchInfo = await readWorktreeBranchInfo({ worktreePath: created.workspaceDirectory });
      expect(branchInfo.hasAncestor(localHead)).toBe(canonicalHost);
      await session.client.archiveWorkspace(created.id);
    });
  }
});

async function replayLegacyForkHost(page: Page): Promise<void> {
  // Replay the older daemon's ambiguous branch payload over the real daemon connection.
  function legacyPayload(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    delete object.checkoutCanonicalCurrentBranch;
    delete object.defaultBranchRef;
    if (object.currentBranch === "release") object.currentBranch = "heads/release";
    for (const child of Object.values(object)) legacyPayload(child);
  }
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") {
        browser.send(message);
        return;
      }
      const payload: unknown = JSON.parse(message);
      legacyPayload(payload);
      browser.send(JSON.stringify(payload));
    });
  });
}
