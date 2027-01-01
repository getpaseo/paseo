import { existsSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  getOrInstallDaemonWebSocketGate,
  installDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import { addConnectedHostsAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import {
  openAgentRoute,
  seedMockAgentWorkspace,
  type MockAgentWorkspace,
} from "../support/helpers/mock-agent";
import {
  expectNewWorkspaceProjectSelected,
  delayBrowserAgentCreatedStatus,
  submitNewWorkspacePrompt,
  openNewWorkspaceComposer,
} from "../support/helpers/new-workspace";
import { projectEquivalenceViewKey } from "../support/helpers/project-view-key";
import { escapeRegex } from "../support/helpers/regex";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { expectOpenTabCount } from "../support/helpers/sheet";
import {
  closeMobileAgentSidebar,
  countOpeningFramesWithout,
  expectMobileAgentSidebarHidden,
  expectMobileAgentSidebarVisible,
  expectOnlyWorkspaceHoverCardFor,
  expectWorkspaceHoverCardClosed,
  expectWorkspaceHoverCardOpen,
  focusWorkspaceRowWithKeyboard,
  movePointerAwayFromWorkspaceHoverCard,
  openMobileAgentSidebar,
  openWorkspaceFromSidebar,
  openWorkspaceSidebarKebab,
  pinWorkspaceFromSidebar,
  scrollWorkspaceList,
  selectSidebarGrouping,
  selectSidebarStatusGrouping,
  sweepPointerAcrossWorkspaceRows,
  workspaceRowTestId,
} from "../support/helpers/sidebar";
import { withCleanups } from "../support/helpers/sidebar-views";
import {
  workspaceRow as archiveWorkspaceRow,
  createGatedTeardown,
  pressArchiveShortcut,
} from "../support/helpers/workspace-archive-undo";
import { openFilesPanel } from "../support/helpers/workspace-tabs";
import {
  expectReconnectingToastGone,
  expectWorkspaceHeader,
  waitForSidebarHydration,
} from "../support/helpers/workspace-ui";

const GITHUB_REMOTE_URL = "https://github.com/test-owner/test-repo.git";
const PIN_SHORTCUT = "ControlOrMeta+Shift+P";
const PIN_REJECTION_MESSAGE = "Pin rejected by test.";
const MOD = "ControlOrMeta";

function workspaceRow(page: Page, workspaceId: string): Locator {
  return page.getByTestId(workspaceRowTestId(workspaceId));
}

function pinnedSection(page: Page): Locator {
  return page.getByTestId("sidebar-pinned-section");
}

async function withSeededWorkspace(
  options: Parameters<typeof seedWorkspace>[0],
  run: (workspace: SeededWorkspace) => Promise<void>,
): Promise<void> {
  const workspace = await seedWorkspace(options);
  await withCleanups(
    () => run(workspace),
    () => [() => workspace.cleanup()],
  );
}

async function waitForSidebarProject(page: Page, projectName: string): Promise<Locator> {
  const row = page
    .getByRole("button", {
      name: new RegExp(escapeRegex(projectName), "i"),
    })
    .first();
  await expect(row).toBeVisible({ timeout: 30_000 });
  return row;
}

async function waitForSidebarWorkspace(page: Page, workspaceId: string): Promise<Locator> {
  const row = workspaceRow(page, workspaceId);
  await expect(row).toBeVisible({ timeout: 30_000 });
  return row;
}

async function openWorkspaceHoverCard(page: Page, workspaceId: string): Promise<Locator> {
  const row = await waitForSidebarWorkspace(page, workspaceId);
  await row.hover();
  const hoverCard = page.locator('[role="menu"][aria-label="Workspace scripts"]:not([inert])');
  await expect(hoverCard).toBeVisible({ timeout: 30_000 });
  return hoverCard;
}

async function orderedSidebarWorkspaceIds(
  page: Page,
  workspaceIds: readonly string[],
): Promise<string[]> {
  const testIds = workspaceIds.map((id) => workspaceRowTestId(id));
  const rows = page.locator(testIds.map((testId) => `[data-testid="${testId}"]`).join(", "));
  await expect(rows).toHaveCount(workspaceIds.length);
  const ordered = await rows.evaluateAll((elements) =>
    elements.map((element) => element.getAttribute("data-testid") ?? ""),
  );
  const expected = new Set(testIds);
  for (const testId of ordered) {
    if (!expected.has(testId)) throw new Error(`Unexpected workspace row ${testId}`);
  }
  return ordered;
}

async function sortWorkspacesBySidebarDomOrder<T extends { workspaceId: string }>(
  page: Page,
  workspaces: T[],
): Promise<T[]> {
  const orderedIds = await orderedSidebarWorkspaceIds(
    page,
    workspaces.map((workspace) => workspace.workspaceId),
  );
  const byTestId = new Map(
    workspaces.map((workspace) => [workspaceRowTestId(workspace.workspaceId), workspace]),
  );
  return orderedIds.map((testId) => {
    const match = byTestId.get(testId);
    if (!match) throw new Error(`Missing workspace for ${testId}`);
    return match;
  });
}

async function readCachedRowIds(
  page: Page,
  rowKind: "workspace" | "checkpoint",
  hostServerId = getServerId(),
): Promise<string[]> {
  return page.evaluate(
    async ({ serverId, kind }) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("paseo-replica-row-store");
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      try {
        return await new Promise<string[]>((resolve, reject) => {
          const transaction = database.transaction("rows", "readonly");
          const request = transaction.objectStore("rows").getAll();
          request.onsuccess = () =>
            resolve(
              request.result
                .filter(
                  (row: { serverId: string; kind: string }) =>
                    row.serverId === serverId && row.kind === kind,
                )
                .map((row: { id: string }) => row.id)
                .sort(),
            );
          request.addEventListener("error", () => reject(request.error));
        });
      } finally {
        database.close();
      }
    },
    { serverId: hostServerId, kind: rowKind },
  );
}

async function simulateDamagedLegacyDirectoryCache(
  page: Page,
  workspaceIdToRemove: string,
): Promise<void> {
  // Stop the app before altering storage so no pending app write can repair the fixture.
  const fixtureUrl = new URL("/__directory_cache_fixture", page.url()).href;
  await page.route(fixtureUrl, (route) =>
    route.fulfill({ contentType: "text/html", body: "<html><body>Cache fixture</body></html>" }),
  );
  await page.goto(fixtureUrl);
  await page.evaluate(
    async ({ serverId, missingWorkspaceId }) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("paseo-replica-row-store");
        request.addEventListener("success", () => resolve(request.result));
        request.addEventListener("error", () => reject(request.error));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = database.transaction("rows", "readwrite");
          const store = transaction.objectStore("rows");
          const request = store.getAll();
          request.onsuccess = () => {
            const rows = request.result as Array<{
              serverId: string;
              kind: string;
              id: string;
              payload: string;
            }>;
            const checkpoint = rows.find(
              (row) => row.serverId === serverId && row.kind === "checkpoint",
            );
            if (!checkpoint) {
              transaction.abort();
              return;
            }
            const stored = JSON.parse(checkpoint.payload);
            const cursors = typeof stored.version === "number" ? stored.cursors : stored;
            if (!cursors?.workspaces?.generation) {
              transaction.abort();
              return;
            }
            store.put({ ...checkpoint, payload: JSON.stringify({ version: 2, cursors }) });
            for (const row of rows) {
              if (
                row.serverId === serverId &&
                row.kind === "workspace" &&
                row.id === missingWorkspaceId
              ) {
                store.delete([serverId, row.kind, row.id]);
              }
            }
          };
          transaction.addEventListener("complete", () => resolve());
          transaction.addEventListener("abort", () =>
            reject(transaction.error ?? new Error("Missing current directory checkpoint")),
          );
          transaction.addEventListener("error", () => reject(transaction.error));
        });
      } finally {
        database.close();
      }
    },
    { serverId: getServerId(), missingWorkspaceId: workspaceIdToRemove },
  );
  expect(await readCachedRowIds(page, "workspace")).not.toContain(workspaceIdToRemove);
}

