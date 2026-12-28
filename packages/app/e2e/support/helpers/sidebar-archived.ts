import { expect, type Locator, type Page } from "@playwright/test";
import { createMockIdleAgent } from "./archive-tab";
import { seedWorkspace, type SeedDaemonClient, type SeededWorkspace } from "./seed-client";
import { getServerId } from "./server-id";
import { getOrInstallDaemonWebSocketGate, type ClientRequest } from "./daemon-websocket-gate";

export interface SeededRepo extends SeededWorkspace {
  /** Another workspace in the same project, optionally with an agent that has finished. */
  addWorkspace(title: string, options?: { agentTitle?: string }): Promise<string>;
}

export async function seedRepo(title: string): Promise<SeededRepo> {
  const seeded = await seedWorkspace({ repoPrefix: "sidebar-archived-", title });
  return {
    ...seeded,
    addWorkspace: async (workspaceTitle, options) => {
      const created = await seeded.client.createWorkspace({
        source: { kind: "directory", path: seeded.repoPath, projectId: seeded.projectId },
        title: workspaceTitle,
      });
      if (!created.workspace) throw new Error(created.error ?? "Failed to create workspace");
      if (options?.agentTitle) {
        await createMockIdleAgent(seeded.client, {
          cwd: seeded.repoPath,
          workspaceId: created.workspace.id,
          title: options.agentTitle,
        });
      }
      return created.workspace.id;
    },
  };
}

/** Drops what earlier specs on this worker's daemon left archived. */
export async function forgetArchivedWorkspaces(client: SeedDaemonClient): Promise<void> {
  for (;;) {
    const { workspaces } = await client.listArchivedWorkspaces({
      limit: 200,
      includeBackground: true,
    });
    if (workspaces.length === 0) return;
    for (const projectId of new Set(workspaces.map((workspace) => workspace.projectId))) {
      await client.removeProject(projectId);
    }
  }
}

/** The host answers everything except the requests `fails` picks, which get `error`. */
async function failHostRequests(
  page: Page,
  fails: (request: ClientRequest) => boolean,
  error: string,
): Promise<void> {
  const gate = await getOrInstallDaemonWebSocketGate(page);
  gate.routeClientRequests((request) => (fails(request) ? "refuse" : "answer"), error);
}

export async function failArchiveSearch(page: Page, query: string): Promise<void> {
  await failHostRequests(
    page,
    (request) => request.type === "workspace.archive.list.request" && request.query === query,
    "Test archive search failure.",
  );
}

/** The host fails every question about whether it holds one workspace archived. */
export async function failArchiveLookup(page: Page, workspaceId: string): Promise<void> {
  await failHostRequests(
    page,
    (request) =>
      request.type === "workspace.archive.list.request" && request.workspaceId === workspaceId,
    "Test archive lookup failure.",
  );
}

/**
 * The host refuses the first unarchive and holds the second until the returned function is
 * called. It answers the rest at once.
 */
export async function refuseFirstUnarchiveAndHoldSecond(page: Page): Promise<() => void> {
  let unarchives = 0;
  const gate = await getOrInstallDaemonWebSocketGate(page);
  const route = gate.routeClientRequests((request) => {
    if (request.type !== "workspace.recovery.restore.request") return "answer";
    unarchives += 1;
    if (unarchives === 1) return "refuse";
    return unarchives === 2 ? "hold" : "answer";
  }, "Test unarchive failure.");
  return () => {
    route.release();
  };
}

export interface HeldArchiveAnswers {
  /** Holds every following request until `release`. */
  hold(): void;
  /** Sends the held requests on, and answers the rest at once again. */
  release(): void;
  /** Waits for at least one held request, releases it, and awaits all matching replies. */
  releaseAndWait(): Promise<void>;
}

/**
 * Holds the host's answers to the Archived tab's unqueried lists: the open workspace's archived
 * agents, or the archived workspaces. That is the synced head and the list request a client sends
 * while it has no head. Each answers late on its own, as a slow host would.
 */
export async function holdArchivedListAnswers(
  page: Page,
  list: "archived-agents" | "archived-workspaces",
): Promise<HeldArchiveAnswers> {
  let holding = false;
  const asks = (request: ClientRequest) =>
    list === "archived-agents"
      ? request.type === "agent.archive.sync.request" ||
        (request.type === "fetch_agent_history_request" && request.filter?.archivedOnly === true)
      : request.type === "workspace.archive.sync.request" ||
        (request.type === "workspace.archive.list.request" &&
          !request.query &&
          !request.workspaceId);
  const gate = await getOrInstallDaemonWebSocketGate(page);
  const route = gate.routeClientRequests(
    (request) => (holding && asks(request) ? "hold" : "answer"),
    "Held archive list answers do not fail.",
  );
  return {
    hold: () => {
      holding = true;
    },
    release: () => {
      holding = false;
      route.release();
    },
    releaseAndWait: async () => {
      await route.waitForHeldRequest({ requireRequestId: true });
      holding = false;
      const requestIds = route.release();
      for (const requestId of requestIds) {
        await route.waitForResponse(requestId);
      }
    },
  };
}

/**
 * Archives one at a time, each at a later millisecond than the one before. A host can archive
 * two within a millisecond, and the list then orders them by ID, not by which came last.
 */
export async function archiveInOrder(
  client: SeedDaemonClient,
  workspaceIds: readonly string[],
): Promise<void> {
  for (const workspaceId of workspaceIds) {
    const result = await client.archiveWorkspace(workspaceId);
    if (!result.archivedAt) throw new Error(result.error ?? "Failed to archive workspace");
    await expect.poll(() => Date.now()).toBeGreaterThan(Date.parse(result.archivedAt));
  }
}

/** Opens Command Center straight onto the Archived tab via the desktop sidebar footer button. */
export async function openArchivedTabFromSidebarFooter(page: Page): Promise<Locator> {
  const button = page.locator('[data-testid="sidebar-archived"]:visible');
  await expect(button).toBeVisible({ timeout: 30_000 });
  await button.click();
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
}

/** An archived workspace's row in the Command Center's Archived tab or search results. */
export function archivedResult(page: Page, workspaceId: string, serverId = getServerId()): Locator {
  return page
    .getByTestId("command-center-panel")
    .getByTestId(`command-center-workspace-${serverId}:${workspaceId}`);
}

export function unarchiveResultButton(
  page: Page,
  workspaceId: string,
  serverId = getServerId(),
): Locator {
  return page
    .getByTestId("command-center-panel")
    .getByTestId(`command-center-unarchive-${serverId}:${workspaceId}`);
}

export function liveRow(page: Page, workspaceId: string): Locator {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

/** The scroll of the live list, in project or status grouping. */
function liveList(page: Page): Locator {
  return page.locator(
    '[data-testid="sidebar-project-workspace-list-scroll"], [data-testid="sidebar-status-list-scroll"]',
  );
}

export async function scrollLiveList(page: Page, to: "top" | "end"): Promise<void> {
  await liveList(page).evaluate((element, edge) => {
    element.scrollTop = edge === "top" ? 0 : element.scrollHeight;
  }, to);
}

/** The titles the command center's archived list shows, top to bottom. */
export async function expectArchivedList(panel: Locator, titles: readonly string[]): Promise<void> {
  const rows = panel.locator(`[data-testid^="command-center-workspace-${getServerId()}:"]`);
  await expect(rows).toHaveCount(titles.length, { timeout: 30_000 });
  for (const [index, title] of titles.entries()) {
    await expect(rows.nth(index)).toContainText(title);
  }
}
