import { expect, type Locator, type Page } from "@playwright/test";
import {
  archiveAgentFromDaemon,
  createMockIdleAgent,
  type ArchiveTabAgent,
  type IdleAgentSeedClient,
} from "./archive-tab";
import {
  expectCommandCenterTab,
  expectCommandCenterTabs,
  openCommandCenterWithShortcut,
} from "./command-center";
import type { DaemonWebSocketGate } from "./daemon-websocket-gate";
import type { SeedDaemonClient } from "./seed-client";
import { seedSubagent } from "./subagents";

const LIST_TITLE = "Archived agents";
const LIST_TITLE_PATTERN = new RegExp(`^${LIST_TITLE}`);
const MENU_OPEN_ATTEMPT = { timeout: 2_000 };
const MENU_REMOUNT_POLL = { timeout: 1_000 };
const MENU_SETTLE_TIMEOUT = 60_000;

interface ArchivingClient extends IdleAgentSeedClient {
  archiveAgent(agentId: string): Promise<{ archivedAt: string }>;
}

/** Seeds idle agents in a workspace and archives them oldest first, from the daemon. */
export async function seedArchivedAgents(
  client: ArchivingClient,
  input: { cwd: string; workspaceId: string; titles: readonly string[] },
): Promise<ArchiveTabAgent[]> {
  const agents = await Promise.all(
    input.titles.map((title) =>
      createMockIdleAgent(client, { cwd: input.cwd, workspaceId: input.workspaceId, title }),
    ),
  );
  for (const agent of agents) {
    await archiveAgentFromDaemon(client, agent.id);
  }
  return agents;
}

/** Seeds an agent with idle subagents, then archives it, which archives them too. */
export async function seedArchivedParentWithSubagents(
  client: SeedDaemonClient,
  input: { cwd: string; workspaceId: string; title: string; subagentTitles: readonly string[] },
): Promise<{ parent: ArchiveTabAgent; subagents: { id: string; title: string }[] }> {
  const parent = await createMockIdleAgent(client, {
    cwd: input.cwd,
    workspaceId: input.workspaceId,
    title: input.title,
  });
  const workspace = { client, repoPath: input.cwd, workspaceId: input.workspaceId };
  const subagents = [];
  for (const title of input.subagentTitles) {
    const subagent = await seedSubagent(workspace, { parentId: parent.id, title });
    await client.waitForAgentUpsert(subagent.id, (snapshot) => snapshot.status === "idle", 30_000);
    subagents.push(subagent);
  }
  await archiveAgentFromDaemon(client, parent.id);
  return { parent, subagents };
}

function menuItem(page: Page, name: string | RegExp): Locator {
  return page.getByRole("menuitem", { name }).filter({ visible: true });
}

function archivedAgentsMenuContent(page: Page): Locator {
  return page.locator('[data-testid^="archived-agents-menu-"]:visible');
}

/**
 * Opens the workspace header menu and its Archived agents page or flyout, retrying if an initial
 * layout transition or reconnect remounts the header and closes the menu mid-sequence.
 *
 * When `expectedTitles` is provided, waits for those agents to appear in that open menu and only
 * reopens the menu if a header remount closes it — never reopening a menu that stayed visible with
 * stale rows.
 */
export async function openArchivedAgentsMenu(
  page: Page,
  options?: { expectedTitles?: readonly string[] },
): Promise<void> {
  await expect(async () => {
    if ((await archivedAgentsMenuContent(page).count()) === 0) {
      await closeHeaderMenu(page, MENU_OPEN_ATTEMPT);
      await page
        .getByTestId("workspace-header-menu-trigger")
        .filter({ visible: true })
        .click(MENU_OPEN_ATTEMPT);
      await menuItem(page, LIST_TITLE_PATTERN).click(MENU_OPEN_ATTEMPT);
      await expect(archivedAgentsMenuContent(page).first()).toBeVisible(MENU_OPEN_ATTEMPT);
    }
    if (options?.expectedTitles) {
      await expectArchivedAgentsMenu(page, options.expectedTitles, MENU_REMOUNT_POLL);
    }
  }).toPass({ timeout: MENU_SETTLE_TIMEOUT });
}

export async function closeHeaderMenu(page: Page, options?: { timeout: number }): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(menuItem(page, LIST_TITLE_PATTERN)).toHaveCount(0, options);
  await expect(archivedAgentsMenuContent(page)).toHaveCount(0, options);
}