async function holdHostResponsesUntilCacheIsVisible(page: Page): Promise<() => void> {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.routeWebSocket(new RegExp(`:${getE2EDaemonPort()}(?:/|$)`), (socket) => {
    const server = socket.connectToServer();
    server.onMessage(async (message) => {
      await ready;
      socket.send(message);
    });
  });
  return release;
}

async function expectTimeSortingAvailable(page: Page): Promise<void> {
  await page.getByLabel("Display preferences", { exact: true }).click();
  await page.getByRole("menuitem", { name: /^Sort/ }).click();
  await expect(page.getByRole("menuitem", { name: "Created", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Last prompt", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Created", exact: true }).click();
  await page.getByLabel("Display preferences", { exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /^Sort/ })).toContainText("Created");
  await page.keyboard.press("Escape");
}

async function cacheSecondaryHostWorkspace(page: Page, serverId: string, workspaceId: string) {
  await expect(page.getByTestId(workspaceRowTestId(workspaceId, serverId))).toBeVisible();
  await expect.poll(() => readCachedRowIds(page, "workspace", serverId)).toContain(workspaceId);
}

function workspaceRenameModalTestId(workspaceId: string, suffix: string): string {
  return `sidebar-workspace-rename-modal-${getServerId()}:${workspaceId}-${suffix}`;
}

function workspaceRenameInputTestId(workspaceId: string): string {
  return `sidebar-workspace-rename-input-${getServerId()}:${workspaceId}`;
}

async function chooseRenameFromKebab(page: Page, workspaceId: string): Promise<void> {
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  const renameItem = page.getByTestId(`sidebar-workspace-menu-rename-${serverId}:${workspaceId}`);
  await expect(renameItem).toBeVisible({ timeout: 10_000 });
  await renameItem.click();
}

async function renameFromAnotherClient(
  page: Page,
  gate: DaemonWebSocketGate,
  workspace: SeededWorkspace,
  title: string,
): Promise<void> {
  gate.holdNextServerMessage("workspace_update");
  await workspace.client.setWorkspaceTitle(workspace.workspaceId, title);
  await gate.waitForHeldServerMessage("workspace_update");
  gate.releaseHeldServerMessage("workspace_update");
  await expect(page.getByTestId("workspace-header-title")).toHaveText(title);
}

async function toggleBackgroundWorkspaces(page: Page): Promise<void> {
  await page.getByLabel("Display preferences", { exact: true }).click();
  await page.getByRole("menuitem", { name: "Show background", exact: true }).click();
  await page.keyboard.press("Escape");
}

async function reconnectApp(page: Page): Promise<void> {
  await page.reload();
  await expect(page.getByLabel("Display preferences", { exact: true })).toBeVisible();
}

interface FinishedWorkspaces {
  subject: MockAgentWorkspace;
  other: MockAgentWorkspace;
}

async function withFinishedWorkspaces(
  run: (workspaces: FinishedWorkspaces) => Promise<void>,
): Promise<void> {
  const seeded: MockAgentWorkspace[] = [];
  async function finishedWorkspace(title: string) {
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "workspace-mark-unread-",
      title,
      initialPrompt: "Finish this turn.",
    });
    seeded.push(workspace);
    await workspace.client.waitForFinish(workspace.agentId, 20_000);
    await workspace.client.clearWorkspaceAttention(workspace.workspaceId);
    return workspace;
  }
  await withCleanups(
    async () =>
      run({
        subject: await finishedWorkspace("Unread subject"),
        other: await finishedWorkspace("Other workspace"),
      }),
    () => seeded.map((workspace) => () => workspace.cleanup()),
  );
}

async function chooseReadAction(page: Page, workspaceId: string, label: string): Promise<void> {
  await openWorkspaceSidebarKebab(page, workspaceId);
  const item = page.getByRole("menuitem", { name: label, exact: true });
  await expect(item).toBeVisible();
  await item.click();
}

async function expectStatus(
  page: Page,
  workspaceId: string,
  status: "done" | "attention",
): Promise<void> {
  await expect(
    workspaceRow(page, workspaceId).getByTestId(`workspace-status-indicator-${status}`),
  ).toBeVisible();
}

async function markAsUnread(page: Page, workspaceId: string): Promise<void> {
  await chooseReadAction(page, workspaceId, "Mark as unread");
  await expectStatus(page, workspaceId, "attention");
}

async function markAsRead(page: Page, workspaceId: string): Promise<void> {
  await chooseReadAction(page, workspaceId, "Mark as read");
  await expectStatus(page, workspaceId, "done");
}

async function openWorkspaceOnCompact(page: Page, workspaceId: string): Promise<void> {
  await openWorkspaceFromSidebar(page, workspaceId);
  await openMobileAgentSidebar(page);
}

async function verifyLeaveMarkedUnread(
  page: Page,
  { subject, other }: FinishedWorkspaces,
  openWorkspaceFn: (page: Page, workspaceId: string) => Promise<unknown>,
): Promise<void> {
  await test.step("leaving preserves manual unread until Mark as read or reopening", async () => {
    await markAsUnread(page, subject.workspaceId);
    await openWorkspaceFn(page, other.workspaceId);
    await markAsRead(page, subject.workspaceId);
    await openWorkspaceFn(page, subject.workspaceId);

    await markAsUnread(page, subject.workspaceId);
    await openWorkspaceFn(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceFn(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });
}

async function reopenWorkspaceAfterBackgroundTurn(
  page: Page,
  workspace: MockAgentWorkspace,
  prompt: string,
): Promise<void> {
  const route = page.url();
  await page.goto("about:blank");
  await workspace.client.sendAgentMessage(workspace.agentId, prompt);
  await workspace.client.waitForFinish(workspace.agentId, 20_000);
  await page.goto(route);
  await expect(page.getByRole("button", { name: /Switch tabs/ })).toBeVisible();
}

async function switchToFrench(page: Page): Promise<void> {
  await openSettings(page);
  await page.getByRole("button", { name: "System", exact: true }).click();
  await page.getByRole("menuitem", { name: "Français - French", exact: true }).click();
  await expect(page.getByText("Langue", { exact: true }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).not.toHaveURL(/\/settings(\/|$)/);
}

async function collapseProjectSection(page: Page, projectDisplayName: string, workspaceId: string) {
  const header = page
    .locator('[data-testid^="sidebar-project-row-"]')
    .filter({ hasText: projectDisplayName });
  await expect(header).toHaveCount(1, { timeout: 30_000 });
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false", { timeout: 10_000 });
  await expect(workspaceRow(page, workspaceId)).toHaveCount(1);
}

async function collapseStatusGroupContaining(page: Page, workspaceId: string): Promise<void> {
  const rows = page
    .locator('[data-testid^="sidebar-status-group-rows-"]')
    .filter({ has: workspaceRow(page, workspaceId) });
  await expect(rows).toHaveCount(1, { timeout: 30_000 });
  const rowsTestId = await rows.getAttribute("data-testid");
  const bucket = rowsTestId?.replace("sidebar-status-group-rows-", "");
  expect(bucket).toBeTruthy();

  const header = page.getByTestId(`sidebar-status-group-${bucket}`);
  await header.click();
  await expect(header).toHaveAttribute("aria-expanded", "false", { timeout: 10_000 });
  await expect(workspaceRow(page, workspaceId)).toHaveCount(1);
}

async function installPinRpcGate(
  page: Page,
  options: { rejectFirst?: number } = {},
): Promise<{ sentCount(): number }> {
  const rejectFirst = options.rejectFirst ?? 0;
  const gate = await getOrInstallDaemonWebSocketGate(page);
  gate.routeClientRequests((request) => {
    if (request.type !== "workspace.pin.set.request" || typeof request.requestId !== "string") {
      return null;
    }
    return gate.getClientRequestCount("workspace.pin.set.request") <= rejectFirst
      ? "refuse"
      : "answer";
  }, PIN_REJECTION_MESSAGE);

  return { sentCount: () => gate.getClientRequestCount("workspace.pin.set.request") };
}

async function expectArchived(
  page: Page,
  workspace: Pick<SeededWorkspace, "client">,
  workspaceId: string,
  workspaceUrl: string,
): Promise<void> {
  await expect(page).not.toHaveURL(workspaceUrl);
  await expect
    .poll(async () => {
      const { entries } = await workspace.client.fetchWorkspaces();
      return entries.some((entry) => entry.id === workspaceId);
    })
    .toBe(false);
}

async function rowsInSidebarOrder(page: Page, workspaceIds: readonly string[]): Promise<Locator[]> {
  const ordered = await orderedSidebarWorkspaceIds(page, workspaceIds);
  return ordered.map((testId) => page.getByTestId(testId));
}

async function expectChecked(rows: readonly Locator[], checked: readonly boolean[]) {
  for (const [index, row] of rows.entries()) {
    await expect(row).toHaveAttribute("aria-checked", String(checked[index]));
  }
}

async function expectSelectedCount(page: Page, count: number) {
  await expect(page.getByTestId("workspace-selection-count")).toHaveText(`${count} selected`);
}

async function exitSelection(page: Page) {
  await page.getByTestId("workspace-selection-exit").click();
  await expect(page.getByTestId("workspace-selection-toast")).toHaveCount(0);
}

async function exerciseClickMatrix(page: Page, rows: readonly Locator[]) {
  const [first, second, third, fourth] = rows;
  await first.click();
  await expect(first).toHaveAttribute("aria-selected", "true");

  await third.click({ modifiers: [MOD] });
  await expect(third).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-selection-toast")).toHaveCount(0);

  await first.click({ modifiers: [MOD, "Shift"] });
  await expect(first).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("workspace-selection-toast")).toHaveCount(0);
  const openWorkspaceUrl = page.url();

  await third.click({ modifiers: ["Shift"] });
  await expectSelectedCount(page, 1);
  await expectChecked(rows, [false, false, true, false]);

  await fourth.click({ modifiers: [MOD] });
  await expectChecked(rows, [false, false, true, true]);
  await third.click({ modifiers: [MOD] });
  await expectChecked(rows, [false, false, false, true]);

  await second.click();
  await expectChecked(rows, [false, true, false, true]);
  expect(page.url()).toBe(openWorkspaceUrl);
  await exitSelection(page);

  await second.click({ modifiers: ["Shift"] });
  await expectSelectedCount(page, 1);
  await expectChecked(rows, [false, true, false, false]);

  await fourth.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [false, true, true, true]);
  await third.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [false, true, true, false]);
  await first.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [true, true, false, false]);

  await fourth.click({ modifiers: [MOD] });
  await third.click({ modifiers: ["Shift"] });
  await expectChecked(rows, [true, true, true, true]);
  expect(page.url()).toBe(openWorkspaceUrl);
  await exitSelection(page);
}

