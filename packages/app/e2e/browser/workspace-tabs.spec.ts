import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { expectNoReplyShown, expectReplyStartsWith } from "../support/helpers/agent-stream";
import { delayCreatedAgentInitialTailResponse } from "../support/helpers/agent-timeline-gate";
import {
  closeWorkspaceAgentTab,
  createIdleAgent,
  createMockIdleAgent,
  expectWorkspaceAgentTabSelected,
  expectWorkspaceTabHidden,
  expectWorkspaceTabVisible,
  fetchAgentArchivedAt,
  openWorkspaceWithAgents,
  selectWorkspaceAgentTab,
} from "../support/helpers/archive-tab";
import {
  expectArchivedAgentsMenu,
  seedArchivedAgents,
  showAllArchivedAgents,
} from "../support/helpers/archived-agents";
import { expectCommandCenterTab } from "../support/helpers/command-center";
import { openCompactWorkspaceMenu } from "../support/helpers/compact-workspace-scripts";
import { expectComposerVisible, submitMessage } from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import {
  clickNewTerminal,
  gotoWorkspace,
  openNewTabMenuWithShortcut,
} from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { delayBrowserAgentCreatedStatus } from "../support/helpers/new-workspace";
import { renameModalInput, renameModalSubmit } from "../support/helpers/rename";
import { waitForWorkspaceInReplicaCache } from "../support/helpers/replica-cache-storage";
import {
  seedWorkspace,
  type SeedDaemonClient,
  type SeededWorkspace,
} from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import {
  expectNoSheetOpen,
  expectOneSheetOpen,
  openTabSwitcher,
  selectTabFromSwitcher,
  tapSheetBackdrop,
} from "../support/helpers/sheet";
import { tapSettledRow } from "../support/helpers/sheet-layout";
import {
  createAgentTabFromMenu,
  expectTerminalCloseControl,
  getVisibleWorkspaceAgentTabIds,
  panWorkspaceTabsWithWheel,
  terminalTab,
  waitForWorkspaceTabsVisible,
} from "../support/helpers/workspace-tabs";
import {
  createWorkspaceTabs,
  expectSelectedWorkspaceTabInView,
  openWorkspaceTabTarget,
  selectFirstWorkspaceTab,
  switchWorkspaceTab,
} from "../support/helpers/workspace-tabs-wheel-scroll";
import { waitForWorkspaceInSidebar } from "../support/helpers/workspace-ui";
import { IDLE_ARCHIVE_DISPATCH_DELAY_MS } from "../../src/runtime/agent-archive-reconciler";

const REOPEN_WEB_SHORTCUT = "Alt+Shift+T";
const CLOSE_WEB_SHORTCUT = "Alt+Shift+w";

// Titles and IDs

async function expectAgentTitle(
  client: SeedDaemonClient,
  agentId: string,
  title: string,
): Promise<void> {
  const agentTitle = async () => {
    const result = await client.fetchAgents({ scope: "active" });
    return result.entries.find((entry) => entry.agent.id === agentId)?.agent.title ?? null;
  };
  await expect.poll(agentTitle).toBe(title);
}

async function waitForSingleId(listIds: () => Promise<string[]>, label: string): Promise<string> {
  let singleId = "";
  await expect
    .poll(
      async () => {
        const ids = await listIds();
        singleId = ids.length === 1 ? ids[0] : "";
        return ids.length;
      },
      { timeout: 30_000, message: `expected exactly one ${label}` },
    )
    .toBe(1);
  return singleId;
}

async function waitForOnlyAgentId(workspace: SeededWorkspace): Promise<string> {
  return waitForSingleId(async () => {
    const result = await workspace.client.fetchAgents({ scope: "active" });
    return result.entries
      .filter(
        (entry) =>
          entry.agent.cwd === workspace.repoPath &&
          entry.agent.workspaceId === workspace.workspaceId,
      )
      .map((entry) => entry.agent.id);
  }, "active agent");
}

async function waitForOnlyTerminalId(workspace: SeededWorkspace): Promise<string> {
  return waitForSingleId(async () => {
    const result = await workspace.client.listTerminals(workspace.repoPath, undefined, {
      workspaceId: workspace.workspaceId,
    });
    return result.terminals.map((entry) => entry.id);
  }, "terminal");
}

async function expectTerminalTitle(
  workspace: SeededWorkspace,
  terminalId: string,
  title: string,
): Promise<void> {
  const terminalTitle = async () => {
    const result = await workspace.client.listTerminals(workspace.repoPath, undefined, {
      workspaceId: workspace.workspaceId,
    });
    return result.terminals.find((entry) => entry.id === terminalId)?.title ?? null;
  };
  await expect.poll(terminalTitle).toBe(title);
}

async function expectClipboard(page: Page, text: string): Promise<void> {
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(clipboard).toBe(text);
}

async function expectAgentArchivedState(
  client: Parameters<typeof fetchAgentArchivedAt>[0],
  agentId: string,
  archived: boolean,
): Promise<void> {
  if (archived) {
    await expect.poll(() => fetchAgentArchivedAt(client, agentId)).toEqual(expect.any(String));
    return;
  }
  await expect.poll(() => fetchAgentArchivedAt(client, agentId)).toBeNull();
}

async function closeAndExpectArchived(
  page: Page,
  client: Parameters<typeof fetchAgentArchivedAt>[0],
  agentId: string,
): Promise<void> {
  await selectWorkspaceAgentTab(page, agentId);
  await closeWorkspaceAgentTab(page, agentId);
  await expectAgentArchivedState(client, agentId, true);
}

