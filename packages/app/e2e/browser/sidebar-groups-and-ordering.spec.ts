import { leaveSettings, openSidebarNavSettings } from "../support/helpers/sidebar-nav-settings";
import { openSettingsFromCompactSidebar, openSettingsSection } from "../support/helpers/settings";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "../../src/utils/host-routes";
import { expect, isolatedHostTest, metroTest, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { createMockIdleAgent } from "../support/helpers/archive-tab";
import { seedArchivedAgents } from "../support/helpers/archived-agents";
import { expectWorkspaceBranch, openChangesPanel } from "../support/helpers/branch-switcher";
import {
  expectCommandCenterTab,
  expectCommandCenterTabs,
  openCommandCenter,
  openCommandCenterWithShortcut,
} from "../support/helpers/command-center";
import { createTerminalFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { buildSeededHost } from "../support/helpers/daemon-registry";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { clickNewTerminal, gotoWorkspace } from "../support/helpers/launcher";
import { seedMockAgentWorkspace, type MockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  connectNoProjectHost,
  expectCommandCenterRowWithoutProject,
  expectInNoProjectGroup,
  expectNoProjectGroupExpanded,
  noProjectGroup,
  sidebarRow as noProjectSidebarRow,
  toggleNoProjectGroup,
  type NoProjectWorkspace,
} from "../support/helpers/no-project";
import { openNewWorkspaceComposer } from "../support/helpers/new-workspace";
import { openArchivedFromPhoneMore } from "../support/helpers/phone-sidebar";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  clearSidebarLabelFilter,
  copyBranchNameFromSidebar,
  expectDomTestIdOrder,
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  expectWorkspaceAbsentFromSidebar,
  filterSidebarByLabel,
  listOfferedSidebarSorts,
  openMobileAgentSidebar,
  openProjectContextMenu,
  openWorkspaceContextMenu,
  openWorkspaceFromSidebar,
  pinWorkspaceFromSidebar,
  readSidebarSortValue,
  selectSidebarGrouping,
  selectSidebarSort,
  selectSidebarStatusGrouping,
  workspaceRowTestId,
} from "../support/helpers/sidebar";
import {
  archiveInOrder,
  archivedResult,
  expectArchivedList,
  failArchiveLookup,
  failArchiveSearch,
  forgetArchivedWorkspaces,
  holdArchivedListAnswers,
  liveRow,
  openArchivedTabFromSidebarFooter,
  refuseFirstUnarchiveAndHoldSecond,
  scrollLiveList,
  seedRepo,
  unarchiveResultButton,
  type HeldArchiveAnswers,
} from "../support/helpers/sidebar-archived";
import {
  expectInSidebar,
  expectNotMounted,
  largeListProjectRow,
  largeListWorkspaceRow,
  seedLargeSidebarList,
} from "../support/helpers/sidebar-large-list";
import { withCleanups } from "../support/helpers/sidebar-views";
import {
  expectDirectoryPresence,
  pressArchiveShortcut,
  pressArchiveShortcutAnswering,
  recordDialogs,
  undoButton,
} from "../support/helpers/workspace-archive-undo";
import {
  archivedWorkspaceName,
  unarchiveButton,
  unarchiveFromArchivedScreen,
} from "../support/helpers/workspace-recovery";
import { openChangesTreePanel, openFilesPanel } from "../support/helpers/workspace-tabs";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const FINISH_MS = 20_000;

function archivedRowSelector(): string {
  return `[data-testid^="command-center-workspace-${getServerId()}:"], [data-testid^="command-center-archived-agent-"]`;
}

function workspaceRow(scope: Page | Locator, workspaceId: string): Locator {
  return scope.getByTestId(workspaceRowTestId(workspaceId));
}

function projectRow(page: Page, projectKey: string): Locator {
  return page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(projectKey)}`);
}

function projectNewWorktreeIcon(page: Page, projectKey: string): Locator {
  return page.getByTestId(`sidebar-project-new-worktree-${projectEquivalenceViewKey(projectKey)}`);
}

async function visibleBoundingBox(row: Locator) {
  const box = await row.boundingBox();
  if (!box) throw new Error("Expected a visible draggable row");
  return box;
}

// The web pointer driver suppresses trailing clicks right after release, so a drag is not over until one gets through.
async function expectClicksDelivered(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() => {
        let delivered = false;
        const probe = () => {
          delivered = true;
        };
        document.body.addEventListener("click", probe);
        document.body.dispatchEvent(new MouseEvent("click"));
        document.body.removeEventListener("click", probe);
        return delivered;
      }),
    )
    .toBe(true);
}

async function quickDragFirstRowAfterSecond(
  scope: Page | Locator,
  selector: string,
  expectedAfterDrag: readonly string[],
  options: { expectOpensRow?: boolean } = {},
) {
  const rows = scope.locator(selector);
  await expect(rows).toHaveCount(2);
  const sourceBox = await visibleBoundingBox(rows.nth(0));
  const targetBox = await visibleBoundingBox(rows.nth(1));

  const page = rows.page();
  const source = { x: sourceBox.x + sourceBox.width / 2, y: sourceBox.y + sourceBox.height / 2 };
  const target = { x: targetBox.x + targetBox.width / 2, y: targetBox.y + targetBox.height / 2 };

  await page.mouse.move(source.x, source.y);
  await page.mouse.down();
  if (options.expectOpensRow) {
    await expect(rows.nth(0)).toHaveAttribute("aria-selected", "true");
  }
  await page.mouse.move(source.x, source.y + 7, { steps: 2 });
  await page.mouse.move(target.x, target.y, { steps: 15 });
  await page.mouse.up();

  await expectDomTestIdOrder(scope, selector, expectedAfterDrag);
  await expectClicksDelivered(page);
}

async function dragWithoutReordering(
  scope: Page | Locator,
  selector: string,
  expectedOrder: readonly string[],
): Promise<void> {
  const rows = scope.locator(selector);
  const source = await visibleBoundingBox(rows.nth(0));
  const target = await visibleBoundingBox(rows.nth(1));
  const page = rows.page();
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 5 });
  await page.mouse.up();
  await expectDomTestIdOrder(scope, selector, expectedOrder);
  await expectClicksDelivered(page);
}

async function selectWorkspaceSort(page: Page, name: "Manual" | "Created" | "Last prompt") {
  await page.getByLabel("Display preferences", { exact: true }).click();
  await page.getByRole("menuitem", { name: /^Sort/ }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

async function reconnectSidebar(page: Page): Promise<void> {
  await page.reload();
  await waitForSidebarHydration(page);
}

async function expectNoWorkspaceSortChoice(page: Page): Promise<void> {
  await page.getByLabel("Display preferences", { exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /^Sort/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
}

async function promptWorkspace(seed: SeededWorkspace, agentId: string) {
  await seed.client.sendAgentMessage(agentId, "sidebar ordering check");
  expect((await seed.client.waitForFinish(agentId, 30_000)).status).toBe("idle");
}

async function restorePreBetaOrder(page: Page, projectKey: string, workspaceKeys: string[]) {
  await page.evaluate(
    ({ projectKey: scope, workspaceKeys: order }) => {
      localStorage.setItem(
        "sidebar-project-workspace-order",
        JSON.stringify({
          version: 1,
          state: {
            projectOrder: [scope],
            pinnedWorkspaceOrder: [],
            workspaceOrderByProject: { [scope]: order },
          },
        }),
      );
    },
    { projectKey, workspaceKeys },
  );
  await reconnectSidebar(page);
}

async function seedCompactProject(cleanups: Array<() => Promise<unknown>>) {
  const seed = await seedWorkspace({
    repoPrefix: "sidebar-visibility-",
    title: "Oldest workspace",
  });
  cleanups.push(() => seed.cleanup());
  const ids = [seed.workspaceId];
  for (let index = 2; index <= 12; index += 1) {
    const created = await seed.client.createWorkspace({
      source: { kind: "directory", path: seed.repoPath, projectId: seed.projectId },
      title: `Workspace ${index}`,
    });
    if (!created.workspace) throw new Error(created.error ?? "Workspace creation failed");
    ids.unshift(created.workspace.id);
  }
  const agent = await seed.client.createAgent({
    provider: "mock",
    model: "e2e-fast-stream",
    modeId: "load-test",
    cwd: seed.repoPath,
    workspaceId: seed.workspaceId,
    title: "Overflow agent",
  });
  return { seed, ids, agent };
}

type CompactProject = Awaited<ReturnType<typeof seedCompactProject>>;

function compactProjectRows(page: Page, seed: CompactProject["seed"]) {
  const list = page.getByTestId(`sidebar-workspace-list-${seed.projectKey}`);
  return {
    list,
    rows: list.locator('[data-testid^="sidebar-workspace-row-"]'),
    group: list.locator(".."),
    project: page.getByTestId(`sidebar-project-row-${projectEquivalenceViewKey(seed.projectKey)}`),
  };
}

async function expectWorkspaceOrder(scope: Page | Locator, ids: readonly string[]) {
  const expected = ids.map((id) => workspaceRowTestId(id));
  await expectDomTestIdOrder(scope, '[data-testid^="sidebar-workspace-row-"]', expected, {
    subject: "workspace rows",
  });
}

async function expectTrackedWorkspaceOrder(
  page: Page,
  trackedIds: readonly string[],
  expectedIds: readonly string[],
) {
  const selector = trackedIds.map((id) => `[data-testid="${workspaceRowTestId(id)}"]`).join(", ");
  const expected = expectedIds.map((id) => workspaceRowTestId(id));
  await expectDomTestIdOrder(page, selector, expected, {
    subject: "tracked workspace rows",
  });
}

async function revealWorkspaces(list: Locator, action: `Show ${number} more` | "Show less") {
  await list.getByLabel(action, { exact: true }).click();
}

async function seedFinishedWorkspace(title: string): Promise<MockAgentWorkspace> {
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "sidebar-ungrouped-",
    title,
    initialPrompt: "Finish this turn.",
  });
  await workspace.client.waitForFinish(workspace.agentId, FINISH_MS);
  return workspace;
}

async function waitForPendingQuestion(workspace: MockAgentWorkspace): Promise<void> {
  await expect
    .poll(
      async () => {
        const snapshot = await workspace.client.fetchAgent({ agentId: workspace.agentId });
        return snapshot?.agent.pendingPermissions.length ?? 0;
      },
      { timeout: FINISH_MS },
    )
    .toBeGreaterThan(0);
}

async function expectFlatListOrder(page: Page, workspaces: MockAgentWorkspace[]): Promise<void> {
  const list = page.getByTestId("sidebar-status-group-rows-all");
  const expected = workspaces.map((workspace) => workspaceRowTestId(workspace.workspaceId));
  await expectDomTestIdOrder(list, '[data-testid^="sidebar-workspace-row-"]', expected, {
    subject: "flat ungrouped workspace list",
    timeout: 30_000,
  });
}

async function readArchivedPanelRowTestIds(panel: Locator): Promise<string[]> {
  return panel
    .locator(archivedRowSelector())
    .evaluateAll((elements) =>
      elements.map((element) => element.getAttribute("data-testid") ?? ""),
    );
}

async function expectWarmArchivedOpen(
  page: Page,
  expectedRowTestIds: readonly string[],
  heldLists: readonly HeldArchiveAnswers[],
): Promise<void> {
  const panel = page.getByTestId("command-center-panel");
  for (const list of heldLists) list.hold();
  try {
    await openArchivedTabFromSidebarFooter(page);
    await expect(panel.getByTestId("command-center-archived-skeleton")).toHaveCount(0);
    await expectDomTestIdOrder(panel, archivedRowSelector(), expectedRowTestIds, {
      subject: "warm archived rows",
      timeout: 30_000,
    });
  } finally {
    for (const list of heldLists) list.release();
  }
}

async function openNoProjectWorkspace(page: Page, workspace: NoProjectWorkspace): Promise<void> {
  await noProjectSidebarRow(page, workspace).click();
  await expect(page.getByTestId("workspace-header-title").filter({ visible: true })).toHaveText(
    workspace.title,
    { timeout: 30_000 },
  );
}

async function runProjectAndPinnedReorderJourney(page: Page): Promise<void> {
  const firstProject = await seedWorkspace({ repoPrefix: "sidebar-reorder-first-" });
  const secondProject = await seedWorkspace({ repoPrefix: "sidebar-reorder-second-" });
  await withCleanups(
    async () => {
      const secondWorkspace = await firstProject.client.createWorkspace({
        source: {
          kind: "directory",
          path: firstProject.repoPath,
          projectId: firstProject.projectId,
        },
        title: "Second workspace",
      });
      if (!secondWorkspace.workspace) {
        throw new Error(secondWorkspace.error ?? "Failed to seed a second workspace");
      }

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      const firstProjectTestId = `sidebar-project-row-${projectEquivalenceViewKey(firstProject.projectKey)}`;
      const secondProjectTestId = `sidebar-project-row-${projectEquivalenceViewKey(secondProject.projectKey)}`;
      await quickDragFirstRowAfterSecond(
        page,
        `[data-testid="${firstProjectTestId}"], [data-testid="${secondProjectTestId}"]`,
        [secondProjectTestId, firstProjectTestId],
      );

      const firstWorkspaceTestId = workspaceRowTestId(firstProject.workspaceId);
      const secondWorkspaceTestId = workspaceRowTestId(secondWorkspace.workspace.id);
      const ordinarySelector = `[data-testid="${firstWorkspaceTestId}"], [data-testid="${secondWorkspaceTestId}"]`;
      await expectDomTestIdOrder(page, ordinarySelector, [
        secondWorkspaceTestId,
        firstWorkspaceTestId,
      ]);
      await dragWithoutReordering(page, ordinarySelector, [
        secondWorkspaceTestId,
        firstWorkspaceTestId,
      ]);

      await firstProject.client.setWorkspacePinned(firstProject.workspaceId, true);
      await secondProject.client.setWorkspacePinned(secondProject.workspaceId, true);
      const secondProjectWorkspaceTestId = workspaceRowTestId(secondProject.workspaceId);
      const pinnedSelector = `[data-testid="${firstWorkspaceTestId}"], [data-testid="${secondProjectWorkspaceTestId}"]`;
      await expectDomTestIdOrder(page.getByTestId("sidebar-pinned-section"), pinnedSelector, [
        secondProjectWorkspaceTestId,
        firstWorkspaceTestId,
      ]);
      await quickDragFirstRowAfterSecond(
        page.getByTestId("sidebar-pinned-section"),
        pinnedSelector,
        [firstWorkspaceTestId, secondProjectWorkspaceTestId],
      );
    },
    () => [() => firstProject.cleanup(), () => secondProject.cleanup()],
  );
}

async function runSortAndManualOrderJourney(page: Page): Promise<void> {
  const seed = await seedWorkspace({ repoPrefix: "sidebar-sort-" });
  await withCleanups(
    async () => {
      const newer = await seed.client.createWorkspace({
        source: { kind: "directory", path: seed.repoPath, projectId: seed.projectId },
        title: "Newer workspace",
      });
      if (!newer.workspace) throw new Error(newer.error ?? "Workspace creation failed");

      const agent = await seed.client.createAgent({
        provider: "mock",
        cwd: seed.repoPath,
        workspaceId: seed.workspaceId,
        modeId: "load-test",
        model: "e2e-fast-stream",
        title: "Ordering agent",
      });
      const newerAgent = await seed.client.createAgent({
        provider: "mock",
        cwd: seed.repoPath,
        workspaceId: newer.workspace.id,
        modeId: "load-test",
        model: "e2e-fast-stream",
        title: "Newer agent",
      });

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      const oldKey = `${getServerId()}:${seed.workspaceId}`;
      const newKey = `${getServerId()}:${newer.workspace.id}`;
      const oldRowId = workspaceRowTestId(seed.workspaceId);
      const newRowId = workspaceRowTestId(newer.workspace.id);
      const rowSelector = `[data-testid="${oldRowId}"], [data-testid="${newRowId}"]`;

      await test.step("Created order ignores prompts while Last prompt follows submissions and survives tab archive", async () => {
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);
        await promptWorkspace(seed, agent.id);
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);

        await selectWorkspaceSort(page, "Last prompt");
        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);

        await promptWorkspace(seed, newerAgent.id);
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);

        await promptWorkspace(seed, agent.id);
        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);

        await seed.client.archiveAgent(agent.id);
        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);

        await reconnectSidebar(page);
        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);

        await selectWorkspaceSort(page, "Created");
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);

        await selectSidebarStatusGrouping(page);
        await expectNoWorkspaceSortChoice(page);
        await selectSidebarGrouping(page, "project");
      });

      await test.step("Manual restores pre-beta order and keeps drag order across sorting and reloads", async () => {
        await restorePreBetaOrder(page, projectEquivalenceViewKey(seed.projectKey), [
          oldKey,
          newKey,
        ]);
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);

        await openSidebarNavSettings(page);
        await page.getByRole("button", { name: "Grouping: Project" }).click();
        await page.getByRole("menuitem", { name: "Status", exact: true }).click();
        await expect(page.getByRole("button", { name: "Workspace sort: Created" })).toBeDisabled();
        await page.getByRole("button", { name: "Grouping: Status" }).click();
        await page.getByRole("menuitem", { name: "Project", exact: true }).click();
        await page.getByRole("button", { name: "Workspace sort: Created" }).click();
        await page.getByRole("menuitem", { name: "Manual", exact: true }).click();
        await leaveSettings(page);
        await page.getByLabel("Display preferences", { exact: true }).click();
        await expect(page.getByRole("menuitem", { name: /^Sort/ })).toContainText("Manual");
        await page.keyboard.press("Escape");

        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);

        await selectWorkspaceSort(page, "Created");
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);
        await selectWorkspaceSort(page, "Last prompt");
        await selectWorkspaceSort(page, "Manual");
        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);

        await quickDragFirstRowAfterSecond(page, rowSelector, [newRowId, oldRowId]);
        await reconnectSidebar(page);
        await expectDomTestIdOrder(page, rowSelector, [newRowId, oldRowId]);

        await quickDragFirstRowAfterSecond(page, rowSelector, [oldRowId, newRowId]);
        await selectWorkspaceSort(page, "Created");
        await reconnectSidebar(page);
        await selectWorkspaceSort(page, "Manual");
        await expectDomTestIdOrder(page, rowSelector, [oldRowId, newRowId]);
        await openSidebarNavSettings(page);
        await expect(page.getByRole("button", { name: "Workspace sort: Manual" })).toBeVisible();

        await leaveSettings(page);
        await selectSidebarGrouping(page, "none");
        await openSidebarNavSettings(page);
        await expect(page.getByRole("button", { name: "Grouping: None" })).toBeVisible();
        await page.getByRole("button", { name: "Workspace sort: Created" }).click();
        await expect(page.getByRole("menuitem", { name: "Manual", exact: true })).toHaveCount(0);
        await page.getByRole("menuitem", { name: "Status change", exact: true }).click();
        await page.getByRole("button", { name: "Grouping: None" }).click();
        await page.getByRole("menuitem", { name: "Project", exact: true }).click();
        await expect(page.getByRole("button", { name: "Workspace sort: Created" })).toBeVisible();
        await page.getByRole("button", { name: "Grouping: Project" }).click();
        await page.getByRole("menuitem", { name: "None", exact: true }).click();
        await expect(
          page.getByRole("button", { name: "Workspace sort: Status change" }),
        ).toBeVisible();
      });
    },
    () => [() => seed.cleanup()],
  );
}

async function runCompactGroupOverflowJourney(page: Page): Promise<void> {
  const cleanups: Array<() => Promise<unknown>> = [];
  await withCleanups(
    async () => {
      const { seed, ids, agent } = await seedCompactProject(cleanups);
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      const { list, rows, group, project } = compactProjectRows(page, seed);

      await test.step("active overflow appears without intervening Done rows", async () => {
        await expectWorkspaceOrder(list, ids.slice(0, 7));
        await seed.client.sendAgentMessage(agent.id, "show active overflow");
        await expectWorkspaceOrder(list, [...ids.slice(0, 7), ids[11]!]);
        await seed.client.waitForFinish(agent.id, 15_000);
        await expectWorkspaceOrder(list, [...ids.slice(0, 7), ids[11]!]);
        await seed.client.clearWorkspaceAttention(seed.workspaceId);
        await expectWorkspaceOrder(list, ids.slice(0, 7));
      });

      await test.step("reveal follows current sort and survives collapse", async () => {
        await revealWorkspaces(group, "Show 5 more");
        await expectWorkspaceOrder(list, ids);
        await expect(group.getByLabel("Show less", { exact: true })).toBeVisible();

        await project.click();
        await expect(rows).toHaveCount(0);
        await project.click();
        await expectWorkspaceOrder(list, ids);

        await seed.client.sendAgentMessage(agent.id, "expanded overflow");
        await seed.client.waitForFinish(agent.id, 15_000);
        await seed.client.clearWorkspaceAttention(seed.workspaceId);
        await expectWorkspaceOrder(list, ids);

        await selectWorkspaceSort(page, "Last prompt");
        await expectWorkspaceOrder(list, [ids[11]!, ...ids.slice(0, 11)]);

        await revealWorkspaces(group, "Show less");
        await expectWorkspaceOrder(list, [ids[11]!, ...ids.slice(0, 6)]);

        await selectWorkspaceSort(page, "Created");
        await expectWorkspaceOrder(list, ids.slice(0, 7));
        await expect(workspaceRow(list, ids[8]!)).toHaveCount(0);
        await expect(group.getByLabel("Show 5 more", { exact: true })).toBeVisible();

        await reconnectSidebar(page);
        await expectWorkspaceOrder(list, ids.slice(0, 7));
      });

      await test.step("status grouping reveals Done rows and keeps every active row", async () => {
        await selectSidebarStatusGrouping(page);
        const done = page.getByTestId("sidebar-status-group-rows-done");
        const doneRows = done.locator('[data-testid^="sidebar-workspace-row-"]');
        await expect(doneRows).toHaveCount(7);

        await revealWorkspaces(done, "Show 5 more");
        await expect(doneRows).toHaveCount(12);

        await seed.client.sendAgentMessage(agent.id, "status overflow");
        await seed.client.waitForFinish(agent.id, 15_000);
        await expect(
          page
            .getByTestId("sidebar-status-group-rows-attention")
            .getByText("Oldest workspace", { exact: true }),
        ).toBeVisible();
        await expect(doneRows).toHaveCount(11);

        await seed.client.clearWorkspaceAttention(seed.workspaceId);
        await expect(doneRows).toHaveCount(12);

        await revealWorkspaces(done, "Show less");
        await expect(doneRows).toHaveCount(7);

        const activeAgents: Array<{ id: string }> = [];
        for (const workspaceId of ids.slice(0, 8)) {
          activeAgents.push(
            await seed.client.createAgent({
              provider: "mock",
              model: "e2e-fast-stream",
              modeId: "load-test",
              cwd: seed.repoPath,
              workspaceId,
              title: "Active overflow agent",
            }),
          );
        }
        await Promise.all(
          activeAgents.map((item) => seed.client.sendAgentMessage(item.id, "active bucket")),
        );
        await Promise.all(activeAgents.map((item) => seed.client.waitForFinish(item.id, 15_000)));

        const attention = page.getByTestId("sidebar-status-group-rows-attention");
        await expect(attention.locator('[data-testid^="sidebar-workspace-row-"]')).toHaveCount(8);
        await expect(attention.getByLabel(/^Show \d+ more$/)).toHaveCount(0);

        for (const workspaceId of ids.slice(0, 8)) {
          await seed.client.clearWorkspaceAttention(workspaceId);
        }
        await expect(doneRows).toHaveCount(7);

        await selectSidebarGrouping(page, "project");
        await expectWorkspaceOrder(list, ids.slice(0, 7));
      });

      await test.step("collapsed groups lead with the open workspace instead of hiding it behind Show more", async () => {
        await selectWorkspaceSort(page, "Created");
        await expectWorkspaceOrder(list, ids.slice(0, 7));
        await revealWorkspaces(group, "Show 5 more");
        await openWorkspaceFromSidebar(page, ids[9]!);
        await expectWorkspaceOrder(list, ids);

        await revealWorkspaces(group, "Show less");
        await expectWorkspaceOrder(list, [ids[9]!, ...ids.slice(0, 7)]);
        await expect(workspaceRow(page, ids[9]!)).toHaveAttribute("aria-selected", "true");

        await reconnectSidebar(page);
        await expectWorkspaceOrder(list, [ids[9]!, ...ids.slice(0, 7)]);
        await expect(workspaceRow(page, ids[9]!)).toHaveAttribute("aria-selected", "true");

        await openWorkspaceFromSidebar(page, ids[2]!);
        await expectWorkspaceOrder(list, ids.slice(0, 7));
        await expect(workspaceRow(page, ids[2]!)).toHaveAttribute("aria-selected", "true");
      });

      await test.step("a Manual drag in a collapsed group keeps the open workspace's saved place", async () => {
        const projectKey = projectEquivalenceViewKey(seed.projectKey);
        await restorePreBetaOrder(
          page,
          projectKey,
          ids.map((id) => `${getServerId()}:${id}`),
        );
        await selectWorkspaceSort(page, "Manual");
        const toggle = page.getByTestId(`sidebar-project-show-more-${projectKey}`);

        await expectTrackedWorkspaceOrder(page, ids, ids.slice(0, 7));
        await toggle.click();
        await openWorkspaceFromSidebar(page, ids[9]!);
        await toggle.click();
        await expectTrackedWorkspaceOrder(page, ids, [ids[9]!, ...ids.slice(0, 7)]);

        await scrollLiveList(page, "top");
        const row0 = workspaceRowTestId(ids[0]!);
        const row1 = workspaceRowTestId(ids[1]!);
        await quickDragFirstRowAfterSecond(
          page,
          `[data-testid="${row0}"], [data-testid="${row1}"]`,
          [row1, row0],
          { expectOpensRow: true },
        );
        await expectTrackedWorkspaceOrder(page, ids, [ids[1]!, ids[0]!, ...ids.slice(2, 7)]);

        await reconnectSidebar(page);
        await expectTrackedWorkspaceOrder(page, ids, [ids[1]!, ids[0]!, ...ids.slice(2, 7)]);
        await toggle.click();
        await expectTrackedWorkspaceOrder(page, ids, [ids[1]!, ids[0]!, ...ids.slice(2)]);
      });
    },
    () => cleanups,
  );
}

async function runLongListJourney(page: Page): Promise<void> {
  const list = await seedLargeSidebarList(64);
  await withCleanups(
    async () => {
      const first = list.projects[0]!;
      const last = list.projects.at(-1)!;
      const beforeLast = list.projects.at(-2)!;
      // High enough on the last screen for its menu to open at the pointer.
      const nearLast = list.projects.at(-6)!;
      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await test.step("only the groups and rows near the visible part of the list are mounted", async () => {
        await expectInSidebar(page, first);
        await expectNotMounted(page, last);

        await scrollLiveList(page, "end");
        await expectInSidebar(page, last);
        await expectNotMounted(page, first);
      });

      await test.step("collapsing the sidebar unmounts every row, and reopening returns to the same place", async () => {
        await page.keyboard.press("ControlOrMeta+b");
        await expect(page.locator('[data-testid^="sidebar-workspace-row-"]')).toHaveCount(0);
        await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);

        await page.keyboard.press("ControlOrMeta+b");
        await expectInSidebar(page, last);
        await expectNotMounted(page, first);
      });

      await test.step("groups fold, reveal, and reorder at the far end of the list", async () => {
        await largeListProjectRow(page, last).click();
        await expect(largeListWorkspaceRow(page, last)).toHaveCount(0);
        await largeListProjectRow(page, last).click();
        await expect(largeListWorkspaceRow(page, last)).toBeInViewport();

        const lastRowId = `sidebar-project-row-${projectEquivalenceViewKey(last.projectKey)}`;
        const beforeLastRowId = `sidebar-project-row-${projectEquivalenceViewKey(beforeLast.projectKey)}`;
        await quickDragFirstRowAfterSecond(
          page,
          `[data-testid="${lastRowId}"], [data-testid="${beforeLastRowId}"]`,
          [lastRowId, beforeLastRowId],
        );
      });

      await test.step("a row's menu renames it, and the open rename outlives scrolling away", async () => {
        await openWorkspaceContextMenu(page, nearLast.workspaceId);
        await page.getByRole("menuitem", { name: "Rename workspace" }).click();
        const titleField = largeListWorkspaceRow(page, nearLast).getByRole("textbox");
        await titleField.fill("Renamed at the end");
        await scrollLiveList(page, "top");
        await expectInSidebar(page, first);
        await titleField.press("Enter");
        await scrollLiveList(page, "end");
        await expect(largeListWorkspaceRow(page, nearLast)).toContainText("Renamed at the end");
      });

      await test.step("keyboard navigation opens workspaces whose rows are not mounted", async () => {
        await openWorkspaceFromSidebar(page, beforeLast.workspaceId);
        await expectNotMounted(page, first);
        await page.keyboard.press("Alt+BracketRight");
        await expect(page).toHaveURL(new RegExp(`/workspace/${first.workspaceId}`));
        await page.keyboard.press("Alt+BracketLeft");
        await expect(page).toHaveURL(new RegExp(`/workspace/${beforeLast.workspaceId}`));
      });

      await test.step("a project's menu and its new workspace button work", async () => {
        await openProjectContextMenu(page, projectEquivalenceViewKey(nearLast.projectKey));
        await page.getByRole("menuitem", { name: "Open project settings" }).click();
        await expect(page).toHaveURL(/\/settings\/hosts\/[^/]+\/projects\//);
        await page.goBack();
        await scrollLiveList(page, "end");
        await openNewWorkspaceComposer(page, {
          projectKey: last.projectKey,
          projectDisplayName: last.name,
        });
      });
    },
    () => [() => list.cleanup()],
  );
}

async function runUngroupedFlatListJourney(page: Page): Promise<void> {
  const first = await seedFinishedWorkspace("First");
  const second = await seedFinishedWorkspace("Second");
  const third = await seedFinishedWorkspace("Third");
  await withCleanups(
    async () => {
      await gotoAppShell(page);
      await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
        timeout: 30_000,
      });

      await test.step("Project grouping keeps stored Manual sort across a visit to None", async () => {
        await selectSidebarSort(page, "manual");
        expect(await readSidebarSortValue(page)).toContain("Manual");

        await selectSidebarGrouping(page, "none");
        await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        await selectSidebarGrouping(page, "project");
        await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        expect(await readSidebarSortValue(page)).toContain("Manual");
      });

      await test.step("Group: None renders one flat list with Pinned above and maps Manual to Created", async () => {
        await selectSidebarGrouping(page, "none");
        await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        await pinWorkspaceFromSidebar(page, third.workspaceId);
        await expect(
          page
            .getByTestId("sidebar-pinned-section")
            .getByTestId(workspaceRowTestId(third.workspaceId)),
        ).toBeVisible({ timeout: 30_000 });
        await expect(page.locator('[data-testid^="sidebar-status-group-attention"]')).toHaveCount(
          0,
        );
        await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);
        await expectFlatListOrder(page, [second, first]);

        expect(await listOfferedSidebarSorts(page)).toEqual([
          "created",
          "lastPrompt",
          "status",
          "statusChange",
        ]);
        expect(await readSidebarSortValue(page)).toContain("Created");
      });

      await test.step("Last prompt and Status change reorder the flat list and survive reload", async () => {
        await first.client.sendAgentMessage(first.agentId, "Finish this turn again.");
        await first.client.waitForFinish(first.agentId, FINISH_MS);
        await selectSidebarSort(page, "lastPrompt");
        await expectFlatListOrder(page, [first, second]);

        await selectSidebarSort(page, "statusChange");
        await second.client.clearWorkspaceAttention(second.workspaceId);
        await expectFlatListOrder(page, [second, first]);
        await first.client.clearWorkspaceAttention(first.workspaceId);
        await expectFlatListOrder(page, [first, second]);

        await page.reload();
        await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        expect(await readSidebarSortValue(page)).toContain("Status change");
        await expectFlatListOrder(page, [first, second]);
      });

      await test.step("Project grouping maps unknown sort to Created and Status offers no sort", async () => {
        await selectSidebarGrouping(page, "project");
        await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        expect(await listOfferedSidebarSorts(page)).toEqual(["manual", "created", "lastPrompt"]);
        expect(await readSidebarSortValue(page)).toContain("Created");

        await selectSidebarGrouping(page, "status");
        await expect(page.getByTestId("sidebar-status-group-done")).toBeVisible({
          timeout: 30_000,
        });
        expect(await readSidebarSortValue(page)).toBeNull();
      });
    },
    () => [() => first.cleanup(), () => second.cleanup(), () => third.cleanup()],
  );
}

async function runUngroupedStatusSortJourney(page: Page): Promise<void> {
  const seeded: MockAgentWorkspace[] = [];
  await withCleanups(
    async () => {
      const doneOlder = await seedFinishedWorkspace("Done older");
      seeded.push(doneOlder);
      await doneOlder.client.clearWorkspaceAttention(doneOlder.workspaceId);
      const doneNewer = await seedFinishedWorkspace("Done newer");
      seeded.push(doneNewer);
      await doneNewer.client.clearWorkspaceAttention(doneNewer.workspaceId);
      const attention = await seedFinishedWorkspace("Ready to review");
      seeded.push(attention);
      const failed = await seedMockAgentWorkspace({
        repoPrefix: "sidebar-ungrouped-",
        title: "Failed",
        initialPrompt: "Emit a synthetic turn failure.",
      });
      seeded.push(failed);
      await failed.client.waitForFinish(failed.agentId, FINISH_MS);
      const needsInput = await seedMockAgentWorkspace({
        repoPrefix: "sidebar-ungrouped-",
        title: "Needs input",
        initialPrompt: "Emit synthetic questions.",
      });
      seeded.push(needsInput);
      await waitForPendingQuestion(needsInput);
      const pinned = await seedFinishedWorkspace("Pinned");
      seeded.push(pinned);

      await gotoAppShell(page);
      await expect(page.getByTestId("sidebar-project-workspace-list-scroll")).toBeVisible({
        timeout: 30_000,
      });

      const running = await seedMockAgentWorkspace({
        repoPrefix: "sidebar-ungrouped-",
        title: "Working",
        initialPrompt: "Hold a running shell tool call for 120000ms.",
      });
      seeded.push(running);
      const waiting = await seedMockAgentWorkspace({
        repoPrefix: "sidebar-ungrouped-",
        title: "Waiting",
        initialPrompt: "Please start a background shell command for 120000ms.",
      });
      seeded.push(waiting);
      await running.client.waitForAgentUpsert(
        running.agentId,
        (snapshot) => snapshot.status === "running",
        FINISH_MS,
      );
      await waiting.client.waitForFinish(waiting.agentId, FINISH_MS);

      const waitingCount = page.getByTestId(
        `sidebar-workspace-waiting-count-${getServerId()}:${waiting.workspaceId}`,
      );

      await test.step("waiting count shows in both Status and Group: None", async () => {
        await selectSidebarGrouping(page, "status");
        await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        await expect(waitingCount).toBeVisible({ timeout: 30_000 });

        await selectSidebarGrouping(page, "none");
        await expect(page.getByTestId("sidebar-status-group-rows-all")).toBeVisible({
          timeout: 30_000,
        });
        await expect(waitingCount).toBeVisible({ timeout: 30_000 });
      });

      await test.step("Status sort orders flat rows, updates live, and persists across reload", async () => {
        await pinWorkspaceFromSidebar(page, pinned.workspaceId);
        await selectSidebarSort(page, "status");

        await expect(page.locator('[data-testid^="sidebar-status-group-attention"]')).toHaveCount(
          0,
        );
        await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);
        await expectFlatListOrder(page, [
          needsInput,
          failed,
          attention,
          running,
          waiting,
          doneNewer,
          doneOlder,
        ]);

        await attention.client.clearWorkspaceAttention(attention.workspaceId);
        await expectFlatListOrder(page, [
          needsInput,
          failed,
          running,
          waiting,
          attention,
          doneNewer,
          doneOlder,
        ]);

        await doneOlder.client.sendAgentMessage(doneOlder.agentId, "Emit synthetic questions.");
        await waitForPendingQuestion(doneOlder);
        await expectFlatListOrder(page, [
          doneOlder,
          needsInput,
          failed,
          running,
          waiting,
          attention,
          doneNewer,
        ]);

        await page.reload();
        await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({
          timeout: 30_000,
        });
        expect(await readSidebarSortValue(page)).toContain("Status");
        await expectFlatListOrder(page, [
          doneOlder,
          needsInput,
          failed,
          running,
          waiting,
          attention,
          doneNewer,
        ]);
      });
    },
    () => seeded.map((workspace) => () => workspace.cleanup()),
  );
}

async function runModelBJourney(page: Page): Promise<void> {
  const cleanups: Array<() => Promise<unknown>> = [];
  await withCleanups(
    async () => {
      const gitProject = await seedWorkspace({ repoPrefix: "model-b-git-" });
      cleanups.push(() => gitProject.cleanup());
      const nonGitProject = await seedWorkspace({ repoPrefix: "model-b-nongit-", git: false });
      cleanups.push(() => nonGitProject.cleanup());

      const gitSecond = await gitProject.client.createWorkspace({
        source: {
          kind: "directory",
          path: gitProject.repoPath,
          projectId: gitProject.projectId,
        },
        title: "Git second",
      });
      const nonGitSecond = await nonGitProject.client.createWorkspace({
        source: {
          kind: "directory",
          path: nonGitProject.repoPath,
          projectId: nonGitProject.projectId,
        },
        title: "Non-git second",
      });
      if (!gitSecond.workspace || !nonGitSecond.workspace) {
        throw new Error("Failed to seed Model B sibling workspaces");
      }

      await test.step("git and non-git projects render as expandable parents with per-row New workspace icons", async () => {
        await gotoAppShell(page);
        await waitForSidebarHydration(page);

        await expect(projectRow(page, gitProject.projectKey)).toBeVisible({ timeout: 30_000 });
        await expect(projectRow(page, nonGitProject.projectKey)).toBeVisible({ timeout: 30_000 });

        await expect(workspaceRow(page, gitProject.workspaceId)).toBeVisible({ timeout: 30_000 });
        await expect(workspaceRow(page, gitSecond.workspace!.id)).toBeVisible({ timeout: 30_000 });
        await expect(workspaceRow(page, nonGitProject.workspaceId)).toBeVisible({
          timeout: 30_000,
        });
        await expect(workspaceRow(page, nonGitSecond.workspace!.id)).toBeVisible({
          timeout: 30_000,
        });

        await projectRow(page, gitProject.projectKey).hover();
        await expect(projectNewWorktreeIcon(page, gitProject.projectKey)).toBeVisible({
          timeout: 30_000,
        });
        await projectRow(page, nonGitProject.projectKey).hover();
        await expect(projectNewWorktreeIcon(page, nonGitProject.projectKey)).toBeVisible({
          timeout: 30_000,
        });
        await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible({
          timeout: 30_000,
        });
      });

      await test.step("no tab, agent, or terminal ever renders as a sidebar row", async () => {
        const mockAgent = await gitProject.client.createAgent({
          provider: "mock",
          cwd: gitProject.repoPath,
          workspaceId: gitProject.workspaceId,
          title: "Leaf agent",
          model: "e2e-fast-stream",
          modeId: "load-test",
        });
        await gotoWorkspace(page, gitProject.workspaceId);
        await expect(
          page.getByTestId(`workspace-tab-agent_${mockAgent.id}`).filter({ visible: true }),
        ).toBeVisible();

        await clickNewTerminal(page);
        await expect(
          page
            .locator('[data-testid^="workspace-tab-terminal_"]')
            .filter({ visible: true })
            .first(),
        ).toBeVisible({ timeout: 30_000 });

        const sidebar = page
          .getByTestId("sidebar-project-workspace-list-scroll")
          .filter({ visible: true })
          .first();
        await expect(workspaceRow(page, gitProject.workspaceId).first()).toBeVisible({
          timeout: 30_000,
        });
        await expect(sidebar.locator('[data-testid^="workspace-tab-"]')).toHaveCount(0);
        await expect(sidebar.locator('[data-testid^="sidebar-agent-row-"]')).toHaveCount(0);
        await expect(sidebar.locator('[data-testid^="sidebar-terminal-row-"]')).toHaveCount(0);
      });

      await test.step("status grouping shows only workspace rows and moves a single row when its status changes", async () => {
        const activeMock = await seedMockAgentWorkspace({
          repoPrefix: "model-b-status-active-",
          title: "Working workspace",
          initialPrompt: "stay busy",
          model: "one-minute-stream",
        });
        cleanups.push(() => activeMock.cleanup());

        await selectSidebarStatusGrouping(page);
        const sidebar = page
          .getByTestId("sidebar-status-list-scroll")
          .filter({ visible: true })
          .first();

        await expect(page.getByTestId("sidebar-status-group-done")).toBeVisible({
          timeout: 30_000,
        });
        await expect(page.getByTestId("sidebar-status-group-running")).toBeVisible({
          timeout: 60_000,
        });
        await expect(workspaceRow(page, gitProject.workspaceId).first()).toBeVisible({
          timeout: 30_000,
        });
        await expect(workspaceRow(page, activeMock.workspaceId).first()).toBeVisible({
          timeout: 60_000,
        });
        await expect(workspaceRow(page, gitProject.workspaceId).first()).toHaveAccessibleName(
          `${gitProject.projectDisplayName}, ${gitProject.workspaceName}`,
        );
        await expect(workspaceRow(page, activeMock.workspaceId).first()).toHaveAccessibleName(
          /Working$/,
        );

        await expect(sidebar.locator('[data-testid^="workspace-tab-"]')).toHaveCount(0);

        for (const workspaceId of [gitProject.workspaceId, activeMock.workspaceId]) {
          await expect(
            page.getByTestId(`sidebar-row-project-icon-${getServerId()}:${workspaceId}`).first(),
          ).toBeVisible({ timeout: 60_000 });
        }

        const workingRows = page.getByTestId("sidebar-status-group-rows-running");
        const doneRows = page.getByTestId("sidebar-status-group-rows-done");
        await expect(
          workingRows.getByTestId(workspaceRowTestId(activeMock.workspaceId)),
        ).toBeVisible({ timeout: 60_000 });
        await expect(doneRows.getByTestId(workspaceRowTestId(gitProject.workspaceId))).toBeVisible({
          timeout: 30_000,
        });
        await expect(doneRows.getByTestId(workspaceRowTestId(activeMock.workspaceId))).toHaveCount(
          0,
        );
      });
    },
    () => cleanups,
  );
}

async function runArchivedTabLifecycleJourney(page: Page): Promise<void> {
  const repo = await seedRepo("Still working");
  await withCleanups(
    async () => {
      await forgetArchivedWorkspaces(repo.client);
      const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
      const receipts = await repo.addWorkspace("Receipt export");
      await archiveInOrder(repo.client, [billing, receipts]);
      await gotoAppShell(page);

      await test.step("Enter unarchives from the archived screen, never with the press that opened it", async () => {
        await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });
        await openCommandCenterWithShortcut(page);
        const panel = page.getByTestId("command-center-panel");
        await panel.getByTestId("command-center-input").fill("Receipt export");
        await expectArchivedList(panel, ["Receipt export"]);
        await page.keyboard.down("Enter");
        await expect(archivedWorkspaceName(page)).toHaveText("Receipt export", { timeout: 30_000 });
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await expect(unarchiveButton(page)).toContainText("Unarchive");
        await expect(liveRow(page, receipts)).toHaveCount(0);

        await page.keyboard.press("Enter");
        await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });

        await openArchivedTabFromSidebarFooter(page);
        await archivedResult(page, billing).click();
        await expect(panel).not.toBeVisible();
        await expect(archivedWorkspaceName(page)).toHaveText("Billing cleanup", {
          timeout: 30_000,
        });
        await page.keyboard.press("Enter");
        await expect(liveRow(page, billing)).toBeVisible({ timeout: 30_000 });
      });

      await test.step("no bottom sidebar archived group renders; footer button opens empty Archived tab", async () => {
        await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });
        await expect(page.getByTestId("sidebar-archived-group")).toHaveCount(0);
        await expect(page.getByTestId("sidebar-archived-section-header")).toHaveCount(0);

        const panel = await openArchivedTabFromSidebarFooter(page);
        await expectCommandCenterTab(panel, "Archived");
        await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
        await expect(panel.getByTestId("command-center-empty")).toHaveText(
          "No archived workspaces",
          { timeout: 30_000 },
        );
        await page.keyboard.press("Escape");
        await expect(panel).not.toBeVisible();
      });

      await test.step("lists archived workspaces latest first and navigates to a workspace with chats or recovery screen", async () => {
        await archiveInOrder(repo.client, [billing, receipts]);

        const panel = await openArchivedTabFromSidebarFooter(page);
        await expectCommandCenterTab(panel, "Archived");
        await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);

        await archivedResult(page, billing).click();
        await expectAppRoute(page, buildHostWorkspaceRoute(getServerId(), billing));

        await openArchivedTabFromSidebarFooter(page);
        await archivedResult(page, receipts).click();
        await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({
          timeout: 30_000,
        });
        await page.reload();
        await expect(page.getByTestId("workspace-recovery-action")).toBeVisible({
          timeout: 30_000,
        });

        await liveRow(page, repo.workspaceId).click();
      });

      await test.step("filters archived workspaces", async () => {
        const panel = await openArchivedTabFromSidebarFooter(page);
        await panel.getByTestId("command-center-input").fill("Billing");
        await expectArchivedList(panel, ["Billing cleanup"]);
        await page.keyboard.press("Escape");
      });

      await test.step("inline Unarchive handles errors, shows busy state, and restores without leaving Command Center", async () => {
        const answerHeldUnarchive = await refuseFirstUnarchiveAndHoldSecond(page);
        await page.reload();
        await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });

        const panel = await openArchivedTabFromSidebarFooter(page);
        await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);

        await unarchiveResultButton(page, billing).click();
        await expect(page.getByTestId("app-toast-message")).toHaveText("Test unarchive failure.");
        await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);

        await unarchiveResultButton(page, billing).click();
        await expect(unarchiveResultButton(page, billing)).toHaveAttribute("aria-disabled", "true");

        answerHeldUnarchive();
        await expect(liveRow(page, billing)).toBeVisible({ timeout: 30_000 });
        await expectArchivedList(panel, ["Receipt export"]);

        await unarchiveResultButton(page, receipts).click();
        await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });
        await expect(panel.getByTestId("command-center-empty")).toHaveText(
          "No archived workspaces",
          { timeout: 30_000 },
        );
      });
    },
    () => [() => repo.cleanup()],
  );
}

async function runArchivedTabWholeListJourney(page: Page): Promise<void> {
  const repo = await seedRepo("Still working");
  await withCleanups(
    async () => {
      await forgetArchivedWorkspaces(repo.client);
      const workspace = { cwd: repo.repoPath, workspaceId: repo.workspaceId };
      await createMockIdleAgent(repo.client, { ...workspace, title: "Live agent" });
      const [alphaArchived] = await seedArchivedAgents(repo.client, {
        ...workspace,
        titles: ["Archived alpha"],
      });
      const archivedWorkspaces = [
        await repo.addWorkspace("Billing cleanup"),
        await repo.addWorkspace("Receipt export"),
      ];
      await archiveInOrder(repo.client, archivedWorkspaces);
      const other = await repo.addWorkspace("Other active");
      const otherWorkspace = { cwd: repo.repoPath, workspaceId: other };
      await createMockIdleAgent(repo.client, { ...otherWorkspace, title: "Other live" });
      const [otherArchived] = await seedArchivedAgents(repo.client, {
        ...otherWorkspace,
        titles: ["Other archived"],
      });

      const agents = await holdArchivedListAnswers(page, "archived-agents");
      const workspaces = await holdArchivedListAnswers(page, "archived-workspaces");
      workspaces.hold();
      agents.hold();
      await page.goto(buildHostWorkspaceRoute(getServerId(), repo.workspaceId));
      await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 60_000 });
      const panel = page.getByTestId("command-center-panel");
      const expectedSettled = [
        `command-center-archived-agent-${alphaArchived!.id}`,
        `command-center-workspace-${getServerId()}:${archivedWorkspaces[1]}`,
        `command-center-workspace-${getServerId()}:${archivedWorkspaces[0]}`,
      ];

      async function openArchivedCold(lateAnswers: readonly HeldArchiveAnswers[]) {
        for (const list of lateAnswers) list.hold();
        await openArchivedTabFromSidebarFooter(page);
        for (const list of lateAnswers) {
          await expect(panel.getByTestId("command-center-archived-skeleton")).toBeVisible();
          await expect(panel.locator(archivedRowSelector())).toHaveCount(0);
          await list.releaseAndWait();
        }
        await expect(panel.getByTestId("command-center-archived-skeleton")).toHaveCount(0, {
          timeout: 30_000,
        });
        await expect(archivedResult(page, archivedWorkspaces[0]!)).toBeVisible({ timeout: 30_000 });
        return readArchivedPanelRowTestIds(panel);
      }

      async function closeArchived() {
        await page.keyboard.press("Escape");
        await expect(panel).not.toBeVisible();
      }

      await test.step("cold: workspaces answer first and still wait for archived agents", async () => {
        const rows = await openArchivedCold([workspaces, agents]);
        expect(rows).toEqual(expectedSettled);
        await closeArchived();
      });

      await test.step("warm: opens on the list it showed last, with no skeleton", async () => {
        await expectWarmArchivedOpen(page, expectedSettled, [workspaces, agents]);
      });

      await test.step("clearing a query returns to the whole list", async () => {
        await panel.getByTestId("command-center-input").fill("Receipt");
        await expect(archivedResult(page, archivedWorkspaces[0]!)).toBeHidden();
        await panel.getByTestId("command-center-input").fill("");
        await expectDomTestIdOrder(panel, archivedRowSelector(), expectedSettled, {
          subject: "cleared archived list",
          timeout: 30_000,
        });
        await closeArchived();
      });

      await test.step("a new live agent leaves the archive warm with no skeleton", async () => {
        const live = await createMockIdleAgent(repo.client, {
          ...workspace,
          title: "Another live agent",
        });
        await expect(page.getByTestId(`workspace-tab-agent_${live.id}`)).toBeVisible({
          timeout: 30_000,
        });
        await expectWarmArchivedOpen(page, expectedSettled, [workspaces, agents]);
        await closeArchived();
      });

      let betaArchivedId = "";
      await test.step("an agent archived while closed is in the warm list", async () => {
        const beta = await createMockIdleAgent(repo.client, {
          ...workspace,
          title: "Archived beta",
        });
        betaArchivedId = beta.id;
        await expect(page.getByTestId(`workspace-tab-agent_${beta.id}`)).toBeVisible({
          timeout: 30_000,
        });
        await repo.client.archiveAgent(beta.id);
        await expect(page.getByTestId(`workspace-tab-agent_${beta.id}`)).toHaveCount(0, {
          timeout: 30_000,
        });
        await expectWarmArchivedOpen(
          page,
          [`command-center-archived-agent-${beta.id}`, ...expectedSettled],
          [workspaces, agents],
        );
        await closeArchived();
      });

      await test.step("a workspace archived while closed is in the warm list", async () => {
        const fresh = await repo.addWorkspace("Fresh archive");
        await expect(liveRow(page, fresh)).toBeVisible({ timeout: 30_000 });
        await archiveInOrder(repo.client, [fresh]);
        await expect(liveRow(page, fresh)).toHaveCount(0, { timeout: 30_000 });
        await expectWarmArchivedOpen(
          page,
          [
            `command-center-archived-agent-${betaArchivedId}`,
            `command-center-archived-agent-${alphaArchived!.id}`,
            `command-center-workspace-${getServerId()}:${fresh}`,
            `command-center-workspace-${getServerId()}:${archivedWorkspaces[1]}`,
            `command-center-workspace-${getServerId()}:${archivedWorkspaces[0]}`,
          ],
          [workspaces, agents],
        );
        await closeArchived();
      });

      await test.step("another workspace never shows the last workspace's archived agents", async () => {
        agents.hold();
        await liveRow(page, other).click();
        await expect(liveRow(page, other)).toHaveAttribute("aria-selected", "true");
        const rows = await openArchivedCold([agents]);
        expect(rows.filter((row) => row.startsWith("command-center-archived-agent-"))).toEqual([
          `command-center-archived-agent-${otherArchived!.id}`,
        ]);
      });
    },
    () => [() => repo.cleanup()],
  );
}

async function runArchiveFailureJourney(page: Page): Promise<void> {
  const repo = await seedRepo("Still working");
  await withCleanups(
    async () => {
      await forgetArchivedWorkspaces(repo.client);
      const crowded = await repo.addWorkspace("Crowded archive");
      await Promise.all(
        Array.from({ length: 51 }, (_, index) =>
          createMockIdleAgent(repo.client, {
            cwd: repo.repoPath,
            workspaceId: crowded,
            title: `Chat ${index}`,
          }),
        ),
      );
      const receipts = await repo.addWorkspace("Receipt export");
      await archiveInOrder(repo.client, [crowded, receipts]);
      await failArchiveSearch(page, "wombat");
      await failArchiveLookup(page, receipts);

      await test.step("search past a cut archive head reports host failure in Archived and All", async () => {
        await gotoAppShell(page);
        await expect(liveRow(page, repo.workspaceId)).toBeVisible({ timeout: 30_000 });

        const panel = await openArchivedTabFromSidebarFooter(page);
        await expectArchivedList(panel, ["Receipt export", "Crowded archive"]);
        await panel.getByTestId("command-center-input").fill("wombat");
        await expect(panel.getByTestId("command-center-search-error")).toHaveText(
          "Error: Test archive search failure.",
          { timeout: 30_000 },
        );
        await expect(panel.getByText("No matches", { exact: true })).toHaveCount(0);

        await page.keyboard.press("Escape");
        await openCommandCenter(page);
        await panel.getByTestId("command-center-input").fill("wombat");
        await expect(panel.getByTestId("command-center-search-error")).toHaveText(
          "Error: Test archive search failure.",
          { timeout: 30_000 },
        );
      });

      await test.step("a workspace without chats still opens when the host fails archive lookup", async () => {
        await page.goto(buildHostWorkspaceRoute(getServerId(), receipts));
        await expect(archivedWorkspaceName(page)).toHaveText("Receipt export", { timeout: 60_000 });
        await unarchiveButton(page).click();
        await expect(liveRow(page, receipts)).toBeVisible({ timeout: 30_000 });
      });
    },
    () => [() => repo.cleanup()],
  );
}

async function runPhoneArchivedJourney(page: Page): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  const repo = await seedRepo("Still working");
  await withCleanups(
    async () => {
      await forgetArchivedWorkspaces(repo.client);
      const billing = await repo.addWorkspace("Billing cleanup", { agentTitle: "Audit invoices" });
      const receipts = await repo.addWorkspace("Receipt export");
      await archiveInOrder(repo.client, [billing, receipts]);
      await gotoAppShell(page);
      await openMobileAgentSidebar(page);

      await test.step("More opens Command Center directly on the Archived tab, latest first", async () => {
        const panel = await openArchivedFromPhoneMore(page);
        await expectCommandCenterTab(panel, "Archived");
        await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
        await expectArchivedList(panel, ["Receipt export", "Billing cleanup"]);
      });

      await test.step("opens an archived workspace with a chat", async () => {
        await archivedResult(page, billing).click();
        await expect(page.getByTestId("command-center-panel")).toBeHidden();
        await expectMobileAgentSidebarHidden(page);
        await expect(archivedWorkspaceName(page)).toHaveText("Billing cleanup", {
          timeout: 30_000,
        });
      });

      await test.step("opens an archived workspace without chats", async () => {
        await openMobileAgentSidebar(page);
        await expectMobileAgentSidebarVisible(page);
        await openArchivedFromPhoneMore(page);
        await archivedResult(page, receipts).click();
        await expectMobileAgentSidebarHidden(page);
        await expect(archivedWorkspaceName(page)).toHaveText("Receipt export", { timeout: 30_000 });
      });

      await test.step("phone search filters archived results", async () => {
        await openMobileAgentSidebar(page);
        await page.getByTestId("sidebar-search").filter({ visible: true }).click();
        const panel = page.getByTestId("command-center-panel");
        await panel.getByTestId("command-center-input").fill("Billing");
        await expectArchivedList(panel, ["Billing cleanup"]);
      });
    },
    () => [() => repo.cleanup()],
  );
}

async function runNoProjectJourney(page: Page): Promise<void> {
  const cleanups: Array<() => Promise<unknown>> = [];
  await withCleanups(
    async () => {
      const host = await connectNoProjectHost();
      cleanups.unshift(() => host.close());
      let project: SeededWorkspace | null = null;
      cleanups.unshift(async () => project?.cleanup());

      const notes = await host.createWorkspace("Scratch notes");
      const spike = await host.createWorkspace("Parser spike");
      const agent = await host.startIdleAgent(notes, "Notes agent");

      await test.step("with no project at all, the sidebar lists them under No project", async () => {
        await gotoAppShell(page);
        await expectInNoProjectGroup(page, notes);
        await expectInNoProjectGroup(page, spike);
        await expect(page.getByTestId("sidebar-project-empty-state")).toHaveCount(0);
        await expect(page.locator('[data-testid^="sidebar-project-row-"]')).toHaveCount(0);
      });

      await test.step("a label filter leaving only a pinned workspace keeps the Display menu", async () => {
        await host.addLabel(spike, "Later");
        await pinWorkspaceFromSidebar(page, spike.workspaceId);
        await filterSidebarByLabel(page, "Later");
        await expect(
          noProjectSidebarRow(page.getByTestId("sidebar-pinned-section"), spike),
        ).toBeVisible();
        await expect(noProjectSidebarRow(page, notes)).toHaveCount(0);
        await expect(noProjectGroup(page)).toHaveCount(0);
        await expect(page.getByTestId("sidebar-workspaces-section-header")).toBeVisible();
        await expect(page.getByTestId("sidebar-project-empty-state")).toBeVisible();

        await clearSidebarLabelFilter(page);
        await expectInNoProjectGroup(page, notes);
        await pinWorkspaceFromSidebar(page, spike.workspaceId);
        await expectInNoProjectGroup(page, spike);
      });

      const neighbour =
        await test.step("a project added later sits below the No project group", async () => {
          const seeded = await seedWorkspace({
            repoPrefix: "no-project-neighbour-",
            title: "Neighbour",
          });
          project = seeded;
          const row = page.locator('[data-testid^="sidebar-project-row-"]');
          await expect(row).toHaveCount(1, { timeout: 30_000 });
          await expect(row).toContainText(seeded.projectDisplayName);
          await expect(noProjectGroup(page)).not.toContainText(seeded.projectDisplayName);
          return seeded;
        });

      await test.step("opening one resumes its agent, files, and a terminal with no project in the header", async () => {
        await openNoProjectWorkspace(page, notes);
        await expect(
          page.getByTestId("workspace-header-subtitle").filter({ visible: true }),
        ).toHaveCount(0);
        await expect(page.getByTestId(`workspace-tab-agent_${agent.id}`)).toBeVisible({
          timeout: 30_000,
        });
        const panel = await openCommandCenter(page);
        await createTerminalFromCommandCenter(page, panel);
      });

      await test.step("after git init, the open workspace shows its branch and files without a reload", async () => {
        await openChangesTreePanel(page);
        await expect(page.getByText("Not a git repository").filter({ visible: true })).toBeVisible({
          timeout: 30_000,
        });
        host.initGitRepository(notes);
        await openChangesPanel(page);
        await expectWorkspaceBranch(page, "main");
        await openFilesPanel(page);
        await expect(
          page.getByText("notes.md", { exact: true }).filter({ visible: true }),
        ).toBeVisible({ timeout: 30_000 });
        await copyBranchNameFromSidebar(page, notes.workspaceId, "main");
      });

      await test.step("the group folds to the open workspace and stays folded after reload", async () => {
        await toggleNoProjectGroup(page, false);
        await expect(noProjectSidebarRow(page, spike)).toHaveCount(0);
        await expect(noProjectSidebarRow(noProjectGroup(page), notes)).toBeVisible();

        await page.reload();
        await expectNoProjectGroupExpanded(page, false);
        await expect(noProjectSidebarRow(noProjectGroup(page), notes)).toBeVisible({
          timeout: 30_000,
        });
        await expect(noProjectSidebarRow(page, spike)).toHaveCount(0);

        await toggleNoProjectGroup(page, true);
        await expectInNoProjectGroup(page, spike);
      });

      await test.step("pinning moves a workspace to Pinned and unpinning brings it back", async () => {
        const pinned = page.getByTestId("sidebar-pinned-section");
        await pinWorkspaceFromSidebar(page, spike.workspaceId);
        await expect(noProjectSidebarRow(pinned, spike)).toBeVisible({ timeout: 30_000 });
        await expect(noProjectSidebarRow(noProjectGroup(page), spike)).toHaveCount(0);

        await pinWorkspaceFromSidebar(page, spike.workspaceId);
        await expectInNoProjectGroup(page, spike);
        await expect(pinned).toHaveCount(0);
      });

      await test.step("an empty workspace archives without asking, and Undo recreates its folder", async () => {
        const scratch = await host.createWorkspace("Empty scratch");
        await expectInNoProjectGroup(page, scratch);
        const dialogs = recordDialogs(page);
        await openNoProjectWorkspace(page, scratch);
        await pressArchiveShortcut(page);
        await expectWorkspaceAbsentFromSidebar(page, scratch.workspaceId);
        await expectDirectoryPresence(scratch.directory, false);
        expect(dialogs).toEqual([]);

        await undoButton(page).click();
        await expect(undoButton(page)).toHaveCount(0);
        await expectInNoProjectGroup(page, scratch);
        await expectDirectoryPresence(scratch.directory, true);
        expect(readdirSync(scratch.directory)).toEqual([]);
        page.removeAllListeners("dialog");
      });

      await test.step("a workspace with files asks first and Undo brings back an empty folder", async () => {
        await openNoProjectWorkspace(page, notes);
        const cancelled = await pressArchiveShortcutAnswering(page, "dismiss");
        expect(cancelled.message()).toContain(`Archive "${notes.title}"?`);
        expect(cancelled.message()).toContain("2 items in the folder will be permanently deleted");
        await expectInNoProjectGroup(page, notes);
        expect(readdirSync(notes.directory).sort()).toEqual([".git", "notes.md"]);

        await pressArchiveShortcutAnswering(page, "accept");
        await expectWorkspaceAbsentFromSidebar(page, notes.workspaceId);
        await expectDirectoryPresence(notes.directory, false);

        await undoButton(page).click();
        await expectInNoProjectGroup(page, notes);
        await expectDirectoryPresence(notes.directory, true);
        expect(readdirSync(notes.directory)).toEqual([]);
      });

      await test.step("an archived workspace shows in Archived without a project and restores with its folder", async () => {
        await openNoProjectWorkspace(page, notes);
        await pressArchiveShortcut(page);
        await expectWorkspaceAbsentFromSidebar(page, notes.workspaceId);
        await expectDirectoryPresence(notes.directory, false);

        await openArchivedTabFromSidebarFooter(page);
        const row = archivedResult(page, notes.workspaceId);
        await expectCommandCenterRowWithoutProject(row);
        await row.click();
        await unarchiveFromArchivedScreen(page);
        await expectInNoProjectGroup(page, notes);
        await expectDirectoryPresence(notes.directory, true);
      });

      await test.step("Command Center search finds it without a project and opens it", async () => {
        await noProjectSidebarRow(page, spike).click();
        await openCommandCenterWithShortcut(page);
        const panel = page.getByTestId("command-center-panel");
        await panel.getByTestId("command-center-input").fill(notes.title);
        const row = panel.getByTestId(
          `command-center-workspace-${getServerId()}:${notes.workspaceId}`,
        );
        await expectCommandCenterRowWithoutProject(row);
        await expect(row).not.toContainText(neighbour.projectDisplayName);
        await row.click();
        await expect(
          page.getByTestId("workspace-header-title").filter({ visible: true }),
        ).toHaveText(notes.title, { timeout: 30_000 });
      });
    },
    () => cleanups,
  );
}

async function runOldDaemonCompatibilityJourney(page: Page): Promise<void> {
  const cleanups: Array<() => Promise<unknown>> = [];
  await withCleanups(
    async () => {
      const daemon = await startIsolatedHostDaemon(`srv_sidebar_old_${randomUUID()}`, {
        publishedVersion: "0.8.0",
      });
      cleanups.push(() => daemon.close());

      const project = await seedWorkspace({
        repoPrefix: "sidebar-old-host-",
        port: daemon.port,
      });
      cleanups.unshift(() => project.cleanup());

      const second = await project.client.createWorkspace({
        source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
        title: "Second old workspace",
      });
      const archived = await project.client.createWorkspace({
        source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
        title: "Archived on an old host",
      });
      expect(second.workspace).toBeTruthy();
      expect(archived.workspace).toBeTruthy();
      await archiveInOrder(project.client, [archived.workspace!.id]);

      const host = buildSeededHost({
        serverId: daemon.serverId,
        endpoint: `127.0.0.1:${daemon.port}`,
        nowIso: new Date().toISOString(),
      });
      await page.addInitScript((seededHost) => {
        localStorage.setItem("@paseo:e2e", "1");
        localStorage.setItem("@paseo:daemon-registry", JSON.stringify([seededHost]));
        localStorage.setItem(
          "sidebar-view",
          JSON.stringify({
            version: 8,
            state: { groupMode: "project", workspaceSort: "lastPrompt" },
          }),
        );
      }, host);
      await page.goto(buildHostWorkspaceRoute(daemon.serverId, project.workspaceId));

      await test.step("keeps workspace navigation and leaves Archived empty without a sidebar archived group", async () => {
        const primaryRow = page.getByTestId(
          workspaceRowTestId(project.workspaceId, daemon.serverId),
        );
        await expect(primaryRow).toBeVisible({ timeout: 60_000 });
        await primaryRow.click();
        await expect(primaryRow).toHaveAttribute("aria-selected", "true");
        await expect(page.getByTestId("sidebar-archived-group")).toHaveCount(0);

        const panel = await openArchivedTabFromSidebarFooter(page);
        await expectCommandCenterTab(panel, "Archived");
        await expect(panel.getByTestId("command-center-empty")).toHaveText(
          "No archived workspaces",
          { timeout: 30_000 },
        );
        await page.keyboard.press("Escape");
        await expect(panel).not.toBeVisible();

        const secondRow = page.getByTestId(
          workspaceRowTestId(second.workspace!.id, daemon.serverId),
        );
        await expect(secondRow).toBeVisible();
        await secondRow.click();
        await expect(page).toHaveURL(new RegExp(second.workspace!.id));
      });

      await openSidebarNavSettings(page);
      await expect(
        page.getByText("Update hosts to sort workspaces", { exact: false }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Workspace sort: Last prompt" }).click();
      await expect(page.getByRole("menuitem", { name: "Created", exact: true })).toBeDisabled();
      await expect(page.getByRole("menuitem", { name: "Last prompt", exact: true })).toBeDisabled();
      await expect(page.getByRole("menuitem", { name: "Manual", exact: true })).toBeEnabled();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Grouping: Project" }).click();
      await page.getByRole("menuitem", { name: "None", exact: true }).click();
      await page.getByRole("button", { name: "Workspace sort: Last prompt" }).click();
      await expect(page.getByRole("menuitem", { name: "Created", exact: true })).toBeDisabled();
      await expect(page.getByRole("menuitem", { name: "Last prompt", exact: true })).toBeDisabled();
      await expect(page.getByRole("menuitem", { name: "Status", exact: true })).toBeEnabled();
      await expect(
        page.getByRole("menuitem", { name: "Status change", exact: true }),
      ).toBeEnabled();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Grouping: None" }).click();
      await page.getByRole("menuitem", { name: "Project", exact: true }).click();
      await leaveSettings(page);
      await test.step("gates sorting behind host update in Project mode and omits Sort in Status mode", async () => {
        await page.getByLabel("Display preferences", { exact: true }).click();
        await page.getByRole("menuitem", { name: /^Sort/ }).click();
        await expect(
          page.getByRole("menuitem", { name: "Update hosts to sort workspaces" }),
        ).toBeVisible();
        await expect(
          page.getByRole("menuitem", { name: "Update hosts to sort workspaces" }),
        ).toBeDisabled();
        await expect(page.getByRole("menuitem", { name: "Created", exact: true })).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: "Last prompt", exact: true })).toHaveCount(
          0,
        );
        await page.getByRole("menuitem", { name: "Manual", exact: true }).click();
        await page.getByLabel("Display preferences", { exact: true }).click();
        await expect(page.getByRole("menuitem", { name: /^Sort/ })).toContainText("Manual");
        await page.keyboard.press("Escape");

        await selectSidebarStatusGrouping(page);
        await page.getByLabel("Display preferences", { exact: true }).click();
        await expect(
          page.getByRole("menuitem", { name: "Update hosts to sort workspaces" }),
        ).toHaveCount(0);
        await expect(page.getByRole("menuitem", { name: /^Sort/ })).toHaveCount(0);
      });
    },
    () => cleanups,
  );
}

test.describe("Sidebar ordering, drag-reorder, and compact group overflow", () => {
  test.describe.configure({ timeout: 180_000 });

  test("projects and pinned chats reorder while ordinary workspaces stay newest first", async ({
    page,
  }) => {
    await runProjectAndPinnedReorderJourney(page);
  });

  test("Created stays stable, Last prompt tracks submissions across tab archive, and Manual preserves pre-beta and drag order", async ({
    page,
  }) => {
    await runSortAndManualOrderJourney(page);
  });

  test("compact groups retain active overflow, reveal ordered rows, lead with open workspace, and keep Manual drag place", async ({
    page,
  }) => {
    await runCompactGroupOverflowJourney(page);
  });
});

test.describe("Sidebar with a long list", () => {
  test.describe.configure({ timeout: 180_000 });

  test("mounts only what is near view while folding, dragging, renaming, menus, and keyboard navigation keep working", async ({
    page,
  }) => {
    await runLongListJourney(page);
  });
});

test.describe("Sidebar ungrouped (Group: None) and status sorting", () => {
  test.describe.configure({ timeout: 180_000 });

  test("shows one flat list, restores Manual on Project return, sorts it, and updates live", async ({
    page,
  }) => {
    await runUngroupedFlatListJourney(page);
  });

  test("sorts flat list by status order, shows waiting count, updates live, and persists across reload", async ({
    page,
  }) => {
    await runUngroupedStatusSortJourney(page);
  });
});

test.describe("Model B sidebar shape", () => {
  test.describe.configure({ timeout: 180_000 });

  test("git and non-git projects share expandable parent chrome, never render tabs/agents/terminals, and bucket status independently", async ({
    page,
  }) => {
    await runModelBJourney(page);
  });
});

test.describe("Archived Command Center tab and sidebar footer entry", () => {
  test.describe.configure({ timeout: 180_000 });

  test("footer Archived button opens Archived tab, navigates, searches, handles Enter on recovery, and unarchives inline", async ({
    page,
  }) => {
    await runArchivedTabLifecycleJourney(page);
  });

  test("the Archived tab lands whole without skeleton flashes or blank frames, and isolates workspace archived agents", async ({
    page,
  }) => {
    await runArchivedTabWholeListJourney(page);
  });

  test("reports archive search failures past a cut head and still opens a chatless workspace when lookup fails", async ({
    page,
  }) => {
    await runArchiveFailureJourney(page);
  });

  test("a phone opens Archived from More onto the Archived tab and opens archived workspaces", async ({
    page,
  }) => {
    await runPhoneArchivedJourney(page);
  });
});

// Workspaces created here stay on the daemon as archived, so this journey runs against an
// isolated daemon and other tests never see a No project group they did not seed.
isolatedHostTest(
  "workspaces with no project are found, opened, pinned, archived, undone, and restored from the sidebar",
  async ({ page }) => {
    isolatedHostTest.setTimeout(180_000);
    await runNoProjectJourney(page);
  },
);

metroTest(
  "published old daemon keeps workspace navigation, gates sorting, and leaves Archived empty",
  async ({ page }) => {
    metroTest.setTimeout(180_000);
    await runOldDaemonCompatibilityJourney(page);
  },
);

test.describe("Compact workspace sorting preferences", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("workspace grouping and sort are accessible in compact Sidebar settings", async ({
    page,
  }) => {
    await gotoAppShell(page);
    await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await openSettingsFromCompactSidebar(page);
    await openSettingsSection(page, "sidebar");

    await expect(page.getByRole("button", { name: "Grouping: Project" })).toBeInViewport();
    await page.getByRole("button", { name: "Workspace sort: Created" }).tap();
    await page.getByRole("menuitem", { name: "Manual", exact: true }).tap();
    await expect(page.getByRole("button", { name: "Workspace sort: Manual" })).toBeInViewport();
    await page.getByRole("button", { name: "Grouping: Project" }).tap();
    await page.getByRole("menuitem", { name: "Status", exact: true }).tap();
    await expect(page.getByRole("button", { name: "Workspace sort: Manual" })).toBeDisabled();
    await page.getByRole("button", { name: "Grouping: Status" }).tap();
    await page.getByRole("menuitem", { name: "Project", exact: true }).tap();
    await expect(page.getByRole("button", { name: "Workspace sort: Manual" })).toBeEnabled();
  });
});