async function exerciseMouseDownOpen(page: Page, rows: readonly Locator[]) {
  const [first, second, third] = rows;
  await first.click();
  await expect(first).toHaveAttribute("aria-selected", "true");

  await second.hover();
  await page.mouse.down({ button: "right" });
  await expect(second).toHaveAttribute("aria-selected", "false");
  await page.mouse.up({ button: "right" });
  await page.keyboard.press("Escape");
  await expect(second).toHaveAttribute("aria-selected", "false");

  await third.hover();
  const kebab = third.getByTestId(/^sidebar-workspace-kebab-/);
  await expect(kebab).toBeVisible();
  await kebab.hover();
  await page.mouse.down();
  await expect(third).toHaveAttribute("aria-selected", "false");
  await page.mouse.up();
  await page.keyboard.press("Escape");
  await expect(third).toHaveAttribute("aria-selected", "false");

  await second.hover();
  await page.mouse.down();
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(first).toHaveAttribute("aria-selected", "false");
  const openedUrl = page.url();
  await page.mouse.up();
  await expect(second).toHaveAttribute("aria-selected", "true");
  expect(page.url()).toBe(openedUrl);
}

async function runRowIdentityAndHoverJourney(page: Page): Promise<void> {
  const cleanups: Array<() => Promise<unknown>> = [];
  await withCleanups(
    async () => {
      const gitProject = await seedWorkspace({ repoPrefix: "sidebar-row-git-" });
      cleanups.push(() => gitProject.cleanup());
      const nonGitProject = await seedWorkspace({
        repoPrefix: "sidebar-row-directory-",
        git: false,
      });
      cleanups.push(() => nonGitProject.cleanup());
      const remoteProject = await seedWorkspace({
        repoPrefix: "sidebar-row-remote-",
        repo: { withRemote: true, originUrl: GITHUB_REMOTE_URL },
      });
      cleanups.push(() => remoteProject.cleanup());

      const worktreeSlug = "hover-card-owned-worktree";
      const worktreeResult = await gitProject.client.createWorkspace({
        source: {
          kind: "worktree",
          cwd: gitProject.repoPath,
          projectId: gitProject.projectId,
          worktreeSlug,
        },
      });
      if (!worktreeResult.workspace) {
        throw new Error(worktreeResult.error ?? "Failed to create Paseo-owned worktree");
      }
      expect(path.basename(worktreeResult.workspace.workspaceDirectory)).toBe(worktreeSlug);
      const worktreeId = worktreeResult.workspace.id;

      await page.clock.install({ time: Date.now() });
      await gotoAppShell(page);

      await test.step("shows directory name for non-git, folder name for remote git, and branch name for git rows", async () => {
        const nonGitName = path.basename(nonGitProject.repoPath);
        await expect(await waitForSidebarProject(page, nonGitName)).toContainText(nonGitName);

        const remoteFolderName = path.basename(remoteProject.repoPath);
        const remoteProjectRow = await waitForSidebarProject(page, remoteFolderName);
        await waitForSidebarWorkspace(page, remoteProject.workspaceId);
        await expect(remoteProjectRow).not.toContainText("test-owner/test-repo");

        await openWorkspaceFromSidebar(page, remoteProject.workspaceId);
        await expectWorkspaceHeader(page, {
          title: remoteProject.workspaceName,
          subtitle: remoteFolderName,
        });

        await waitForSidebarProject(page, path.basename(gitProject.repoPath));
        expect(gitProject.workspaceName).toBe("main");
        await expect(await waitForSidebarWorkspace(page, gitProject.workspaceId)).toContainText(
          "main",
        );
      });

      await test.step("hover card shows host metadata and Paseo-owned worktree directory name", async () => {
        await movePointerAwayFromWorkspaceHoverCard(page);
        await expectWorkspaceHoverCardClosed(page);
        const hoverCard = await openWorkspaceHoverCard(page, gitProject.workspaceId);
        await expect(page.getByTestId("hover-card-workspace-host")).toHaveText("localhost");
        await expect(hoverCard).not.toContainText(/\b(Online|Connecting|Offline|Error|Idle)\b/);

        await movePointerAwayFromWorkspaceHoverCard(page);
        await expectWorkspaceHoverCardClosed(page);
        await openWorkspaceHoverCard(page, worktreeId);
        await expect(page.getByTestId("hover-card-workspace-cwd")).toHaveText(worktreeSlug);
      });

      await test.step("hover card closes on pointer leave after click and follows keyboard focus", async () => {
        const row = await openWorkspaceFromSidebar(page, gitProject.workspaceId);
        await movePointerAwayFromWorkspaceHoverCard(page);
        await expectWorkspaceHoverCardClosed(page);

        await row.click();
        await expect(row).toBeFocused();
        await expectWorkspaceHoverCardOpen(page);
        await movePointerAwayFromWorkspaceHoverCard(page);
        await expectWorkspaceHoverCardClosed(page);

        await focusWorkspaceRowWithKeyboard(page, gitProject.workspaceId);
        await expectWorkspaceHoverCardOpen(page);
        await row.hover();
        const pageNow = await page.evaluate(() => Date.now());
        await page.clock.pauseAt(pageNow + 1_000);
        try {
          await movePointerAwayFromWorkspaceHoverCard(page);
          await page.clock.runFor(500);
        } finally {
          await page.clock.resume();
        }
        await expectWorkspaceHoverCardOpen(page);
        await page.keyboard.press("Escape");
        await expectWorkspaceHoverCardClosed(page);

        await focusWorkspaceRowWithKeyboard(page, gitProject.workspaceId);
        await expectWorkspaceHoverCardOpen(page);
        await page.keyboard.press("Tab");
        await expectWorkspaceHoverCardClosed(page);
      });

      await test.step("hover card closes while dragging a pinned row and reopens on hover after drop", async () => {
        await gitProject.client.setWorkspacePinned(gitProject.workspaceId, true);
        await nonGitProject.client.setWorkspacePinned(nonGitProject.workspaceId, true);

        const pinned = pinnedSection(page);
        const firstRow = pinned.getByTestId(workspaceRowTestId(gitProject.workspaceId));
        const secondRow = pinned.getByTestId(workspaceRowTestId(nonGitProject.workspaceId));
        await expect(firstRow).toBeVisible({ timeout: 30_000 });
        await expect(secondRow).toBeVisible({ timeout: 30_000 });

        await firstRow.hover();
        await expectOnlyWorkspaceHoverCardFor(page, gitProject.workspaceName);

        const secondBox = await secondRow.boundingBox();
        if (!secondBox) throw new Error("Expected visible pinned workspace rows");

        await page.mouse.down();
        await page.mouse.move(
          secondBox.x + secondBox.width / 2,
          secondBox.y + secondBox.height / 2,
          { steps: 6 },
        );
        await expectWorkspaceHoverCardClosed(page);
        await page.mouse.up();

        await movePointerAwayFromWorkspaceHoverCard(page);
        await expectWorkspaceHoverCardClosed(page);
        await firstRow.hover();
        await expectOnlyWorkspaceHoverCardFor(page, gitProject.workspaceName);
      });
    },
    () => cleanups,
  );
}

