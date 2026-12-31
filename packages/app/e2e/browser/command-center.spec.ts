import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Locator } from "@playwright/test";
import type { FormPreferences } from "@/create-agent-preferences/preferences";
import { buildHostWorkspaceRoute, buildSchedulesRoute } from "@/utils/host-routes";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { createIdleAgent, createMockIdleAgent } from "../support/helpers/archive-tab";
import {
  closeCommandCenter,
  commandCenterSection,
  commandCenterWorkspaceRows,
  expectCommandCenterTab,
  openCommandCenter,
  openCommandCenterWithShortcut,
  selectCommandCenterTab,
} from "../support/helpers/command-center";
import {
  applyCommandCenterAgentControls,
  chooseCommandCenterAgentControl,
  expectCommandCenterAgentControlSelected,
  expectFocusedAgentControls,
  expectWorkspaceAgentConfiguration,
  searchAgentModeControls,
  submitDraftAgent,
  waitForDraftComposer,
} from "../support/helpers/command-center-agent-controls";
import {
  createTerminalFromCommandCenter,
  expectDefaultWorkspaceActions,
  expectWorkspaceActionsAvailableThroughSearch,
  makeWorkspacePrimaryGitActionCommit,
  openWorkspaceFromCommandCenter,
} from "../support/helpers/command-center-workspace-actions";
import {
  enterComposerFullscreen,
  exitComposerFullscreen,
  expectComposerVisible,
  fillComposerDraft,
  resizeComposerViewport,
} from "../support/helpers/composer";
import { getOrInstallDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { addOfflineHostAndReload } from "../support/helpers/hosts";
import { clickNewChat, expectAgentTabActive, gotoWorkspace } from "../support/helpers/launcher";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  seedRunningMockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  assertNewWorkspaceSidebarAndHeader,
  connectNewWorkspaceDaemonClient,
  openGlobalNewWorkspaceComposer,
  selectNewWorkspaceProject,
  selectWorkspaceIsolation,
  submitNewWorkspacePrompt,
} from "../support/helpers/new-workspace";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  closeMobileAgentSidebar,
  expectWorkspaceAbsentFromSidebar,
  openMobileAgentSidebar,
} from "../support/helpers/sidebar";
import { expectOpenRowShownOnce } from "../support/helpers/sidebar-sections";

const CREATE_AGENT_PREFERENCES_KEY = "@paseo:create-agent-preferences";
const DRAFT_AGENT_CONTROL_CHOICES = [
  {
    sublist: "Switch model" as const,
    query: "ten second stream",
    choice: "Mock Load Test › Ten second stream",
  },
  { query: "load test", choice: "Mode › Load test" },
] as const;

const PRIMARY_HOST_LABEL = "Primary Host";
const SECONDARY_HOST_ID = "host-command-center-workspaces-secondary";
const WORKSPACE_TITLE = "Payments Refactor";
const WORKSPACE_BRANCH = "feature/cmd-k-workspaces";
const AGENT_TITLE = "Fix checkout retries";
const GROUP_BY_STATUS = "Group by status";
const GROUP_BY_PROJECT = "Group by project";

async function seedMockDraftPreferences(page: Page): Promise<void> {
  await page.addInitScript(
    ({ preferencesKey }) => {
      localStorage.setItem(
        preferencesKey,
        JSON.stringify({
          provider: "mock",
          providerPreferences: {
            mock: {
              model: "five-minute-stream",
              mode: "approval-test",
            },
          },
        } satisfies FormPreferences),
      );
    },
    { preferencesKey: CREATE_AGENT_PREFERENCES_KEY },
  );
}

async function openDraftComposer(page: Page, workspaceId: string) {
  await gotoWorkspace(page, workspaceId);
  await clickNewChat(page);
  await waitForDraftComposer(page);
}

async function applyCompactComposerSettings(page: Page): Promise<void> {
  const [model, mode] = DRAFT_AGENT_CONTROL_CHOICES;
  await expectComposerVisible(page);
  await openMobileAgentSidebar(page);
  await openCommandCenter(page);
  await chooseCommandCenterAgentControl({ page, ...mode });
  await closeMobileAgentSidebar(page);

  await fillComposerDraft(page, "First line\nSecond line\nThird line");
  await enterComposerFullscreen(page);
  await openCommandCenterWithShortcut(page);
  await chooseCommandCenterAgentControl({ page, ...model });
  await exitComposerFullscreen(page);

  await openCommandCenterWithShortcut(page);
  await expectCommandCenterAgentControlSelected({ page, ...model });
  await expectCommandCenterAgentControlSelected({ page, ...mode });
}