// Tab interactions

async function expectAgentTabTooltip(
  page: Page,
  agent: { id: string; tabName: string; tooltipTitle: string },
): Promise<void> {
  await page.getByRole("button", { name: agent.tabName, exact: true }).hover();
  const tooltip = page.getByTestId(`workspace-tab-tooltip-agent_${agent.id}`);
  await expect(tooltip).toBeVisible();
  await expect(tooltip.getByText(agent.tooltipTitle, { exact: true })).toBeVisible();
  await expect(tooltip.getByText(agent.id.slice(0, 7), { exact: true })).toBeVisible();
  await expect(tooltip.getByText("·", { exact: true })).toBeVisible();
  await expect(tooltip.getByText(/^(just now|\d+[mhd] ago|[A-Z][a-z]{2} \d{1,2})$/)).toBeVisible();
}

async function renameTab(
  page: Page,
  modalPrefix: string,
  input: { title: string; expectedCurrentTitle?: string },
): Promise<void> {
  const field = renameModalInput(page, modalPrefix);
  await expect(field).toBeVisible();
  if (input.expectedCurrentTitle) {
    await expect(field).toHaveValue(input.expectedCurrentTitle);
  }
  await field.fill(input.title);
  await renameModalSubmit(page, modalPrefix).click();
  await expect(field).toHaveCount(0, { timeout: 15_000 });
}

async function chooseFromTabContextMenu(
  page: Page,
  tab: Locator,
  item: string | RegExp,
): Promise<void> {
  await tab.click({ button: "right" });
  await page.getByRole("menuitem", { name: item, exact: typeof item === "string" }).click();
}

function visibleTerminalTabs(page: Page): Locator {
  return page.locator('[data-testid^="workspace-tab-terminal_"]').filter({ visible: true });
}

async function middleClickWithoutDefaultMouseUp(tab: Locator): Promise<void> {
  const release = await tab.evaluateHandle((element) => {
    const result = { event: null as Event | null };
    element.addEventListener(
      "mouseup",
      (event) => {
        result.event = event;
      },
      { once: true },
    );
    return result;
  });
  await tab.click({ button: "middle" });
  await expect(tab).toHaveCount(0);
  // Chromium uses the mouseup default action to paste the X11 selection.
  expect(await release.evaluate(({ event }) => event?.defaultPrevented)).toBe(true);
}

// Tab recovery

function closeReopenToggles(count: number): string[] {
  return Array.from({ length: count }, () => [CLOSE_WEB_SHORTCUT, REOPEN_WEB_SHORTCUT]).flat();
}

/**
 * Presses shortcuts with the page clock stopped, so they all land inside the idle archive grace
 * window however long each Playwright key press takes on a loaded runner. Then runs the page
 * clock past the window and resumes it, so whatever the burst left scheduled has fired.
 * Requires `page.clock.install()`.
 */
async function pressShortcutsWithinArchiveGrace(page: Page, shortcuts: string[]): Promise<void> {
  // Pause relative to the page's own clock, which runs ahead of this process after each `runFor`.
  const pageNow = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(pageNow + 2_000);
  for (const shortcut of shortcuts) {
    await page.keyboard.press(shortcut);
  }
  await page.clock.runFor(IDLE_ARCHIVE_DISPATCH_DELAY_MS + 150);
  await page.clock.resume();
}

async function expectRequestCount(
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
  type: string,
  count: number,
): Promise<void> {
  await expect.poll(() => gate.getClientRequestCount(type)).toBe(count);
}

async function expectAgentTabOrder(page: Page, agents: Array<{ id: string }>): Promise<void> {
  const expected = agents.map((agent) => `workspace-tab-agent_${agent.id}`);
  await expect.poll(() => getVisibleWorkspaceAgentTabIds(page)).toEqual(expected);
}

function acceptNextDialog(page: Page): Promise<void> {
  return page.waitForEvent("dialog").then((dialog) => dialog.accept());
}

function mainPaneNewTabButton(page: Page): Locator {
  return page
    .getByTestId("workspace-pane-main")
    .getByTestId("workspace-new-tab-button")
    .filter({ visible: true })
    .first();
}

async function openPlusMenu(page: Page): Promise<Locator> {
  await mainPaneNewTabButton(page).click();
  const menu = page.getByTestId("workspace-new-tab-menu").filter({ visible: true });
  await expect(menu).toBeVisible();
  return menu;
}

async function openFileTabFromExplorer(page: Page, filename: string): Promise<string> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, filename);
  const testId = `workspace-tab-file_${filename}`;
  await expect(page.getByTestId(testId).filter({ visible: true }).first()).toBeVisible();
  return testId;
}

function numberedTitles(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);
}

async function readLauncherNames(panel: Locator): Promise<string[]> {
  const rows = panel
    .getByTestId("workspace-new-tab-launchers")
    .getByRole("button")
    .and(panel.locator('[data-new-tab-launcher-row="true"]'));
  await expect(rows.nth(2)).toBeVisible();
  const count = await rows.count();
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    await expect(row).toBeVisible();
    names.push((await row.getAttribute("aria-label")) ?? "");
  }
  return names;
}

// Compact tab switcher

async function expectTabCount(page: Page, count: number): Promise<void> {
  await expect(page.getByRole("button", { name: /Switch tabs/ })).toHaveText(String(count));
}