async function runHoverScanJourney(page: Page): Promise<void> {
  const workspaces = await Promise.all(
    [1, 2, 3, 4, 5].map((index) =>
      seedWorkspace({
        repoPrefix: `sidebar-hover-scan-${index}-`,
        title: `Hover scan ${index}`,
      }),
    ),
  );
  await withCleanups(
    async () => {
      await gotoAppShell(page);
      for (const workspace of workspaces) {
        await waitForSidebarWorkspace(page, workspace.workspaceId);
      }
      const rowsTopToBottom = await sortWorkspacesBySidebarDomOrder(page, workspaces);
      const top = rowsTopToBottom[0]!;
      for (let scan = 0; scan < 3; scan += 1) {
        await sweepPointerAcrossWorkspaceRows(
          page,
          rowsTopToBottom.map((workspace) => workspace.workspaceId).toReversed(),
        );
        await expectOnlyWorkspaceHoverCardFor(page, top.workspaceName);
      }
    },
    () => workspaces.map((workspace) => () => workspace.cleanup()),
  );
}

async function runOfflineCachedSortJourney(page: Page): Promise<void> {
  const cleanups: Array<() => Promise<unknown>> = [];
  await withCleanups(
    async () => {
      const laptop = await startIsolatedHostDaemon("sidebar-sort-laptop");
      cleanups.push(() => laptop.close());
      const other = await startIsolatedHostDaemon("sidebar-sort-other");
      cleanups.push(() => other.close());
      const workspace = await seedWorkspace({
        repoPrefix: "sidebar-sort-laptop-",
        port: laptop.port,
      });
      cleanups.unshift(() => workspace.cleanup());

      await gotoAppShell(page);
      const hosts = [
        { ...laptop, label: "Laptop" },
        { ...other, label: "Other host" },
      ];
      await test.step("cache the laptop workspace while its host is online", async () => {
        await addConnectedHostsAndReload(page, hosts);
        await cacheSecondaryHostWorkspace(page, laptop.serverId, workspace.workspaceId);
        await expectTimeSortingAvailable(page);
      });
      await test.step("reopen the sidebar with the laptop offline", async () => {
        await laptop.close();
        await addConnectedHostsAndReload(page, hosts);
        await cacheSecondaryHostWorkspace(page, laptop.serverId, workspace.workspaceId);
        await expectTimeSortingAvailable(page);
      });
    },
    () => cleanups,
  );
}

async function runLegacyCacheRecoveryJourney(page: Page, project: SeededWorkspace): Promise<void> {
  const sibling = await project.client.createWorkspace({
    source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
    title: "Pinned sibling",
  });
  if (!sibling.workspace) throw new Error(sibling.error ?? "Sibling workspace not created");
  await project.client.setWorkspacePinned(sibling.workspace.id, true);
  const siblingId = sibling.workspace.id;
  const ids = [project.workspaceId, siblingId].sort();

  await test.step("cache both workspaces", async () => {
    await gotoAppShell(page);
    for (const workspaceId of ids) await waitForSidebarWorkspace(page, workspaceId);
    await expect.poll(() => readCachedRowIds(page, "workspace")).toEqual(ids);
  });

  const releaseHost = await test.step("reopen damaged cache before host responds", async () => {
    await simulateDamagedLegacyDirectoryCache(page, project.workspaceId);
    const release = await holdHostResponsesUntilCacheIsVisible(page);
    await gotoAppShell(page);
    return release;
  });

  await test.step("keep cached workspace and discard stale checkpoint", async () => {
    await waitForSidebarWorkspace(page, siblingId);
    await expect(workspaceRow(page, project.workspaceId)).toHaveCount(0);
    await expect.poll(() => readCachedRowIds(page, "checkpoint")).toEqual([]);
  });

  releaseHost();
  await test.step("recover missing workspace and retain both after reload", async () => {
    for (const workspaceId of ids) await waitForSidebarWorkspace(page, workspaceId);
    await expect.poll(() => readCachedRowIds(page, "workspace")).toEqual(ids);
    await page.reload();
    for (const workspaceId of ids) await waitForSidebarWorkspace(page, workspaceId);
  });
}

async function runBackgroundWorkspaceJourney(
  page: Page,
  workspace: SeededWorkspace,
): Promise<void> {
  const worker = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Background reviewer",
    initialPrompt: "Background review prompt",
    model: "e2e-fast-stream",
    modeId: "load-test",
  });

  await test.step("default sidebar hides background work", async () => {
    await gotoAppShell(page);
    await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(0);
  });

  await test.step("Show background exposes the replicated workspace across reload", async () => {
    await toggleBackgroundWorkspaces(page);
    await waitForSidebarWorkspace(page, workspace.workspaceId);
    await reconnectApp(page);
    await waitForSidebarWorkspace(page, workspace.workspaceId);
  });

  await test.step("direct agent navigation survives hiding and reconnect", async () => {
    await toggleBackgroundWorkspaces(page);
    await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(0);
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: worker.id });
    await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable({
      timeout: 30_000,
    });
    await expect(page.getByText("Background reviewer", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Background review prompt", { exact: true }).first()).toBeVisible();
    await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(0);
    await reconnectApp(page);
    await expect(page.getByRole("textbox", { name: "Message agent..." })).toBeEditable({
      timeout: 30_000,
    });
    await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(0);
  });
}

async function runBasicRenameJourney(page: Page, workspace: SeededWorkspace): Promise<void> {
  expect(workspace.workspaceName).toBe("main");
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoAppShell(page);

  const row = await waitForSidebarWorkspace(page, workspace.workspaceId);
  const input = page.getByTestId(workspaceRenameInputTestId(workspace.workspaceId));

  await test.step("Escape discards an in-place rename", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await expect(input).toBeEditable();
    await expect(input).toHaveValue("main");
    await expect(
      page.getByTestId(workspaceRenameModalTestId(workspace.workspaceId, "input")),
    ).toHaveCount(0);

    await page.keyboard.type("Discarded title");
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("main");
    await expect(row).not.toContainText("Discarded title");
  });

  await test.step("clicking inside keeps focus and clicking away saves on blur", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await input.click();
    await expect(input).toBeFocused();
    await input.fill("Saved on blur");
    await page.mouse.click(900, 700);
    await expect(input).toHaveCount(0, { timeout: 15_000 });
    await expect(row).toContainText("Saved on blur");
  });

  await test.step("Enter sets custom title verbatim and survives reload", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    const customTitle = "Payments Refactor";
    await page.keyboard.type(customTitle);
    await page.keyboard.press("Enter");
    await expect(input).toHaveCount(0, { timeout: 15_000 });
    await expect(row).toContainText(customTitle);

    await page.reload();
    await expect(row).toContainText(customTitle, { timeout: 30_000 });
  });

  await test.step("below the lg breakpoint renaming opens the modal", async () => {
    await page.setViewportSize({ width: 800, height: 800 });
    await chooseRenameFromKebab(page, workspace.workspaceId);
    const modalInput = page.getByTestId(workspaceRenameModalTestId(workspace.workspaceId, "input"));
    await expect(modalInput).toBeVisible({ timeout: 10_000 });
    await expect(input).toHaveCount(0);
    await modalInput.fill("Modal Title");
    await page.getByTestId(workspaceRenameModalTestId(workspace.workspaceId, "submit")).click();
    await expect(modalInput).toHaveCount(0, { timeout: 15_000 });
    await expect(row).toContainText("Modal Title");
  });
}