function workspaceRow(page: Page, workspaceId: string): Locator {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

function commandAction(panel: Locator, title: string): Locator {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return panel.getByRole("button", { name: new RegExp(`^${escaped}(?:\\s|$)`) });
}

async function runShortcutCommand(page: Page, query: string, title: string): Promise<void> {
  await openCommandCenterWithShortcut(page);
  const panel = page.getByTestId("command-center-panel");
  await panel.getByTestId("command-center-input").fill(query);
  const entry = commandAction(panel, title);
  await expect(entry).toBeVisible({ timeout: 15_000 });
  await entry.click();
}

async function runGroupingEntry(page: Page, label: string, absent: string): Promise<void> {
  const panel = await openCommandCenter(page);
  await panel.getByTestId("command-center-input").fill("group");

  const entry = panel.getByText(label, { exact: true });
  await expect(entry).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByText(absent, { exact: true })).toHaveCount(0);

  await entry.click();
  await expect(page.getByTestId("command-center-panel")).not.toBeVisible({ timeout: 30_000 });
}

async function readWorkspaceLabels(workspace: SeededWorkspace): Promise<string[] | undefined> {
  const workspaces = await workspace.client.fetchWorkspaces();
  for (const entry of workspaces.entries) {
    if (entry.id === workspace.workspaceId) return entry.labels?.slice().sort();
  }
  return undefined;
}

async function expectWorkspaceLabels(
  workspace: SeededWorkspace,
  expected: string[] | undefined,
): Promise<void> {
  await expect.poll(() => readWorkspaceLabels(workspace)).toEqual(expected);
}

async function expectWorkspaceArchivedOnDaemon(seeded: SeededWorkspace): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = await seeded.client.fetchWorkspaces();
        return result.entries.some((entry) => entry.id === seeded.workspaceId);
      },
      { timeout: 30_000 },
    )
    .toBe(false);
}

async function archiveActiveWorkspaceFromOpenPanel(panel: Locator): Promise<void> {
  await panel.getByTestId("command-center-input").fill("archive");
  const archive = panel.getByRole("button", { name: /^Archive(?: workspace)?(?:\s|$)/ });
  await expect(archive).toBeVisible({ timeout: 30_000 });
  await archive.click();
}