async function openNewAgentTab(page: Page, workspaceId: string): Promise<void> {
  await page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
  await waitForWorkspaceTabsVisible(page);
  await createAgentTabFromMenu(page);
  await expectComposerVisible(page);
}

test.describe("Workspace tabs", () => {
  test("agent and terminal tabs show details, rename from their menu, and copy their ID", async ({
    context,
    page,
  }) => {
    test.setTimeout(120_000);
    const workspace = await seedWorkspace({ repoPrefix: "workspace-tab-rename-" });
    try {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const owner = { cwd: workspace.repoPath, workspaceId: workspace.workspaceId };
      const multilineTitle = [
        "Short first line",
        "followed by a much longer continuation that should be joined before the complete title is truncated to a useful tooltip length",
      ].join("\n");
      const summarized = await createIdleAgent(workspace.client, {
        ...owner,
        title: multilineTitle,
      });
      const initialTitle = `agent-rename-${randomUUID().slice(0, 8)}`;
      const agent = await createIdleAgent(workspace.client, { ...owner, title: initialTitle });

      await gotoWorkspace(page, workspace.workspaceId);
      await waitForWorkspaceTabsVisible(page);
      await expectWorkspaceTabVisible(page, agent.id);

      await test.step("hovering an agent tab summarizes its title, ID, and last activity", async () => {
        await expectAgentTabTooltip(page, {
          id: summarized.id,
          tabName:
            "Short first line followed by a much longer continuation that should be joined before the complete title is truncated to a useful tooltip length",
          tooltipTitle:
            "Short first line followed by a much longer continuation that should be joined b…",
        });
      });

      await test.step("right-click rename persists the agent title and relabels its tab", async () => {
        const agentTab = page.getByTestId(`workspace-tab-agent_${agent.id}`).first();
        await expect(agentTab).toContainText(initialTitle);
        await agentTab.click({ button: "right" });
        await page.getByTestId(`workspace-tab-context-agent_${agent.id}-rename`).click();
        await renameTab(page, `workspace-tab-rename-modal-agent-${agent.id}`, {
          title: "My Renamed Agent",
          expectedCurrentTitle: initialTitle,
        });
        await expect(agentTab).toContainText("My Renamed Agent");
        await expectAgentTitle(workspace.client, agent.id, "My Renamed Agent");
      });

      await clickNewTerminal(page);
      const terminalId = await waitForOnlyTerminalId(workspace);
      const tab = terminalTab(page, terminalId);

      await test.step("hovering the terminal tab reveals its close button", async () => {
        await tab.hover();
        await expectTerminalCloseControl(page, terminalId, "shown");
      });

      await test.step("renaming the terminal tab leaves its close button hidden", async () => {
        await chooseFromTabContextMenu(page, tab, "Rename");
        await renameTab(page, `workspace-tab-rename-modal-terminal-${terminalId}`, { title: "ci" });
        await expectTerminalCloseControl(page, terminalId, "hidden");
        await expect(tab).toContainText("ci");
        await expectTerminalTitle(workspace, terminalId, "ci");
      });

      await test.step("copy the terminal ID from its tab", async () => {
        await chooseFromTabContextMenu(page, tab, /^Copy terminal id/);
        await expectClipboard(page, terminalId);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("a new agent tab takes the prompt as its title until the daemon renames it", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const createdStatus = await delayBrowserAgentCreatedStatus(page);
    const workspace = await seedWorkspace({ repoPrefix: "workspace-title-handoff-" });
    const loadingTitle = page
      .getByText(/Loading agent title|Loading\.\.\./)
      .filter({ visible: true });

    try {
      await openNewAgentTab(page, workspace.workspaceId);

      const promptTitle = "Investigate optimistic tab title handoff";
      const generatedTitle = "Generated Handoff Title";
      let agentId = "";

      await test.step("the prompt titles the tab while creation is still pending", async () => {
        await submitMessage(page, `${promptTitle}\n\nMake the UI state deterministic.`);
        await createdStatus.waitForCreateRequest();
        await createdStatus.waitForDelayedCreatedStatus();
        await expect(page.getByRole("button", { name: promptTitle }).first()).toBeVisible({
          timeout: 15_000,
        });
        await expect(loadingTitle).toHaveCount(0);
        agentId = await waitForOnlyAgentId(workspace);
        await expect(page.getByTestId(`workspace-tab-agent_${agentId}`)).toHaveCount(0);
      });

      await test.step("the authoritative agent keeps the prompt title and offers Rename", async () => {
        createdStatus.release();
        const agentTab = page.getByTestId(`workspace-tab-agent_${agentId}`).first();
        await expect(agentTab).toBeVisible({ timeout: 15_000 });
        await expectAgentTitle(workspace.client, agentId, promptTitle);
        await expect(agentTab).toContainText(promptTitle);
        await agentTab.click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(loadingTitle).toHaveCount(0);
      });

      await test.step("a daemon title update replaces the prompt title", async () => {
        await workspace.client.updateAgent(agentId, { name: generatedTitle });
        await expectAgentTitle(workspace.client, agentId, generatedTitle);
        await expect(page.getByRole("button", { name: generatedTitle }).first()).toBeVisible({
          timeout: 15_000,
        });
      });
    } finally {
      createdStatus.release();
      await workspace.cleanup();
    }
  });

  test("an optimistic agent pane stays uncovered while its create becomes authoritative", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const timelineGate = await delayCreatedAgentInitialTailResponse(page);
    const workspace = await seedWorkspace({ repoPrefix: "workspace-create-handoff-flash-" });

    try {
      await openNewAgentTab(page, workspace.workspaceId);

      const prompt = "Keep the optimistic agent pane visible during handoff";
      await submitMessage(page, prompt);
      const agentId = await timelineGate.waitForCreatedAgent();
      await timelineGate.waitForDelayedResponse();

      await expect(page.getByTestId(`workspace-tab-agent_${agentId}`).first()).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible();
      const historyOverlay = page.getByTestId("agent-history-overlay");
      await expect(historyOverlay).toHaveCount(0);

      // Watch DOM mutations across the handoff so even a single-frame overlay flash fails.
      await page.evaluate(() => {
        const host = window as typeof window & {
          __historyOverlayObserved?: boolean;
          __historyOverlayObserver?: MutationObserver;
        };
        const recordOverlay = () => {
          if (document.querySelector('[data-testid="agent-history-overlay"]')) {
            host.__historyOverlayObserved = true;
          }
        };
        host.__historyOverlayObserved = false;
        host.__historyOverlayObserver = new MutationObserver(recordOverlay);
        host.__historyOverlayObserver.observe(document.body, { childList: true, subtree: true });
        recordOverlay();
      });
      // The app subscribes after the agent is created, so the reply's first rows only come with
      // the held page. The live rows that follow them wait for it.
      await timelineGate.waitForLiveReplyChunks(10);
      await expectNoReplyShown(page);
      timelineGate.release();
      await timelineGate.waitForForwardedResponse();
      await expectReplyStartsWith(page, "Cycle 1");
      await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible();
      const overlayObserved = await page.evaluate(() => {
        const host = window as typeof window & {
          __historyOverlayObserved?: boolean;
          __historyOverlayObserver?: MutationObserver;
        };
        host.__historyOverlayObserver?.disconnect();
        const observed = Boolean(host.__historyOverlayObserved);
        delete host.__historyOverlayObserver;
        delete host.__historyOverlayObserved;
        return observed;
      });
      expect(overlayObserved).toBe(false);
    } finally {
      timelineGate.release();
      await workspace.cleanup();
    }
  });

  // The browser owns Cmd+Shift+brackets for its own tabs, so web keeps
  // Alt+Shift+brackets on every OS. Desktop bindings live in the desktop suite.
  test("keyboard shortcuts and middle click move between terminal and blank tabs", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "tab-relative-web-" });
    await workspace.navigateTo();
    const terminals = visibleTerminalTabs(page);
    const terminalInput = page.getByRole("textbox", { name: "Terminal input" });
    const second = terminals.nth(1);

    await test.step("Alt+Shift+[ and ] switch to the previous and next tab", async () => {
      await clickNewTerminal(page);
      await expect(terminals).toHaveCount(1, { timeout: 30_000 });
      await clickNewTerminal(page);
      await expect(terminals).toHaveCount(2, { timeout: 30_000 });
      await expect(second).toHaveAttribute("aria-selected", "true");

      await switchWorkspaceTab(page, "previous");
      await expect(terminals.nth(0)).toHaveAttribute("aria-selected", "true");
      await switchWorkspaceTab(page, "next");
      await expect(second).toHaveAttribute("aria-selected", "true");
    });

    await test.step("middle-clicking a blank tab cancels the release and refocuses the terminal", async () => {
      await expect(terminalInput).toBeFocused({ timeout: 30_000 });
      await second.focus();
      await openNewTabMenuWithShortcut(page);
      const blankTab = page
        .getByRole("button", { name: "New tab", exact: true })
        .and(page.locator('[aria-selected="true"]'));
      await middleClickWithoutDefaultMouseUp(blankTab);
      await expect(terminalInput).toBeFocused();
    });
  });

  test("overflowing tabs pan with the wheel and reveal the active tab as it changes", async ({
    page,
    withWorkspace,
  }) => {
    const workspace = await withWorkspace({ prefix: "workspace-tabs-wheel-" });
    await page.setViewportSize({ width: 1100, height: 800 });
    await workspace.navigateTo();
    await openWorkspaceTabTarget(page, "Diff");

    await test.step("reveal a new tab and the draft that replaces it", async () => {
      await createWorkspaceTabs(page, 15);
      await expectSelectedWorkspaceTabInView(page, { index: 15, count: 16, label: "New tab" });
      await openWorkspaceTabTarget(page, "Agent");
      await expectSelectedWorkspaceTabInView(page, { index: 15, count: 16, label: "New Agent" });
    });

    await test.step("pan the overflowing strip to both ends with the mouse wheel", async () => {
      await panWorkspaceTabsWithWheel(page);
    });

    await test.step("wrap from Diff to New Agent and back", async () => {
      await selectFirstWorkspaceTab(page);
      await switchWorkspaceTab(page, "previous");
      await expectSelectedWorkspaceTabInView(page, { index: 15, count: 16, label: "New Agent" });
      await switchWorkspaceTab(page, "next");
      await expectSelectedWorkspaceTabInView(page, { index: 0, count: 16, label: "Diff" });
    });

    await test.step("step forward past the right edge of the strip", async () => {
      await switchWorkspaceTab(page, "next", 8);
      await expectSelectedWorkspaceTabInView(page, { index: 8, count: 16, label: "New tab" });
    });

    await test.step("reveal a new tab in a narrower desktop window", async () => {
      await page.setViewportSize({ width: 860, height: 800 });
      await createWorkspaceTabs(page, 1);
      await expectSelectedWorkspaceTabInView(page, { index: 16, count: 17, label: "New tab" });
    });
  });
});