async function runConcurrentRenameJourney(page: Page, workspace: SeededWorkspace): Promise<void> {
  const gate = await installDaemonWebSocketGate(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await gotoAppShell(page);
  const row = await openWorkspaceFromSidebar(page, workspace.workspaceId);
  const input = page.getByTestId(workspaceRenameInputTestId(workspace.workspaceId));

  await test.step("an untouched in-place rename keeps a title set elsewhere while open", async () => {
    const requestsBefore = gate.getClientRequestCount("workspace.title.set.request");
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("main");

    await renameFromAnotherClient(page, gate, workspace, "External title");
    await page.getByTestId("workspace-header-title").click();
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("External title");
    expect(gate.getClientRequestCount("workspace.title.set.request")).toBe(requestsBefore);
  });

  await test.step("the submitted title stays on screen until the renamed workspace arrives", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await page.keyboard.type("Held title");
    gate.holdNextServerMessage("workspace_update");
    await page.keyboard.press("Enter");
    await gate.waitForHeldServerMessage("workspace_update");

    await expect(input).toHaveValue("Held title");
    await expect(input).not.toBeEditable();
    await expect(row).not.toContainText("External title");

    gate.releaseHeldServerMessage("workspace_update");
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("Held title");
  });

  await test.step("saving after a rename elsewhere holds the submitted title until it arrives", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await renameFromAnotherClient(page, gate, workspace, "External title 2");

    await input.fill("Submitted title");
    gate.holdNextServerMessage("workspace_update");
    await page.keyboard.press("Enter");
    await gate.waitForHeldServerMessage("workspace_update");

    await expect(input).toHaveValue("Submitted title");
    await expect(row).not.toContainText("External title 2");

    gate.releaseHeldServerMessage("workspace_update");
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("Submitted title");
  });

  await test.step("submitting the title another client just set closes the field", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await renameFromAnotherClient(page, gate, workspace, "Same external title");

    await input.fill("Same external title");
    await page.keyboard.press("Enter");
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("Same external title");

    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);
  });

  await test.step("a rename elsewhere delivered while saving does not close the field", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await input.fill("Pending save");

    gate.holdNextServerMessage("workspace_update");
    await workspace.client.setWorkspaceTitle(workspace.workspaceId, "Racing external title");
    await gate.waitForHeldServerMessage("workspace_update");
    gate.holdNextServerMessage("workspace.title.set.response");
    gate.holdNextServerMessage("workspace_update");
    await page.keyboard.press("Enter");
    await gate.waitForHeldServerMessage("workspace.title.set.response");

    gate.releaseHeldServerMessage("workspace_update");
    await expect(page.getByTestId("workspace-header-title")).toHaveText("Racing external title");
    await gate.waitForHeldServerMessage("workspace_update");
    await expect(input).toHaveValue("Pending save");

    gate.releaseHeldServerMessage("workspace.title.set.response");
    await expect(input).toHaveValue("Pending save");
    await expect(row).not.toContainText("Racing external title");

    gate.releaseHeldServerMessage("workspace_update");
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("Pending save");
    await expect(page.getByTestId("workspace-header-title")).toHaveText("Pending save");
  });

  await test.step("a later rename that replaces the saved title closes the field", async () => {
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
    await input.fill("Superseded save");

    gate.holdNextServerMessage("workspace.title.set.response");
    gate.holdNextServerMessage("workspace_update");
    await page.keyboard.press("Enter");
    await gate.waitForHeldServerMessage("workspace.title.set.response");
    await gate.waitForHeldServerMessage("workspace_update");
    gate.releaseHeldServerMessage("workspace.title.set.response");
    await expect(input).toHaveValue("Superseded save");

    await workspace.client.setWorkspaceTitle(workspace.workspaceId, "Later title");
    await expect(input).toHaveCount(0);
    await expect(row).toContainText("Later title");
    await expect(page.getByTestId("workspace-header-title")).toHaveText("Later title");
    await chooseRenameFromKebab(page, workspace.workspaceId);
    await expect(input).toBeFocused();
  });
}