/** The menu lists exactly these agents, latest archived first. */
export async function expectArchivedAgentsMenu(
  page: Page,
  titles: readonly string[],
  options: { timeout: number } = { timeout: 30_000 },
): Promise<void> {
  const rows = page.locator('[data-testid^="archived-agents-menu-agent-"]:visible');
  await expect(rows).toHaveCount(titles.length, options);
  for (const [index, title] of titles.entries()) {
    await expect(rows.nth(index)).toContainText(title, options);
  }
  await expect(menuItem(page, "Show all")).toBeVisible(options);
}

export async function expectArchivedAgentsMenuEmpty(page: Page): Promise<void> {
  await expect(page.getByText("No archived agents").filter({ visible: true })).toBeVisible({
    timeout: 30_000,
  });
}

export async function openArchivedAgentFromMenu(page: Page, title: string): Promise<void> {
  await menuItem(page, new RegExp(`^${title}`)).click();
}

export async function showAllArchivedAgents(page: Page): Promise<Locator> {
  await menuItem(page, "Show all").click();
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  await expectCommandCenterTab(panel, "Archived");
  await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
  return panel;
}

/** Opens the open workspace's archived agents via Command Center's Archived tab. */
export async function openArchivedAgentsFromCommandCenter(page: Page): Promise<Locator> {
  await openCommandCenterWithShortcut(page);
  const panel = page.getByTestId("command-center-panel");
  await panel.getByTestId("command-center-tab-archived").click();
  await expectCommandCenterTab(panel, "Archived");
  return panel;
}

function archivedAgentResults(panel: Locator): Locator {
  return panel.locator('[data-testid^="command-center-archived-agent-"]');
}

/** The sub-list shows exactly these agents, top to bottom. */
export async function expectArchivedAgentsList(
  panel: Locator,
  titles: readonly string[],
): Promise<void> {
  const rows = archivedAgentResults(panel);
  await expect(rows).toHaveCount(titles.length, { timeout: 30_000 });
  for (const [index, title] of titles.entries()) {
    await expect(rows.nth(index)).toContainText(title);
  }
}

export async function searchArchivedAgents(panel: Locator, query: string): Promise<void> {
  await panel.getByTestId("command-center-input").fill(query);
}

export async function openArchivedAgentFromList(panel: Locator, agentId: string): Promise<void> {
  await panel.getByTestId(`command-center-archived-agent-${agentId}`).click();
  await expect(panel).not.toBeVisible();
}

/** The untyped Archived tab shows the latest few agents, and Show all lists the rest in place. */
export async function expandArchivedAgents(panel: Locator, cap: number): Promise<void> {
  await expect(archivedAgentResults(panel)).toHaveCount(cap, { timeout: 30_000 });
  await panel.getByRole("button", { name: "Show all archived agents" }).click();
  await expect(archivedAgentResults(panel)).not.toHaveCount(cap, { timeout: 30_000 });
}

/** Scrolls the sub-list down until the host's later pages bring in this agent. */
export async function scrollArchivedAgentsUntil(panel: Locator, agentId: string): Promise<void> {
  const results = panel.getByTestId("command-center-results");
  const target = panel.getByTestId(`command-center-archived-agent-${agentId}`);
  await expect(async () => {
    await results.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(target).toBeAttached({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
}

const REFRESH_REQUEST = "agent.archive.sync.request";

/**
 * Drops the connection and, once it is back, has the host fail the open workspace's archived
 * agents refresh with a temporary error. The try after that stays unanswered until `recover`.
 * `sawLoadError` says whether the menu ever reported a failure.
 */
export async function reconnectWithFailingArchivedAgents(page: Page, gate: DaemonWebSocketGate) {
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="archived-agents-menu-error"]')) {
        document.body.dataset.sawArchivedAgentsError = "true";
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  await gate.drop();
  const failure = gate.replyToNextClientRequest(
    (request) => request.type === REFRESH_REQUEST,
    () => ({
      type: "agent.archive.sync.response",
      payload: { error: "SQLITE_BUSY: database is locked" },
    }),
  );
  const next = gate.routeClientRequests(
    (request) => (request.type === REFRESH_REQUEST ? "hold" : null),
    "Archived agents refresh held",
  );
  gate.restore();
  await failure.wait();
  return {
    sawLoadError: () =>
      page.evaluate(() => document.body.dataset.sawArchivedAgentsError === "true"),
    async recover() {
      await next.waitForHeldRequest();
      next.remove();
      next.release();
    },
  };
}