test.describe("Command Center agent controls", () => {
  test.describe.configure({ timeout: 180_000 });

  test("changes running agent mode, ranks mode matches and actions, and preserves selection rules", async ({
    page,
  }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "command-center-live-controls-",
      title: "Command Center live controls",
      model: "five-minute-stream",
    });
    try {
      await test.step("changes a running agent setting and preserves its selected row", async () => {
        await workspace.client.setAgentMode(workspace.agentId, "legacy-mode");
        await openAgentRoute(page, {
          workspaceId: workspace.workspaceId,
          agentId: workspace.agentId,
        });
        await openCommandCenter(page);
        await chooseCommandCenterAgentControl({
          page,
          query: "load test",
          choice: "Mode › Load test",
        });
        await expectWorkspaceAgentConfiguration(workspace, {
          id: workspace.agentId,
          provider: "mock",
          model: "five-minute-stream",
          modeId: "load-test",
        });
        await openCommandCenter(page);
        await expectCommandCenterAgentControlSelected({
          page,
          query: "load test",
          choice: "Mode › Load test",
        });
        await closeCommandCenter(page);
      });

      await test.step("activates the best-matching mode without models competing in top-level search", async () => {
        await workspace.client.setAgentMode(workspace.agentId, "approval-test");
        await openCommandCenter(page);
        await searchAgentModeControls(page, "load");
        await page.keyboard.press("Enter");
        await expectWorkspaceAgentConfiguration(workspace, {
          id: workspace.agentId,
          provider: "mock",
          model: "five-minute-stream",
          modeId: "load-test",
        });
      });

      await test.step("matches query tokens in any order", async () => {
        await workspace.client.setAgentMode(workspace.agentId, "legacy-mode");
        await openCommandCenter(page);
        await chooseCommandCenterAgentControl({
          page,
          query: "test load",
          choice: "Mode › Load test",
        });
        await expectWorkspaceAgentConfiguration(workspace, {
          id: workspace.agentId,
          provider: "mock",
          model: "five-minute-stream",
          modeId: "load-test",
        });
      });

      await test.step("drops an arrow-key selection once the query changes", async () => {
        await workspace.client.setAgentMode(workspace.agentId, "approval-test");
        const panel = await openCommandCenter(page);
        const input = panel.getByTestId("command-center-input");
        await searchAgentModeControls(page, "loa");
        await page.keyboard.press("ArrowDown");
        await input.fill("load");
        await page.keyboard.press("Enter");
        await expectWorkspaceAgentConfiguration(workspace, {
          id: workspace.agentId,
          provider: "mock",
          model: "five-minute-stream",
          modeId: "load-test",
        });
      });

      await test.step("keeps an action first when the action is the best match", async () => {
        const panel = await openCommandCenter(page);
        await panel.getByTestId("command-center-input").fill("sched");
        await page.keyboard.press("Enter");
        await expectAppRoute(page, buildSchedulesRoute(), { timeout: 30_000 });
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("shows an existing agent's only supported thinking level", async ({ page }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-controls-single-thinking-",
      title: "Single thinking level",
      model: "max-only-thinking-stream",
      thinkingOptionId: "max",
    });
    try {
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: workspace.agentId,
      });

      await expect(
        page.getByTestId("agent-thinking-selector").filter({ visible: true }),
      ).toHaveAccessibleName("Select thinking option (Max)");
    } finally {
      await workspace.cleanup();
    }
  });

  test("applies draft model and setting choices to the created agent", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "command-center-draft-controls-" });
    await seedMockDraftPreferences(page);

    try {
      await openDraftComposer(page, workspace.workspaceId);
      await applyCommandCenterAgentControls(page, DRAFT_AGENT_CONTROL_CHOICES);
      await closeCommandCenter(page);
      await submitDraftAgent(page, "Create an agent with Command Center draft choices");
      await expectFocusedAgentControls(page, DRAFT_AGENT_CONTROL_CHOICES);
      await expectWorkspaceAgentConfiguration(workspace, {
        provider: "mock",
        model: "ten-second-stream",
        modeId: "load-test",
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("applies New workspace model and mode choices before the first message", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "command-center-new-workspace-controls-" });
    await seedMockDraftPreferences(page);
    const client = await connectNewWorkspaceDaemonClient();

    try {
      const backgroundAgent = await workspace.client.createAgent({
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Background agent",
        model: "five-minute-stream",
        modeId: "approval-test",
      });
      await openAgentRoute(page, {
        workspaceId: workspace.workspaceId,
        agentId: backgroundAgent.id,
      });
      await openGlobalNewWorkspaceComposer(page);
      await selectNewWorkspaceProject(page, workspace);
      await selectWorkspaceIsolation(page, "local");

      await applyCommandCenterAgentControls(page, DRAFT_AGENT_CONTROL_CHOICES);
      await closeCommandCenter(page);
      await submitNewWorkspacePrompt(page, "Create with Command Center choices");
      const created = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId: getServerId(),
        client,
        previousWorkspaceId: workspace.workspaceId,
        projectDisplayName: workspace.projectDisplayName,
      });

      await expectWorkspaceAgentConfiguration(
        { client: workspace.client, workspaceId: created.workspaceId },
        { provider: "mock", model: "ten-second-stream", modeId: "load-test" },
      );
      await expectWorkspaceAgentConfiguration(workspace, {
        id: backgroundAgent.id,
        provider: "mock",
        model: "five-minute-stream",
        modeId: "approval-test",
      });
    } finally {
      await client.close().catch(() => undefined);
      await workspace.cleanup();
    }
  });

  test("keeps draft settings searchable from the compact sidebar and fullscreen editor", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "command-center-fullscreen-draft-" });
    await seedMockDraftPreferences(page);

    try {
      await openDraftComposer(page, workspace.workspaceId);
      await resizeComposerViewport(page, "portrait");
      await applyCompactComposerSettings(page);
    } finally {
      await workspace.cleanup();
    }
  });

  test("applies compact sidebar and fullscreen settings to the running agent", async ({ page }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "command-center-fullscreen-agent-",
      title: "Compact Command Center settings",
      model: "five-minute-stream",
      modeId: "approval-test",
    });

    try {
      await resizeComposerViewport(page, "portrait");
      await openAgentRoute(page, workspace);
      await applyCompactComposerSettings(page);
      await expectWorkspaceAgentConfiguration(workspace, {
        id: workspace.agentId,
        provider: "mock",
        model: "ten-second-stream",
        modeId: "load-test",
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Command Center workspaces and actions", () => {
  test.describe.configure({ timeout: 180_000 });

  test("workspace results overlay live status", async ({ page }) => {
    const workspace = await seedRunningMockAgentWorkspace({
      repoPrefix: "command-center-status-",
      title: "Review checkout retries",
      model: "five-minute-stream",
      initialPrompt: "Keep working on checkout retries",
    });
    try {
      await openAgentRoute(page, workspace);
      await expectAgentTabActive(page, workspace.agentId);
      const panel = await openCommandCenter(page);
      await selectCommandCenterTab(panel, "Workspaces");
      const row = panel.getByTestId(
        `command-center-workspace-${getServerId()}:${workspace.workspaceId}`,
      );
      await expect(row.getByRole("progressbar", { name: "Agent running" })).toBeVisible();
      await workspace.client.cancelAgent(workspace.agentId);
      await expect(row.getByRole("progressbar")).toHaveCount(0);
    } finally {
      await workspace.cleanup();
    }
  });

  test("workspace results format single-host and multi-host subtitles, match fields, and open workspaces or agents", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-workspace-",
      title: WORKSPACE_TITLE,
    });

    try {
      execFileSync("git", ["checkout", "-b", WORKSPACE_BRANCH], {
        cwd: seeded.repoPath,
        stdio: "ignore",
      });
      const refreshed = await seeded.client.checkoutRefresh(seeded.repoPath);
      if (!refreshed.success) {
        throw new Error(`Failed to refresh checkout: ${JSON.stringify(refreshed.error)}`);
      }
      const agent = await createIdleAgent(seeded.client, {
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: AGENT_TITLE,
      });

      await gotoAppShell(page);

      const rowSelector = `command-center-workspace-${getServerId()}:${seeded.workspaceId}`;

      await test.step("single-host subtitle omits the host and shows project · branch", async () => {
        const panel = await openCommandCenter(page);
        const row = panel.getByTestId(rowSelector);
        await expect(row).toBeVisible({ timeout: 30_000 });
        await expect(row.getByTestId("command-center-workspace-subtitle")).toHaveText(
          `${seeded.projectDisplayName} · ${WORKSPACE_BRANCH}`,
        );
        await closeCommandCenter(page);
      });

      await addOfflineHostAndReload(page, {
        serverId: SECONDARY_HOST_ID,
        label: "Secondary Host",
        primaryLabel: PRIMARY_HOST_LABEL,
      });

      const panel = await openCommandCenter(page);
      await selectCommandCenterTab(panel, "Workspaces");
      const row = panel.getByTestId(rowSelector);
      const agentLine = row.getByTestId("command-center-workspace-agent");
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(row).toContainText(WORKSPACE_TITLE);
      await expect(row).toContainText(WORKSPACE_BRANCH);

      const subtitle = row.getByTestId("command-center-workspace-subtitle");
      await expect(subtitle).toContainText(PRIMARY_HOST_LABEL);
      await expect(subtitle).toContainText(seeded.projectDisplayName);
      await expect(subtitle).toContainText(WORKSPACE_BRANCH);
      await expect(agentLine).toHaveCount(0);

      await test.step("a workspace matches on its own fields and ignores cwd", async () => {
        const input = panel.getByTestId("command-center-input");
        for (const query of [
          PRIMARY_HOST_LABEL,
          WORKSPACE_BRANCH,
          WORKSPACE_TITLE,
          seeded.projectDisplayName,
        ]) {
          await input.fill(query);
          await expect(row).toBeVisible();
          await expect(agentLine).toHaveCount(0);
        }
        await input.fill(seeded.repoPath);
        await expect(row).not.toBeVisible();
      });

      await test.step("an agent title finds its workspace and opens the agent", async () => {
        await panel.getByTestId("command-center-input").fill(AGENT_TITLE);
        await expect(agentLine).toHaveText(AGENT_TITLE);
        await expect(panel.getByText("Agents", { exact: true })).toHaveCount(0);
        await page.keyboard.press("Enter");
        await expectAgentTabActive(page, agent.id);
      });

      await test.step("a workspace match opens the workspace", async () => {
        const searchAgain = await openCommandCenter(page);
        await expectCommandCenterTab(searchAgain, "All");
        await searchAgain.getByTestId("command-center-input").fill(WORKSPACE_TITLE);
        await page.keyboard.press("Enter");
        await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), seeded.workspaceId), {
          timeout: 30_000,
        });
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("All leads with the three most recent workspaces other than the open one", async ({
    page,
  }) => {
    const seededWorkspaces: SeededWorkspace[] = [];
    try {
      for (const title of [
        "Recent oldest",
        "Recent third",
        "Recent second",
        "Recent newest",
        "Open one",
      ]) {
        seededWorkspaces.push(await seedWorkspace({ repoPrefix: "command-center-recent-", title }));
      }
      const older = seededWorkspaces.slice(0, 4);
      const current = seededWorkspaces[4];
      await page.goto(buildHostWorkspaceRoute(getServerId(), current.workspaceId));
      const panel = await openCommandCenter(page);
      await expectCommandCenterTab(panel, "All");
      await expect(commandCenterSection(panel, "Recent workspaces")).toBeVisible();
      const rowOf = (workspaceId: string) =>
        panel.getByTestId(`command-center-workspace-${getServerId()}:${workspaceId}`);

      await expect(rowOf(older[3].workspaceId)).toBeVisible({ timeout: 30_000 });
      await expect(rowOf(older[2].workspaceId)).toBeVisible();
      await expect(rowOf(older[1].workspaceId)).toBeVisible();
      await expect(rowOf(older[0].workspaceId)).toHaveCount(0);
      await expect(rowOf(current.workspaceId)).toHaveCount(0);
      await expect(commandCenterSection(panel, "Workspaces")).toHaveCount(0);

      await page.keyboard.press("Enter");
      await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), older[3].workspaceId), {
        timeout: 30_000,
      });
    } finally {
      await Promise.allSettled(seededWorkspaces.map((seeded) => seeded.cleanup()));
    }
  });

  test("archived workspaces follow active matches and open where they can be unarchived", async ({
    page,
  }) => {
    const active = await seedWorkspace({
      repoPrefix: "command-center-archived-active-",
      title: "Billing dashboard",
    });
    const archived = await seedWorkspace({
      repoPrefix: "command-center-archived-",
      title: "Billing cleanup",
    });
    try {
      await createIdleAgent(archived.client, {
        cwd: archived.repoPath,
        workspaceId: archived.workspaceId,
        title: "Audit invoice totals",
      });
      expect((await archived.client.archiveWorkspace(archived.workspaceId)).error).toBeNull();
      await gotoAppShell(page);
      const panel = await openCommandCenter(page);
      const input = panel.getByTestId("command-center-input");
      const activeRow = panel.getByTestId(
        `command-center-workspace-${getServerId()}:${active.workspaceId}`,
      );
      const archivedRow = panel.getByTestId(
        `command-center-workspace-${getServerId()}:${archived.workspaceId}`,
      );

      await test.step("an empty query previews archived workspaces after the active ones", async () => {
        await selectCommandCenterTab(panel, "Workspaces");
        await expect(activeRow).toBeVisible({ timeout: 30_000 });
        await expect(archivedRow).toBeVisible({ timeout: 30_000 });
        await expect(commandCenterSection(panel, "Archived workspaces")).toBeVisible();
        await expect(panel.getByRole("button", { name: "Show all archived" })).toBeVisible();
      });

      await test.step("a query lists the archived workspace after the active one", async () => {
        await input.fill("billing");
        await expect(archivedRow).toBeVisible({ timeout: 30_000 });
        await expect(archivedRow.getByRole("button", { name: "Unarchive" })).toBeVisible();
        await expect(activeRow.getByRole("button", { name: "Unarchive" })).toHaveCount(0);
        const orderedWorkspaces = commandCenterWorkspaceRows(panel).filter({
          hasText: /Billing (dashboard|cleanup)/,
        });
        await expect(orderedWorkspaces).toHaveCount(2);
        await expect(orderedWorkspaces.nth(0)).toContainText("Billing dashboard");
        await expect(orderedWorkspaces.nth(1)).toContainText("Billing cleanup");
      });

      await test.step("an agent title finds the archived workspace on All", async () => {
        await selectCommandCenterTab(panel, "All");
        await input.fill("invoice totals");
        await expect(archivedRow.getByTestId("command-center-workspace-agent")).toHaveText(
          "Audit invoice totals",
          { timeout: 30_000 },
        );
        await expect(activeRow).toHaveCount(0);
      });

      await test.step("opening it lands where the workspace can be unarchived", async () => {
        await page.keyboard.press("Enter");
        await expect(page.getByTestId("workspace-archived-name")).toBeVisible({
          timeout: 30_000,
        });
        await expect(page.getByTestId("workspace-recovery-action")).toContainText("Unarchive");
      });
    } finally {
      await active.cleanup();
      await archived.cleanup();
    }
  });

  test("dispatches workspace actions, flips grouping across reload, and manages active workspace", async ({
    page,
  }) => {
    const title = "Command Center Workspace Actions";
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-workspace-actions-",
      title,
    });

    try {
      await makeWorkspacePrimaryGitActionCommit(seeded);
      await gotoAppShell(page);

      await test.step("workspace actions use the Git policy", async () => {
        await openWorkspaceFromCommandCenter(page, seeded, title);
        const panel = await openCommandCenter(page);
        await expect(panel.getByText(GROUP_BY_STATUS, { exact: true })).toHaveCount(0);
        await expect(panel.getByText(GROUP_BY_PROJECT, { exact: true })).toHaveCount(0);
        await expectDefaultWorkspaceActions(panel);
        await expectWorkspaceActionsAvailableThroughSearch(panel);
        await closeCommandCenter(page);
      });

      await test.step("renames the active workspace while its sidebar row is unmounted in focus mode", async () => {
        await runShortcutCommand(page, "focus", "Toggle focus mode");
        await expect(workspaceRow(page, seeded.workspaceId)).toBeHidden({ timeout: 10_000 });

        await runShortcutCommand(page, "rename", "Rename workspace");
        const input = page.getByTestId("workspace-rename-modal-global-input");
        await expect(input).toBeFocused({ timeout: 15_000 });
        await expect(input).toHaveValue(seeded.workspaceName);

        const customTitle = "Renamed From Palette";
        await input.fill(customTitle);
        await page.getByTestId("workspace-rename-modal-global-submit").click();
        await expect(input).toHaveCount(0, { timeout: 15_000 });

        await runShortcutCommand(page, "focus", "Toggle focus mode");
        await expect(workspaceRow(page, seeded.workspaceId)).toBeVisible({ timeout: 10_000 });
        await expect(workspaceRow(page, seeded.workspaceId)).toContainText(customTitle, {
          timeout: 15_000,
        });
      });

      await test.step("copies the workspace path and confirms with a toast", async () => {
        await runShortcutCommand(page, "copy path", "Copy workspace path");
        await expect(page.getByText("Copied Path copied", { exact: true })).toBeVisible({
          timeout: 15_000,
        });
      });

      await test.step("toggles a label on the active workspace from the palette", async () => {
        await seeded.client.setWorkspaceLabel({
          workspaceId: seeded.workspaceId,
          label: { name: "Urgent", color: "red" },
          assigned: true,
        });

        await openCommandCenterWithShortcut(page);
        const panel = page.getByTestId("command-center-panel");
        await panel.getByTestId("command-center-input").fill("urgent");
        await panel.getByTestId("command-center-workspace-label-Urgent").click();
        await expectWorkspaceLabels(seeded, undefined);

        await openCommandCenterWithShortcut(page);
        await panel.getByTestId("command-center-input").fill("urgent");
        await panel.getByTestId("command-center-workspace-label-Urgent").click();
        await expectWorkspaceLabels(seeded, ["Urgent"]);
      });

      await test.step("flips the pin entry to Unpin after pinning from the palette", async () => {
        await runShortcutCommand(page, "pin", "Pin to top");
        await expect(page.getByTestId("sidebar-pinned-section")).toBeVisible({ timeout: 15_000 });

        await openCommandCenterWithShortcut(page);
        const panel = page.getByTestId("command-center-panel");
        await panel.getByTestId("command-center-input").fill("pin");
        await expect(commandAction(panel, "Unpin")).toBeVisible({ timeout: 15_000 });
        await expect(commandAction(panel, "Pin to top")).toHaveCount(0);
        await closeCommandCenter(page);
      });

      await test.step("creates a terminal and flips sidebar grouping across reload", async () => {
        const panel = await openCommandCenter(page);
        await createTerminalFromCommandCenter(page, panel);

        const projectList = page.getByTestId("sidebar-project-workspace-list-scroll");
        const statusList = page.getByTestId("sidebar-status-list-scroll");
        await expect(projectList).toBeVisible({ timeout: 30_000 });

        await runGroupingEntry(page, GROUP_BY_STATUS, GROUP_BY_PROJECT);
        await expect(statusList).toBeVisible({ timeout: 30_000 });
        await expect(projectList).toHaveCount(0);

        await page.reload();
        await expect(statusList).toBeVisible({ timeout: 30_000 });

        await runGroupingEntry(page, GROUP_BY_PROJECT, GROUP_BY_STATUS);
        await expect(projectList).toBeVisible({ timeout: 30_000 });
        await expect(statusList).toHaveCount(0);
      });

      await test.step("lists only the globally-handled toggle off a workspace route", async () => {
        await page.goto(buildHostWorkspaceRoute(getServerId(), seeded.workspaceId));
        const workspacePanel = await openCommandCenter(page);
        await workspacePanel.getByTestId("command-center-input").fill("toggle");
        await expect(commandAction(workspacePanel, "Toggle left sidebar")).toBeVisible({
          timeout: 15_000,
        });
        await expect(commandAction(workspacePanel, "Toggle Explorer sidebar")).toBeVisible();
        await expect(commandAction(workspacePanel, "Toggle focus mode")).toBeVisible();
        await closeCommandCenter(page);

        await page.locator('[data-testid="sidebar-settings"]:visible').first().click();
        await expect(page.getByTestId("settings-sidebar")).toBeVisible({ timeout: 30_000 });

        await openCommandCenterWithShortcut(page);
        const panel = page.getByTestId("command-center-panel");
        await panel.getByTestId("command-center-input").fill("toggle");
        await expect(commandAction(panel, "Toggle left sidebar")).toBeVisible({ timeout: 15_000 });
        await expect(commandAction(panel, "Toggle Explorer sidebar")).toHaveCount(0);
        await expect(commandAction(panel, "Toggle focus mode")).toHaveCount(0);
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("keeps Rename workspace ahead of Rename agent across renam and rename", async ({ page }) => {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "cc-rename-order-",
      title: "Command center rename order",
      model: "five-minute-stream",
    });

    try {
      await openAgentRoute(page, workspace);
      await openCommandCenterWithShortcut(page);
      const panel = page.getByTestId("command-center-panel");
      const searchInput = panel.getByTestId("command-center-input");
      const renameButtons = panel
        .getByTestId("command-center-results")
        .getByRole("button", { name: /^Rename / });

      for (const query of ["renam", "rename"]) {
        await searchInput.fill(query);
        await expect(commandAction(panel, "Rename workspace")).toBeVisible({ timeout: 15_000 });
        await expect(commandAction(panel, "Rename agent")).toBeVisible({ timeout: 15_000 });
        await expect(renameButtons.first()).toHaveAccessibleName(/^Rename workspace(?:\s|$)/);
      }

      await page.keyboard.press("Enter");
      await expect(page.getByTestId("workspace-rename-modal-global-input")).toBeFocused({
        timeout: 15_000,
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("shows an error toast when assigning a label fails", async ({ page }) => {
    const workspace = await seedWorkspace({ repoPrefix: "cc-label-failure-" });

    try {
      const gate = await getOrInstallDaemonWebSocketGate(page);
      let rejectNext = true;
      gate.routeClientRequests((request) => {
        if (rejectNext && request.type === "workspace.label.assignment.set.request") {
          rejectNext = false;
          return "refuse";
        }
        return null;
      }, "Injected label mutation failure.");

      await workspace.client.setWorkspaceLabel({
        workspaceId: workspace.workspaceId,
        label: { name: "Urgent", color: "red" },
        assigned: true,
      });

      await gotoAppShell(page);
      await workspaceRow(page, workspace.workspaceId).click();
      await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });

      await openCommandCenterWithShortcut(page);
      const panel = page.getByTestId("command-center-panel");
      await panel.getByTestId("command-center-input").fill("urgent");
      await panel.getByTestId("command-center-workspace-label-Urgent").click();

      await expect(page.getByTestId("app-toast-message")).toContainText(
        "Injected label mutation failure.",
      );
      await expect.poll(() => readWorkspaceLabels(workspace)).toEqual(["Urgent"]);
    } finally {
      await workspace.cleanup();
    }
  });

  test("archives plain directory workspaces with sidebar open, closed, or project collapsed", async ({
    page,
  }) => {
    const seededWorkspaces: SeededWorkspace[] = [];

    try {
      const dirOpen = await seedWorkspace({
        repoPrefix: "cc-archive-dir-",
        title: "Directory Archive Open Sidebar",
        git: false,
      });
      seededWorkspaces.push(dirOpen);
      const dirClosed = await seedWorkspace({
        repoPrefix: "cc-archive-dir-closed-",
        title: "Directory Archive Closed Sidebar",
        git: false,
      });
      seededWorkspaces.push(dirClosed);
      const dirCollapsed = await seedWorkspace({
        repoPrefix: "cc-archive-dir-collapsed-",
        title: "Directory Archive Collapsed Project",
        git: false,
      });
      seededWorkspaces.push(dirCollapsed);

      await gotoAppShell(page);

      await test.step("archives a plain directory workspace from the command center", async () => {
        await openWorkspaceFromCommandCenter(page, dirOpen, "Directory Archive Open Sidebar");
        const panel = await openCommandCenter(page);
        await archiveActiveWorkspaceFromOpenPanel(panel);

        await expectWorkspaceAbsentFromSidebar(page, dirOpen.workspaceId);
        expect(existsSync(dirOpen.repoPath)).toBe(true);
      });

      await test.step("archives a plain directory workspace with the sidebar closed", async () => {
        await openWorkspaceFromCommandCenter(page, dirClosed, "Directory Archive Closed Sidebar");
        await page.getByTestId("menu-button").click();
        await expect(page.getByTestId("sidebar-search")).toBeHidden({ timeout: 10_000 });

        await openCommandCenterWithShortcut(page);
        await archiveActiveWorkspaceFromOpenPanel(page.getByTestId("command-center-panel"));

        await expectWorkspaceArchivedOnDaemon(dirClosed);
        await page.getByTestId("menu-button").click();
        await expect(page.getByTestId("sidebar-search")).toBeVisible({ timeout: 10_000 });
      });

      await test.step("archives a plain directory workspace with its project collapsed", async () => {
        await openWorkspaceFromCommandCenter(
          page,
          dirCollapsed,
          "Directory Archive Collapsed Project",
        );
        await expect(workspaceRow(page, dirCollapsed.workspaceId)).toBeVisible({ timeout: 30_000 });
        await page
          .getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(dirCollapsed.projectKey)}`)
          .first()
          .click();
        await expectOpenRowShownOnce(page, dirCollapsed.workspaceId);

        const panel = await openCommandCenter(page);
        await archiveActiveWorkspaceFromOpenPanel(panel);

        await expectWorkspaceArchivedOnDaemon(dirCollapsed);
      });
    } finally {
      await Promise.allSettled(seededWorkspaces.map((workspace) => workspace.cleanup()));
    }
  });
});

test.describe("Compact sidebar inspection", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  async function openSidebar(page: Page) {
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await expect(page.getByTestId("sidebar-search")).toBeVisible();
  }

  async function expectSidebarPreserved(page: Page) {
    await expect(page.getByRole("button", { name: "Close menu", exact: true })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(page.getByTestId("sidebar-search")).toBeVisible();
  }

  test("retains the compact sidebar when canceling Search or Import session and navigates to workspace or agent", async ({
    page,
  }) => {
    let seeded: SeededWorkspace | undefined;

    try {
      await test.step("canceling Search retains the compact sidebar", async () => {
        await gotoAppShell(page);
        await openSidebar(page);
        await openCommandCenter(page);
        await closeCommandCenter(page);
        await expectSidebarPreserved(page);
      });

      await test.step("canceling Import session retains the compact sidebar", async () => {
        await expect(page.getByTestId("sidebar-workspaces-section-header")).toBeVisible();
        await page
          .getByTestId("sidebar-project-empty-state")
          .getByRole("button", { name: "Import session", exact: true })
          .click();
        await expect(page.getByTestId("import-session-sheet")).toBeVisible();
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(page.getByTestId("import-session-sheet")).not.toBeVisible();
        await expectSidebarPreserved(page);
      });

      await test.step("Search reveals the same workspace and a selected root agent", async () => {
        seeded = await seedWorkspace({
          repoPrefix: "compact-search-destination-",
          title: "Compact destination",
        });
        await createIdleAgent(seeded.client, {
          cwd: seeded.repoPath,
          workspaceId: seeded.workspaceId,
          title: "Compact root agent",
        });
        await page.goto(buildHostWorkspaceRoute(getServerId(), seeded.workspaceId));
        await openSidebar(page);
        const search = await openCommandCenter(page);
        await search.getByTestId("command-center-input").fill("Compact destination");
        await search
          .getByTestId(`command-center-workspace-${getServerId()}:${seeded.workspaceId}`)
          .click();
        await expect(page.getByRole("button", { name: "Open menu", exact: true })).toBeVisible();
        await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), seeded.workspaceId));

        await openSidebar(page);
        const agentSearch = await openCommandCenter(page);
        await agentSearch.getByTestId("command-center-input").fill("Compact root agent");
        await agentSearch
          .getByTestId(`command-center-workspace-${getServerId()}:${seeded.workspaceId}`)
          .getByTestId("command-center-workspace-agent")
          .click();
        await expect(page.getByRole("button", { name: "Open menu", exact: true })).toBeVisible();
        await expect(
          page.getByRole("textbox", { name: "Message agent...", exact: true }),
        ).toBeVisible();
      });
    } finally {
      await seeded?.cleanup();
    }
  });
});

test("Cmd-K finds an active workspace and its agent through name typos", async ({
  page,
}, testInfo) => {
  const workspace = await seedWorkspace({
    repoPrefix: "atlas-demo-",
    title: "Atlas migration",
  });
  const earlier = await seedWorkspace({ repoPrefix: "atlas-earlier-", title: "Atlas staging" });
  try {
    await workspace.client.renameProject(workspace.projectId, "Migration demo");
    await earlier.client.renameProject(earlier.projectId, "Staging demo");
    const agent = await createMockIdleAgent(workspace.client, {
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Receipt reconciliation",
    });
    await page.goto(buildHostWorkspaceRoute(getServerId(), earlier.workspaceId));
    const earlierPanel = await openCommandCenter(page);
    await selectCommandCenterTab(earlierPanel, "Workspaces");
    await earlierPanel
      .getByTestId(`command-center-workspace-${getServerId()}:${workspace.workspaceId}`)
      .click();
    await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), workspace.workspaceId));
    const panel = await openCommandCenter(page);
    await selectCommandCenterTab(panel, "Workspaces");
    const field = panel.getByTestId("command-center-input");
    const row = panel.getByTestId(
      `command-center-workspace-${getServerId()}:${workspace.workspaceId}`,
    );

    await field.fill("Atals");
    const earlierRow = panel.getByTestId(
      `command-center-workspace-${getServerId()}:${earlier.workspaceId}`,
    );
    await expect(row).toContainText("Atlas migration");
    await expect(earlierRow).toContainText("Atlas staging");
    await expect
      .poll(async () => {
        const [recent, previous] = await Promise.all([row.boundingBox(), earlierRow.boundingBox()]);
        return recent !== null && previous !== null && recent.y < previous.y;
      })
      .toBe(true);
    await panel.screenshot({ path: testInfo.outputPath("workspace-typo.png") });

    await field.fill("Recepit");
    await expect(row.getByTestId("command-center-workspace-agent")).toHaveText(
      "Receipt reconciliation",
    );
    await panel.screenshot({ path: testInfo.outputPath("agent-title-typo.png") });
    await page.keyboard.press("Enter");
    await expect(panel).toBeHidden();
    await expectAgentTabActive(page, agent.id);
  } finally {
    await Promise.allSettled([workspace.cleanup(), earlier.cleanup()]);
  }
});