async function runDesktopMarkUnreadJourney(
  page: Page,
  { subject, other }: FinishedWorkspaces,
): Promise<void> {
  expect(subject.client.getLastServerInfoMessage()?.features?.workspaceMarkUnread).toBe(true);
  const gate = await installDaemonWebSocketGate(page);
  await openAgentRoute(page, subject);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await openWorkspaceFromSidebar(page, other.workspaceId);

  await test.step("background mark unread toggles menu label and clears on open", async () => {
    await expectStatus(page, subject.workspaceId, "done");
    await markAsUnread(page, subject.workspaceId);
    await openWorkspaceSidebarKebab(page, subject.workspaceId);
    await expect(page.getByRole("menuitem", { name: "Mark as read", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await openWorkspaceFromSidebar(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });

  await verifyLeaveMarkedUnread(page, { subject, other }, openWorkspaceFromSidebar);

  await test.step("ordinary completion stays unread on departure and clears on return", async () => {
    await subject.client.sendAgentMessage(subject.agentId, "Finish another turn.");
    await subject.client.waitForFinish(subject.agentId, 20_000);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceFromSidebar(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceFromSidebar(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });

  await test.step("clicking the already focused timeline acknowledges a new completion", async () => {
    await subject.client.sendAgentMessage(subject.agentId, "Acknowledge on click.");
    await subject.client.waitForFinish(subject.agentId, 20_000);
    await expectStatus(page, subject.workspaceId, "attention");
    await page.getByText("Acknowledge on click.", { exact: true }).click();
    await expectStatus(page, subject.workspaceId, "done");
  });

  await test.step("reconnecting a focused chat preserves its unread completion until another click", async () => {
    await subject.client.sendAgentMessage(subject.agentId, "Unread across reconnect.");
    await subject.client.waitForFinish(subject.agentId, 20_000);
    await expectStatus(page, subject.workspaceId, "attention");

    await gate.drop();
    await gate.waitForBlockedConnection();
    gate.restore();
    await expectReconnectingToastGone(page);
    await expect(page.getByRole("alert").filter({ hasText: "Updating messages" })).toHaveCount(0);
    await expectStatus(page, subject.workspaceId, "attention");

    await page.getByText("Unread across reconnect.", { exact: true }).click();
    await expectStatus(page, subject.workspaceId, "done");
  });

  await test.step("clicking a multi-agent workspace preserves its selected agent and leaves the other unread", async () => {
    await expect(
      page.getByTestId(`workspace-tab-agent_${subject.agentId}`).first(),
    ).toHaveAttribute("aria-selected", "true");
    await openWorkspaceFromSidebar(page, other.workspaceId);
    await subject.client.createAgent({
      provider: "mock",
      cwd: subject.cwd,
      workspaceId: subject.workspaceId,
      title: "Newest agent",
      modeId: "load-test",
      model: "e2e-fast-stream",
    });
    await markAsUnread(page, subject.workspaceId);
    await openWorkspaceFromSidebar(page, subject.workspaceId);
    await expect(
      page.getByTestId(`workspace-tab-agent_${subject.agentId}`).first(),
    ).toHaveAttribute("aria-selected", "true");
    await expectStatus(page, subject.workspaceId, "attention");
  });

  await test.step("workspace read actions follow the selected language", async () => {
    await markAsRead(page, subject.workspaceId);
    await openWorkspaceFromSidebar(page, other.workspaceId);
    await switchToFrench(page);
    await chooseReadAction(page, subject.workspaceId, "Marquer comme non lu");
    await expectStatus(page, subject.workspaceId, "attention");
    await chooseReadAction(page, subject.workspaceId, "Marquer comme lu");
    await expectStatus(page, subject.workspaceId, "done");
  });
}

async function runCompactMarkUnreadJourney(
  page: Page,
  { subject, other }: FinishedWorkspaces,
): Promise<void> {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAgentRoute(page, subject);
  await expect(page.getByText("Finish this turn.", { exact: true })).toBeVisible();
  await openMobileAgentSidebar(page);

  await verifyLeaveMarkedUnread(page, { subject, other }, openWorkspaceOnCompact);

  await test.step("interacting with the visible chat clears manual unread", async () => {
    await markAsUnread(page, subject.workspaceId);
    await closeMobileAgentSidebar(page);
    await page.getByRole("textbox", { name: "Message agent..." }).click();
    await openMobileAgentSidebar(page);
    await expectStatus(page, subject.workspaceId, "done");
  });

  await test.step("ordinary completion stays unread on departure and clears on return", async () => {
    await closeMobileAgentSidebar(page);
    await subject.client.sendAgentMessage(subject.agentId, "Finish another turn.");
    await subject.client.waitForFinish(subject.agentId, 20_000);
    await openMobileAgentSidebar(page);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceOnCompact(page, other.workspaceId);
    await expectStatus(page, subject.workspaceId, "attention");
    await openWorkspaceOnCompact(page, subject.workspaceId);
    await expectStatus(page, subject.workspaceId, "done");
  });

  await test.step("a cached read chat acknowledges a completion that arrived while closed", async () => {
    await closeMobileAgentSidebar(page);
    await reopenWorkspaceAfterBackgroundTurn(page, subject, "Background turn while read.");
    await expectOpenTabCount(page, 1);
    await expect(page.getByText("Background turn while read.", { exact: true })).toBeVisible();
    await openMobileAgentSidebar(page);
    await expectStatus(page, subject.workspaceId, "done");
  });

  await test.step("reopening a marked unread workspace restores only its agent tab and current history", async () => {
    await markAsUnread(page, subject.workspaceId);
    await reopenWorkspaceAfterBackgroundTurn(page, subject, "Background turn while unread.");
    await expectOpenTabCount(page, 1);
    await expect(page.getByText("Background turn while unread.", { exact: true })).toBeVisible();
  });
}

async function runPinShortcutJourney(page: Page, workspace: SeededWorkspace): Promise<void> {
  const gate = await installPinRpcGate(page);
  await gotoAppShell(page);
  await openWorkspaceFromSidebar(page, workspace.workspaceId);

  await test.step("sends one RPC for each pin transition", async () => {
    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toBeVisible({ timeout: 10_000 });
    expect(gate.sentCount()).toBe(1);

    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toHaveCount(0, { timeout: 10_000 });
    expect(gate.sentCount()).toBe(2);
    await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(1);
  });

  await test.step("unpins the active workspace while the Pinned section is collapsed", async () => {
    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toBeVisible({ timeout: 10_000 });
    expect(gate.sentCount()).toBe(3);

    const header = page.getByTestId("sidebar-pinned-section-header");
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "false", { timeout: 10_000 });

    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toHaveCount(0, { timeout: 10_000 });
    expect(gate.sentCount()).toBe(4);
    await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(1);
  });

  await test.step("pins the active workspace while its project section is collapsed", async () => {
    await collapseProjectSection(page, workspace.projectDisplayName, workspace.workspaceId);
    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toBeVisible({ timeout: 10_000 });
    await expect(
      pinnedSection(page).getByTestId(workspaceRowTestId(workspace.workspaceId)),
    ).toBeVisible();
    expect(gate.sentCount()).toBe(5);
  });

  await test.step("pins the active workspace while its status group is collapsed", async () => {
    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toHaveCount(0, { timeout: 10_000 });
    expect(gate.sentCount()).toBe(6);

    await selectSidebarStatusGrouping(page);
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 10_000 });
    await collapseStatusGroupContaining(page, workspace.workspaceId);

    await page.keyboard.press(PIN_SHORTCUT);
    await expect(pinnedSection(page)).toBeVisible({ timeout: 10_000 });
    await expect(
      pinnedSection(page).getByTestId(workspaceRowTestId(workspace.workspaceId)),
    ).toBeVisible();
    expect(gate.sentCount()).toBe(7);
  });

  await test.step("keeps the pinned project available to workspace creation", async () => {
    await selectSidebarGrouping(page, "project");
    await openNewWorkspaceComposer(page, workspace);
    await expectNewWorkspaceProjectSelected(page, workspace.projectDisplayName);
  });
}

async function runArchiveShortcutJourney(page: Page, project: SeededWorkspace): Promise<void> {
  const second = await project.client.createWorkspace({
    source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
    title: "Archive collapsed project",
  });
  const third = await project.client.createWorkspace({
    source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
    title: "Archive collapsed status",
  });
  if (!second.workspace || !third.workspace) {
    throw new Error("Failed to seed sibling workspaces for archive shortcut");
  }

  await gotoAppShell(page);

  await test.step("archives active workspace while rendered without removing local checkout", async () => {
    await openWorkspaceFromSidebar(page, project.workspaceId);
    const url = page.url();
    await pressArchiveShortcut(page);
    await expectArchived(page, project, project.workspaceId, url);
    expect(existsSync(project.repoPath)).toBe(true);
  });

  await test.step("archives active workspace while its project section is collapsed", async () => {
    await openWorkspaceFromSidebar(page, second.workspace!.id);
    const url = page.url();
    await collapseProjectSection(page, project.projectDisplayName, second.workspace!.id);
    await pressArchiveShortcut(page);
    await expectArchived(page, project, second.workspace!.id, url);

    const header = page
      .locator('[data-testid^="sidebar-project-row-"]')
      .filter({ hasText: project.projectDisplayName });
    await header.click();
    await expect(header).toHaveAttribute("aria-expanded", "true", { timeout: 10_000 });
  });

  await test.step("archives active workspace while its status group is collapsed", async () => {
    await openWorkspaceFromSidebar(page, third.workspace!.id);
    const url = page.url();
    await selectSidebarStatusGrouping(page);
    await expect(page.getByTestId("sidebar-status-list-scroll")).toBeVisible({ timeout: 10_000 });
    await collapseStatusGroupContaining(page, third.workspace!.id);
    await pressArchiveShortcut(page);
    await expectArchived(page, project, third.workspace!.id, url);
  });
}

async function runConcurrentArchiveTeardownJourney(page: Page): Promise<void> {
  const teardown = createGatedTeardown();
  const project = await seedWorkspace({
    repoPrefix: "archive-shortcut-teardown-",
    repo: { paseoConfig: teardown.paseoConfig },
  });
  const next = await seedWorkspace({ repoPrefix: "archive-shortcut-next-" });
  await withCleanups(
    async () => {
      const { workspace: worktree, error } = await project.client.createWorkspace({
        source: {
          kind: "worktree",
          cwd: project.repoPath,
          worktreeSlug: "archive-shortcut-teardown",
        },
      });
      if (!worktree) throw new Error(error ?? "Could not seed the worktree");
      await gotoAppShell(page);

      await test.step("start the first archive and wait for its teardown", async () => {
        const row = archiveWorkspaceRow(page, worktree.id);
        await expect(row).toBeVisible({ timeout: 30_000 });
        await row.click();
        await expect(page).toHaveURL((url) => url.pathname.endsWith(`/workspace/${worktree.id}`), {
          timeout: 30_000,
        });
        await pressArchiveShortcut(page);
        await teardown.expectStarted();
      });

      await test.step("archive the second workspace before the first archive finishes", async () => {
        const row = archiveWorkspaceRow(page, next.workspaceId);
        await expect(row).toBeVisible({ timeout: 30_000 });
        await row.click();
        await expect(page).toHaveURL(
          (url) => url.pathname.endsWith(`/workspace/${next.workspaceId}`),
          { timeout: 30_000 },
        );
        const url = page.url();
        await pressArchiveShortcut(page);
        await expectArchived(page, next, next.workspaceId, url);
      });
    },
    () => [async () => teardown.release(), () => project.cleanup(), () => next.cleanup()],
  );
}

async function runSelectionClicksJourney(page: Page, project: SeededWorkspace): Promise<void> {
  const workspaceIds = [project.workspaceId];
  for (let index = 1; index < 4; index += 1) {
    const created = await project.client.createWorkspace({
      source: { kind: "directory", path: project.repoPath, projectId: project.projectId },
      title: `Selection workspace ${index}`,
    });
    if (!created.workspace) throw new Error(created.error ?? "Failed to seed workspace");
    workspaceIds.push(created.workspace.id);
  }

  await gotoAppShell(page);
  await waitForSidebarHydration(page);

  await test.step("project grouping", async () => {
    const rows = await rowsInSidebarOrder(page, workspaceIds);
    await exerciseClickMatrix(page, rows);
    await exerciseMouseDownOpen(page, rows);
  });

  await test.step("status grouping", async () => {
    await selectSidebarStatusGrouping(page);
    const rows = await rowsInSidebarOrder(page, workspaceIds);
    await exerciseClickMatrix(page, rows);
    await exerciseMouseDownOpen(page, rows);
  });
}

async function runMobileTransitionsJourney(page: Page, workspace: SeededWorkspace): Promise<void> {
  await gotoAppShell(page);

  await test.step("open and close transition keeps close button accessible beside phone logo", async () => {
    await expectMobileAgentSidebarHidden(page);
    await openMobileAgentSidebar(page);
    await expectMobileAgentSidebarVisible(page);
    await expect(page.locator('[data-testid="sidebar-phone-logo"]:visible')).toBeVisible();
    const closeButton = page.getByTestId("sidebar-close");
    await expect(closeButton).toBeVisible();
    await closeButton.click({ trial: true });
    await closeMobileAgentSidebar(page);
    await expectMobileAgentSidebarHidden(page);
  });

  await test.step("shows a pinned workspace from the first frame of reopening", async () => {
    await openMobileAgentSidebar(page);
    await expectMobileAgentSidebarVisible(page);
    await waitForSidebarWorkspace(page, workspace.workspaceId);
    await pinWorkspaceFromSidebar(page, workspace.workspaceId);
    await expect(pinnedSection(page)).toBeVisible();
    await closeMobileAgentSidebar(page);
    await expectMobileAgentSidebarHidden(page);
    const rowTestID = workspaceRowTestId(workspace.workspaceId);
    expect(await countOpeningFramesWithout(page, rowTestID)).toBe(0);
  });
}

async function runHalfScreenDesktopJourney(page: Page, workspace: SeededWorkspace): Promise<void> {
  await gotoAppShell(page);

  await test.step("keeps pinned sidebar without backdrop and toggles visibility via menu button", async () => {
    await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
    await expect(page.getByTestId("agent-list-backdrop")).not.toBeVisible();

    const menuToggle = page.getByTestId("menu-button");
    await expect(menuToggle.locator("svg").first()).toBeVisible();
    await menuToggle.click();
    await expect(page.getByTestId("sidebar-global-new-workspace")).not.toBeVisible();
    await menuToggle.click();
    await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
  });

  await test.step("yields app navigation to Explorer and restores it when Explorer closes", async () => {
    await waitForSidebarProject(page, path.basename(workspace.repoPath));
    await openWorkspaceFromSidebar(page, workspace.workspaceId);

    await openFilesPanel(page);
    const explorerToggle = page.getByTestId("workspace-explorer-toggle").first();
    await expect(page.getByTestId("workspace-tab-files").filter({ visible: true })).toBeVisible();
    await expect(explorerToggle).toHaveAccessibleName("Close Explorer sidebar");
    await expect(page.getByTestId("sidebar-global-new-workspace")).not.toBeVisible();
    await expect(page.getByTestId("workspace-explorer-sidebar")).toBeVisible();
    await expect(
      page
        .locator('[data-testid^="workspace-pane-"]')
        .getByTestId("workspace-tabs-row")
        .filter({ visible: true }),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("workspace-tab-switcher-trigger").filter({ visible: true }),
    ).toHaveCount(1);

    await explorerToggle.click();
    await expect(page.getByTestId("workspace-tab-files").filter({ visible: true })).toHaveCount(0);
    await expect(explorerToggle).toHaveAccessibleName("Open Explorer sidebar");
    await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
  });

  await test.step("keeps sidebar scroll position across close and reopen and closes hover card on scroll", async () => {
    let lastWorkspaceId = workspace.workspaceId;
    for (let index = 0; index < 24; index += 1) {
      const created = await workspace.client.createWorkspace({
        source: {
          kind: "directory",
          path: workspace.repoPath,
          projectId: workspace.projectId,
        },
        title: `Retained sidebar ${index + 1}`,
      });
      if (!created.workspace) {
        throw new Error(created.error ?? "Failed to fill the retained sidebar");
      }
      lastWorkspaceId = created.workspace.id;
    }

    await page
      .getByTestId(`sidebar-project-show-more-${projectEquivalenceViewKey(workspace.projectKey)}`)
      .click();
    await waitForSidebarWorkspace(page, lastWorkspaceId);

    const sidebarScroll = page.getByTestId("sidebar-project-workspace-list-scroll");
    const scrollTop = await sidebarScroll.evaluate((element) => {
      element.scrollTop = 160;
      return element.scrollTop;
    });
    expect(scrollTop).toBe(160);

    await page.getByTestId("menu-button").click();
    await expect(page.getByTestId("sidebar-global-new-workspace")).not.toBeVisible();
    await page.getByTestId("menu-button").click();
    await expect(page.getByTestId("sidebar-global-new-workspace")).toBeVisible();
    await expect(sidebarScroll).toHaveJSProperty("scrollTop", scrollTop);

    await movePointerAwayFromWorkspaceHoverCard(page);
    await focusWorkspaceRowWithKeyboard(page, lastWorkspaceId);
    await expectWorkspaceHoverCardOpen(page);
    await scrollWorkspaceList(page);
    await expectWorkspaceHoverCardClosed(page);
  });

  await test.step("yields app navigation to the settings split", async () => {
    await page.getByTestId("sidebar-settings").click();
    await expect(page.getByTestId("settings-sidebar")).toBeVisible();
    await expect(page.getByTestId("settings-detail-pane")).toBeVisible();
    await expect(page.getByTestId("sidebar-settings")).not.toBeVisible();
  });
}

test.describe("Sidebar workspace rows, hover cards, and cache recovery", () => {
  test("displays folder/branch identity and hover card metadata, keyboard focus, and drag behavior", async ({
    page,
  }) => {
    await runRowIdentityAndHoverJourney(page);
  });

  test("scanning up the workspace rows leaves only the resting row hover card open", async ({
    page,
  }) => {
    await runHoverScanJourney(page);
  });

  test("keeps time sorting when a host's cached workspaces load offline", async ({ page }) => {
    test.setTimeout(120_000);
    await runOfflineCachedSortJourney(page);
  });

  test("recovers missing workspaces from a damaged legacy cache after reload", async ({ page }) => {
    await withSeededWorkspace({ repoPrefix: "directory-cache-recovery-" }, (project) =>
      runLegacyCacheRecoveryJourney(page, project),
    );
  });

  test("background workspace stays directly accessible across sidebar toggles and reconnect", async ({
    page,
  }) => {
    await withSeededWorkspace(
      { repoPrefix: "sidebar-background-", title: "Background review", background: true },
      (workspace) => runBackgroundWorkspaceJourney(page, workspace),
    );
  });
});

test.describe("Sidebar workspace rename", () => {
  test("renames in place, discards on Escape, saves on blur/Enter across reload, and uses modal below lg", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "sidebar-rename-" }, (workspace) =>
      runBasicRenameJourney(page, workspace),
    );
  });

  test("reconciles concurrent and held renames without dropping user input", async ({ page }) => {
    await withSeededWorkspace({ repoPrefix: "sidebar-rename-concurrent-" }, (workspace) =>
      runConcurrentRenameJourney(page, workspace),
    );
  });
});