test.describe("Workspace tab recovery", () => {
  test("reopens closed agent and utility tabs, undoes bulk close, and skips terminals", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "tab-recovery-desktop-" });
    try {
      writeFileSync(path.join(workspace.repoPath, "NOTES.md"), "# Tab recovery test\n");
      const owner = { cwd: workspace.repoPath, workspaceId: workspace.workspaceId };
      const agentA = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Recovery Agent A",
      });
      const agentB = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Recovery Agent B",
      });

      await openWorkspaceWithAgents(page, [agentA, agentB]);
      const fileTabTestId = await openFileTabFromExplorer(page, "NOTES.md");
      const fileTab = page.getByTestId(fileTabTestId).filter({ visible: true }).first();

      await test.step("+ menu starts with Reopen closed tab disabled and shows Archived agents", async () => {
        const menu = await openPlusMenu(page);
        const reopenRow = menu.getByTestId("workspace-new-tab-menu-reopen-closed");
        await expect(reopenRow).toBeVisible();
        await expect(reopenRow).toHaveAttribute("aria-disabled", "true");
        await expect(menu.getByRole("menuitem", { name: /^Archived agents/ })).toBeVisible();
        await page.keyboard.press("Escape");
      });

      await test.step("closing a file tab enables Reopen closed tab and restores it from the + menu", async () => {
        await chooseFromTabContextMenu(page, fileTab, "Close");
        await expect(page.getByTestId(fileTabTestId)).toHaveCount(0);

        const menu = await openPlusMenu(page);
        const reopenRow = menu.getByTestId("workspace-new-tab-menu-reopen-closed");
        await expect(reopenRow).not.toHaveAttribute("aria-disabled", "true");
        await reopenRow.click();
        await expect(fileTab).toHaveAttribute("aria-selected", "true");
      });

      await test.step("closing an agent tab shows an Undo toast that unarchives it live", async () => {
        await closeAndExpectArchived(page, workspace.client, agentA.id);

        const undoButton = page.getByRole("button", { name: /^Undo/ });
        await expect(page.getByText("Agent archived", { exact: true })).toBeVisible();
        await expect(undoButton).toBeVisible();
        // The toast must not cover the tab bar: a trial click fails if anything intercepts it.
        await mainPaneNewTabButton(page).click({ trial: true });
        await undoButton.click();

        await expectWorkspaceTabVisible(page, agentA.id);
        await expectAgentArchivedState(workspace.client, agentA.id, false);
      });

      await test.step("the Reopen closed tab shortcut unarchives a closed agent live", async () => {
        await closeAndExpectArchived(page, workspace.client, agentA.id);

        await page.keyboard.press(REOPEN_WEB_SHORTCUT);
        await expectWorkspaceTabVisible(page, agentA.id);
        await expectAgentArchivedState(workspace.client, agentA.id, false);
      });

      await test.step("closing a terminal tab is skipped by the closed-tab stack", async () => {
        await clickNewTerminal(page);
        const terminal = page
          .getByTestId("workspace-pane-main")
          .locator('[data-testid^="workspace-tab-terminal_"]')
          .first();
        await expect(terminal).toBeVisible({ timeout: 15_000 });
        const confirmed = acceptNextDialog(page);
        await chooseFromTabContextMenu(page, terminal, "Close");
        await confirmed;
        await expect(terminal).toHaveCount(0);

        const nextMenu = await openPlusMenu(page);
        await expect(nextMenu.getByTestId("workspace-new-tab-menu-reopen-closed")).toHaveAttribute(
          "aria-disabled",
          "true",
        );
        await page.keyboard.press("Escape");
      });

      await test.step("Close other tabs shows one toast with the agent count and Undo restores the batch", async () => {
        await createAgentTabFromMenu(page);
        const keptDraft = page
          .getByTestId("workspace-pane-main")
          .locator('[data-testid^="workspace-tab-draft_"]')
          .first();
        await expect(keptDraft).toBeVisible();
        const confirmed = acceptNextDialog(page);
        await chooseFromTabContextMenu(page, keptDraft, "Close other tabs");
        await confirmed;

        await expectWorkspaceTabHidden(page, agentA.id);
        await expectWorkspaceTabHidden(page, agentB.id);
        await expect(page.getByText("2 agents archived", { exact: true })).toHaveCount(1);

        await page.getByRole("button", { name: /^Undo/ }).click();
        await expectWorkspaceTabVisible(page, agentA.id);
        await expectWorkspaceTabVisible(page, agentB.id);
        await expectAgentArchivedState(workspace.client, agentA.id, false);
        await expectAgentArchivedState(workspace.client, agentB.id, false);
      });

      await test.step("+ menu Archived agents submenu lists them and opens Show all", async () => {
        await seedArchivedAgents(workspace.client, { ...owner, titles: ["Archived Submenu One"] });
        const menu = await openPlusMenu(page);
        await menu.getByRole("menuitem", { name: /^Archived agents/ }).click();
        await expectArchivedAgentsMenu(page, ["Archived Submenu One"]);
        const commandCenter = await showAllArchivedAgents(page);
        await expectCommandCenterTab(commandCenter, "Archived");
        await page.keyboard.press("Escape");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("the new-tab screen lists up to three archived agents below unchanged launchers", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const workspace = await seedWorkspace({ repoPrefix: "tab-recovery-launcher-" });
    try {
      const owner = { cwd: workspace.repoPath, workspaceId: workspace.workspaceId };
      await gotoWorkspace(page, workspace.workspaceId);
      await openNewTabMenuWithShortcut(page);

      const panel = page.getByTestId("workspace-new-tab-panel").filter({ visible: true });
      const archivedRows = panel
        .getByTestId("workspace-new-tab-archived-group")
        .locator('[data-new-tab-launcher-row="true"]');
      const showAll = panel.getByTestId("workspace-new-tab-archived-show-all");
      await expect(panel.getByText("Archived agents", { exact: true })).toHaveCount(0);
      const launchers = await readLauncherNames(panel);

      await test.step("2 archived agents render 2 rows without Show all", async () => {
        await seedArchivedAgents(workspace.client, {
          ...owner,
          titles: ["Alpha archived", "Beta archived"],
        });
        await page.reload();
        await expect(archivedRows).toHaveCount(2, { timeout: 30_000 });
        await expect(showAll).toHaveCount(0);
        expect(await readLauncherNames(panel)).toEqual(launchers);
      });

      await test.step("25 archived agents cap at 3 rows with a working Show all", async () => {
        await seedArchivedAgents(workspace.client, {
          ...owner,
          titles: numberedTitles("Batch archived", 23),
        });
        await page.reload();
        await expect(archivedRows).toHaveCount(3, { timeout: 30_000 });
        await expect(archivedRows.nth(2)).toBeInViewport({ ratio: 1 });
        await expect(showAll).toBeVisible();
        expect(await readLauncherNames(panel)).toEqual(launchers);

        await showAll.click();
        const commandCenter = page.getByTestId("command-center-panel");
        await expect(commandCenter).toBeVisible();
        await expectCommandCenterTab(commandCenter, "Archived");
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("rapid close and reopen bursts collapse across the grace, closed, and in-flight states", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "tab-rapid-reconcile-" });
    try {
      const gate = await installDaemonWebSocketGate(page);
      const owner = { cwd: workspace.repoPath, workspaceId: workspace.workspaceId };
      const stay = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Rapid Stay Agent",
      });
      const target = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Rapid Toggle Target",
      });
      const right = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Rapid Right Agent",
      });

      const agents = [stay, target, right];
      await openWorkspaceWithAgents(page, agents);
      await selectWorkspaceAgentTab(page, target.id);
      const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
      await expect(composer).toBeVisible();
      const archivedCallout = page.getByTestId("agent-archived-callout");
      const unarchivingCallout = page.getByTestId("agent-unarchiving-callout");

      await page.clock.install();

      await test.step("10 toggles ending open inside the grace window send no lifecycle RPCs", async () => {
        await pressShortcutsWithinArchiveGrace(page, closeReopenToggles(5));

        await expectWorkspaceTabVisible(page, target.id);
        await expect(composer).toBeVisible();
        await expect(archivedCallout).toHaveCount(0);
        await expect(unarchivingCallout).toHaveCount(0);
        await expectAgentTabOrder(page, agents);
        expect(gate.getClientRequestCount("archive_agent_request")).toBe(0);
        expect(gate.getClientRequestCount("agent.unarchive.request")).toBe(0);
        expect(gate.getClientRequestCount("refresh_agent_request")).toBe(0);
        await expectAgentArchivedState(workspace.client, target.id, false);
      });

      await test.step("11 toggles ending closed send one archive RPC, and reopen restores it live", async () => {
        await pressShortcutsWithinArchiveGrace(page, [
          ...closeReopenToggles(5),
          CLOSE_WEB_SHORTCUT,
        ]);

        await expectWorkspaceTabHidden(page, target.id);
        await expectRequestCount(gate, "archive_agent_request", 1);
        expect(gate.getClientRequestCount("agent.unarchive.request")).toBe(0);
        await expectAgentArchivedState(workspace.client, target.id, true);

        await page.keyboard.press(REOPEN_WEB_SHORTCUT);
        await expectWorkspaceTabVisible(page, target.id);
        await expectAgentTabOrder(page, agents);
        await expect(composer).toBeVisible();
        await expect(archivedCallout).toHaveCount(0);
        await expectRequestCount(gate, "agent.unarchive.request", 1);
        await expectAgentArchivedState(workspace.client, target.id, false);
      });

      await test.step("reopening while the archive is in flight keeps position and serializes the RPCs", async () => {
        const archivesBefore = gate.getClientRequestCount("archive_agent_request");
        const unarchivesBefore = gate.getClientRequestCount("agent.unarchive.request");
        await selectWorkspaceAgentTab(page, target.id);

        gate.holdNextClientRequest("archive_agent_request");
        await page.keyboard.press(CLOSE_WEB_SHORTCUT);
        await gate.waitForHeldClientRequest();

        await page.keyboard.press(REOPEN_WEB_SHORTCUT);
        await expectWorkspaceTabVisible(page, target.id);
        await expectAgentTabOrder(page, agents);
        await expect(composer).toBeVisible();
        await expect(archivedCallout).toHaveCount(0);
        await expect(unarchivingCallout).toHaveCount(0);
        expect(gate.getClientRequestCount("agent.unarchive.request")).toBe(unarchivesBefore);

        gate.releaseHeldClientRequest();
        await expectRequestCount(gate, "agent.unarchive.request", unarchivesBefore + 1);
        await gate.waitForServerMessage("agent.unarchive.response", unarchivesBefore + 1);
        expect(gate.getClientRequestCount("archive_agent_request") - archivesBefore).toBe(1);
        expect(gate.getClientRequestCount("refresh_agent_request")).toBe(0);
        await expectAgentArchivedState(workspace.client, target.id, false);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("an agent link opens on the cached workspace and never overrides a later tab choice", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const workspace = await seedWorkspace({ repoPrefix: "tab-link-cached-" });
    const seeded: SeededWorkspace[] = [workspace];
    try {
      const gate = await installDaemonWebSocketGate(page);
      const owner = { cwd: workspace.repoPath, workspaceId: workspace.workspaceId };
      const linked = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Linked Agent",
      });
      const picked = await createMockIdleAgent(workspace.client, {
        ...owner,
        title: "Picked Agent",
      });
      await openWorkspaceWithAgents(page, [linked, picked]);
      await selectWorkspaceAgentTab(page, picked.id);
      await waitForWorkspaceInReplicaCache(page, workspace.workspaceId);

      await test.step("the link selects its agent before the host lists its workspaces", async () => {
        gate.holdNextClientRequest("fetch_workspaces_request");
        await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: linked.id });
        await gate.waitForHeldClientRequest();
        await expectWorkspaceAgentTabSelected(page, linked.id);
      });

      await test.step("a tab chosen meanwhile stays selected once the list arrives", async () => {
        await selectWorkspaceAgentTab(page, picked.id);
        // Only the held list can bring this workspace, so its row shows the list has been applied.
        const added = await seedWorkspace({ repoPrefix: "tab-link-added-" });
        seeded.push(added);
        gate.releaseHeldClientRequest();
        await waitForWorkspaceInSidebar(page, {
          serverId: getServerId(),
          workspaceId: added.workspaceId,
        });
        await expectWorkspaceAgentTabSelected(page, picked.id);
      });
    } finally {
      await Promise.all(seeded.map((entry) => entry.cleanup()));
    }
  });

  test("Close to the right across a cross-workspace subagent sends one request and reopens the last tab", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const parentWorkspace = await seedWorkspace({ repoPrefix: "tab-bulk-parent-" });
    const childWorkspace = await seedWorkspace({ repoPrefix: "tab-bulk-child-" });
    try {
      const gate = await installDaemonWebSocketGate(page);
      const parent = await createMockIdleAgent(parentWorkspace.client, {
        cwd: parentWorkspace.repoPath,
        workspaceId: parentWorkspace.workspaceId,
        title: "Parent Root",
      });
      const childOwner = {
        cwd: childWorkspace.repoPath,
        workspaceId: childWorkspace.workspaceId,
      };
      const left = await createMockIdleAgent(childWorkspace.client, {
        ...childOwner,
        title: "Anchor Left Agent",
      });
      await openWorkspaceWithAgents(page, [left]);
      const middle = await createMockIdleAgent(childWorkspace.client, {
        ...childOwner,
        title: "Middle Normal Agent",
      });
      await openWorkspaceWithAgents(page, [middle]);

      const child = await childWorkspace.client.createAgent({
        ...childOwner,
        provider: "mock",
        title: "Cross Workspace Child",
        modeId: "load-test",
        model: "five-minute-stream",
        initialPrompt: "stay running",
        labels: { [PARENT_AGENT_ID_LABEL]: parent.id },
      });
      await childWorkspace.client.waitForAgentUpsert(
        child.id,
        (snapshot) => snapshot.status === "running",
        15_000,
      );
      await openWorkspaceWithAgents(page, [
        { ...childOwner, id: child.id, title: "Cross Workspace Child" },
      ]);
      await expectAgentTabOrder(page, [left, middle, child]);

      gate.holdNextClientRequest("close_items_request");
      const confirmed = acceptNextDialog(page);
      await chooseFromTabContextMenu(
        page,
        page.getByTestId(`workspace-tab-agent_${left.id}`).filter({ visible: true }).first(),
        "Close to the right",
      );
      await confirmed;

      await expectWorkspaceTabHidden(page, middle.id);
      await expectWorkspaceTabHidden(page, child.id);
      await gate.waitForHeldClientRequest();
      expect(gate.getClientRequestCount("close_items_request")).toBe(1);

      // Reopen the last closed tab while close_items_request is still in flight.
      await page.keyboard.press(REOPEN_WEB_SHORTCUT);
      await expectWorkspaceTabVisible(page, child.id);
      await expectWorkspaceTabHidden(page, middle.id);

      gate.releaseHeldClientRequest();
      await expectAgentArchivedState(childWorkspace.client, middle.id, true);
      await expectAgentArchivedState(childWorkspace.client, child.id, false);
      expect(gate.getClientRequestCount("close_items_request")).toBe(1);
    } finally {
      await childWorkspace.cleanup();
      await parentWorkspace.cleanup();
    }
  });
});