test.describe("Sidebar workspace mark unread and read", () => {
  test("desktop mark unread/read lifecycle, focus click, reconnect, multi-agent, and i18n", async ({
    page,
  }) => {
    await withFinishedWorkspaces((workspaces) => runDesktopMarkUnreadJourney(page, workspaces));
  });

  test("compact layout preserves manual unread, acknowledges cached completions, and restores main tab", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await withFinishedWorkspaces((workspaces) => runCompactMarkUnreadJourney(page, workspaces));
  });
});

test.describe("Sidebar workspace keyboard shortcuts", () => {
  test("pin shortcut toggles across collapsed sections, sends one RPC per press, and keeps New workspace project reachable", async ({
    page,
  }) => {
    await withSeededWorkspace(
      { repoPrefix: "pin-shortcut-journey-", title: "Pinned workspace" },
      (workspace) => runPinShortcutJourney(page, workspace),
    );
  });

  test("shows an error toast when the host rejects the pin, and the next press succeeds", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "pin-shortcut-failure-" }, async (workspace) => {
      const gate = await installPinRpcGate(page, { rejectFirst: 1 });
      await gotoAppShell(page);
      await openWorkspaceFromSidebar(page, workspace.workspaceId);

      await page.keyboard.press(PIN_SHORTCUT);
      await expect(page.getByTestId("app-toast-message")).toContainText(PIN_REJECTION_MESSAGE, {
        timeout: 10_000,
      });
      await expect(pinnedSection(page)).toHaveCount(0);
      await expect(workspaceRow(page, workspace.workspaceId)).toHaveCount(1);

      await page.keyboard.press(PIN_SHORTCUT);
      await expect(pinnedSection(page)).toBeVisible({ timeout: 10_000 });
      expect(gate.sentCount()).toBe(2);
    });
  });

  test("archive shortcut archives active workspaces across expanded, collapsed project, and collapsed status groups", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "archive-shortcut-" }, (project) =>
      runArchiveShortcutJourney(page, project),
    );
  });

  test("archives a different workspace while the first worktree is still tearing down", async ({
    page,
  }) => {
    await runConcurrentArchiveTeardownJourney(page);
  });
});

test.describe("Sidebar workspace selection clicks", () => {
  test("Shift+click enters select mode while Cmd/Ctrl+click navigates and mouse-down opens across project and status grouping", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "sidebar-selection-" }, (project) =>
      runSelectionClicksJourney(page, project),
    );
  });
});

test.describe("Mobile sidebar panel transitions", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("opens, closes, keeps close button hit-testable beside logo, and shows pinned workspaces as it reopens", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "sidebar-retained-pin-" }, (workspace) =>
      runMobileTransitionsJourney(page, workspace),
    );
  });
});

test.describe("Half-screen desktop layout", () => {
  test.use({ viewport: { width: 751, height: 982 } });

  test("pins sidebar, toggles menu, yields to Explorer and Settings, and keeps scroll position", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "sidebar-half-screen-" }, (workspace) =>
      runHalfScreenDesktopJourney(page, workspace),
    );
  });
});

test.describe("Wide touch layout", () => {
  test.use({ viewport: { width: 1400, height: 900 }, hasTouch: true, isMobile: true });

  test("tapping a sidebar row opens its workspace without a hover card and shows the row menu", async ({
    page,
  }) => {
    await withSeededWorkspace({ repoPrefix: "sidebar-touch-tap-" }, async (workspace) => {
      const created = await workspace.client.createWorkspace({
        source: { kind: "directory", path: workspace.repoPath, projectId: workspace.projectId },
        title: "Tapped workspace",
      });
      if (!created.workspace) throw new Error(created.error ?? "Failed to create a second row");
      const tappedId = created.workspace.id;

      await gotoAppShell(page);
      const row = await waitForSidebarWorkspace(page, tappedId);
      await expect(
        page.getByTestId(`sidebar-workspace-kebab-${getServerId()}:${tappedId}`),
      ).toBeVisible();

      await row.tap();
      await expect(page).toHaveURL(new RegExp(`/workspace/${escapeRegex(tappedId)}`), {
        timeout: 30_000,
      });
      await expectWorkspaceHoverCardClosed(page);
    });
  });
});

for (const [layout, width] of [
  ["compact", 390],
  ["wide", 1280],
] as const) {
  test(`the ${layout} workspace header hides Mark as unread while initial agent creation is pending`, async ({
    page,
  }, testInfo) => {
    const project = await seedWorkspace({ repoPrefix: "pending-first-agent-" });
    const delay = await delayBrowserAgentCreatedStatus(page);
    try {
      const knownIds = new Set(
        (await project.client.fetchWorkspaces()).entries.map(({ id }) => id),
      );
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, project);
      await submitNewWorkspacePrompt(page, "Prepare the release checklist.");
      await delay.waitForDelayedCreatedStatus();

      const { entries } = await project.client.fetchWorkspaces();
      const workspace = entries.find(({ id }) => !knownIds.has(id));
      if (!workspace) throw new Error("The daemon did not create a workspace");
      const menuButton = page.getByRole("button", { name: "Workspace actions", exact: true });
      await expect(page).toHaveURL(new RegExp(`/workspace/${workspace.id}`));

      // Let the host publish a done workspace while the client still awaits creation.
      const agents = await project.client.fetchAgents({ scope: "active" });
      const initialAgent = agents.entries.find(
        ({ agent }) => agent.workspaceId === workspace.id,
      )?.agent;
      if (!initialAgent) throw new Error("The daemon did not create the workspace's initial agent");
      await project.client.waitForFinish(initialAgent.id, 20_000);
      await project.client.clearWorkspaceAttention(workspace.id);
      const title = "Release Checklist";
      await project.client.setWorkspaceTitle(workspace.id, title);
      await expect(page.getByTestId("workspace-header-title").filter({ visible: true })).toHaveText(
        title,
      );

      await page.setViewportSize({ width, height: 900 });
      await menuButton.click();
      const archive = page.getByRole("menuitem", { name: "Archive workspace", exact: true });
      await expect(archive).toBeInViewport();
      const markUnread = page.getByRole("menuitem", { name: "Mark as unread", exact: true });
      await expect(markUnread).toHaveCount(0);
      if (layout === "compact") {
        await expect(page.getByTestId("workspace-header-reopen-closed-tab")).toBeVisible();
      }
      await expect
        .poll(() =>
          archive.evaluate((item) => {
            for (let node: Element | null = item; node; node = node.parentElement) {
              if (Number(getComputedStyle(node).opacity) < 1) return false;
            }
            return true;
          }),
        )
        .toBe(true);
      const clip = layout === "wide" ? { x: 310, y: 0, width: 790, height: 380 } : undefined;
      await page.screenshot({
        path: testInfo.outputPath(`${layout}-initial-agent-pending.png`),
        animations: "disabled",
        clip,
      });
      delay.release();
      await expect(markUnread).toBeInViewport();
      await page.screenshot({
        path: testInfo.outputPath(`${layout}-initial-agent-settled.png`),
        animations: "disabled",
        clip,
      });
    } finally {
      delay.release();
      await project.cleanup();
    }
  });

  test(`the ${layout} workspace header toggles read state`, async ({ page }) => {
    await withFinishedWorkspaces(async ({ subject }) => {
      await page.setViewportSize({ width, height: 844 });
      await openAgentRoute(page, subject);
      const workspaceActions = page.getByRole("button", { name: "Workspace actions", exact: true });
      const readHostStatus = async () => {
        const { entries } = await subject.client.fetchWorkspaces();
        return entries.find((entry) => entry.id === subject.workspaceId)?.status;
      };

      await workspaceActions.click();
      await page.getByRole("menuitem", { name: "Mark as unread", exact: true }).click();
      await expect.poll(readHostStatus).toBe("attention");

      await workspaceActions.click();
      await page.getByRole("menuitem", { name: "Mark as read", exact: true }).click();
      await expect.poll(readHostStatus).toBe("done");
    });
  });
}