test.describe("Workspace tabs on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the tab switcher renames, creates, and returns to tabs, and a closed agent can be reopened", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const initialTitle = `switcher-rename-${randomUUID().slice(0, 8)}`;
    const renamed = "Renamed from the dropdown";
    const session = await seedMockAgentWorkspace({
      repoPrefix: "workspace-switcher-rename-",
      title: initialTitle,
    });

    try {
      await openAgentRoute(page, session);
      await expect(page.getByTestId("workspace-tab-switcher-trigger")).toBeVisible({
        timeout: 30_000,
      });
      await expectTabCount(page, 1);

      await test.step("rename the agent from its actions sheet", async () => {
        await openTabSwitcher(page);
        await expectOneSheetOpen(page);
        const menu = `workspace-tab-menu-agent_${session.agentId}`;
        await page.getByTestId(`${menu}-trigger`).click();
        await tapSettledRow(page.getByTestId(`${menu}-rename`));
        await renameTab(page, `workspace-tab-rename-modal-agent-${session.agentId}`, {
          title: renamed,
          expectedCurrentTitle: initialTitle,
        });
        await expect(page.getByText(renamed, { exact: true })).toBeVisible();
        await expectTabCount(page, 1);
        await expectAgentTitle(session.client, session.agentId, renamed);
        await expectOneSheetOpen(page);
        await expect(page.getByText("Rename agent", { exact: true })).toBeHidden();
      });

      await test.step("closing the only agent shows an Undo toast and Reopen closed tab brings it back", async () => {
        await expectOneSheetOpen(page);
        await page
          .getByRole("button", { name: `Open menu for ${renamed}` })
          .first()
          .click();
        await tapSettledRow(page.getByRole("menuitem", { name: "Close", exact: true }));

        await expect(page.getByText("Agent archived", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Undo", exact: true })).toHaveText("Undo");
        await expectAgentArchivedState(session.client, session.agentId, true);

        // Wait for the row actions sheet to finish unmounting before tapping the switcher backdrop.
        await expectOneSheetOpen(page);
        await tapSheetBackdrop(page);
        await expectNoSheetOpen(page);
        await openCompactWorkspaceMenu(page);
        await expect(page.getByRole("menuitem", { name: /^Archived agents/ })).toBeVisible();
        await tapSettledRow(page.getByTestId("workspace-header-reopen-closed-tab"));
        await expectAgentArchivedState(session.client, session.agentId, false);
        await expectTabCount(page, 1);
      });

      await test.step("the switcher footer creates terminal and draft tabs, then returns to the chat", async () => {
        await openTabSwitcher(page);
        await page.getByRole("button", { name: "New terminal", exact: true }).click();
        await expectNoSheetOpen(page);
        await expectTabCount(page, 2);
        await expect(page.getByTestId("terminal-surface").filter({ visible: true })).toHaveCount(1);

        await openTabSwitcher(page);
        await page.getByRole("button", { name: "New agent", exact: true }).click();
        await expectNoSheetOpen(page);
        await expectTabCount(page, 3);
        await expect(
          page.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true }),
        ).toHaveCount(1);

        await selectTabFromSwitcher(page, renamed);
        await expectTabCount(page, 3);

        await openTabSwitcher(page);
        await expect(page.getByText(renamed, { exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expectNoSheetOpen(page);
      });
    } finally {
      await session.cleanup();
    }
  });
});

async function renderedOpacity(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    let opacity = 1;
    for (let node: Element | null = element; node; node = node.parentElement) {
      opacity *= Number.parseFloat(getComputedStyle(node).opacity);
    }
    return opacity;
  });
}
test("shows the complete long title in the tab context menu", async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 800, height: 1000 });
  const workspace = await seedWorkspace({ repoPrefix: "workspace-tab-full-title-" });

  try {
    const title =
      "检查 Android 平板模式下多个工作区标签的标题显示与选中状态，确保长标题可以完整阅读。".repeat(
        3,
      );
    const agent = await createIdleAgent(workspace.client, {
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title,
    });
    await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
    const tab = page.getByTestId(`workspace-tab-agent_${agent.id}`);
    await tab.click({ button: "right" });
    const rename = page.getByRole("menuitem", { name: "Rename", exact: true });
    await expect(rename).toBeVisible();
    await expect.poll(() => renderedOpacity(rename)).toBeGreaterThanOrEqual(0.99);
    const screenshot = testInfo.outputPath("tab-context-menu.png");
    await page.screenshot({ path: screenshot });
    await testInfo.attach("tab-context-menu", { path: screenshot, contentType: "image/png" });
    const heading = page.getByTestId(`workspace-tab-title-agent_${agent.id}`);
    await expect(heading).toBeVisible();
    await expect(heading).toHaveText(title);
    const text = heading.locator("[dir=auto]");
    const geometry = await text.evaluate((node) => ({
      height: node.getBoundingClientRect().height,
      fontSize: Number.parseFloat(getComputedStyle(node).fontSize),
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
    }));
    expect(geometry.height).toBeGreaterThan(geometry.fontSize * 2);
    expect(geometry.scrollHeight).toBeLessThanOrEqual(geometry.clientHeight + 1);
    await expect(page.getByRole("menuitem", { name: "Rename", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(heading).not.toBeVisible();
    await page.setViewportSize({ width: 900, height: 400 });
    await tab.click({ button: "right" });
    await expect(heading).toBeVisible();
    const close = page.getByRole("menuitem", { name: "Close", exact: true });
    await close.scrollIntoViewIfNeeded();
    await expect(close).toBeInViewport();
    await close.click({ trial: true });
    await page.keyboard.press("Escape");
    await expect(heading).not.toBeVisible();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  } finally {
    await workspace.cleanup();
  }
});
