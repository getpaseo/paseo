import { expect, type Locator, type Page } from "@playwright/test";
import { createMockIdleAgent } from "./archive-tab";
import { daemonWsRoutePattern } from "./daemon-port";
import { seedWorkspace, type SeedDaemonClient, type SeededWorkspace } from "./seed-client";
import { getServerId } from "./server-id";
import { parseWsJsonFrame } from "./ws-frames";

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

interface RequestFrame {
  message?: { type?: string; requestId?: string; query?: string; workspaceId?: string };
}

type HostRequest = NonNullable<RequestFrame["message"]>;

type HostAnswer = "answer" | "refuse" | "hold";

/**
 * The host answers each request as `decide` says: as usual, with `error`, or only once the
 * returned function is called.
 */
async function routeHostRequests(
  page: Page,
  decide: (request: HostRequest) => HostAnswer,
  error: string,
): Promise<() => void> {
  const held: (() => void)[] = [];
  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => ws.send(message));
    ws.onMessage((message) => {
      const request = parseWsJsonFrame<RequestFrame>(message)?.message;
      const answer = request ? decide(request) : "answer";
      if (answer === "answer" || !request) {
        server.send(message);
        return;
      }
      if (answer === "hold") {
        held.push(() => server.send(message));
        return;
      }
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "rpc_error",
            payload: {
              requestId: request.requestId,
              requestType: request.type,
              error,
              code: "transport",
            },
          },
        }),
      );
    });
  });
  return () => {
    for (const send of held.splice(0)) send();
  };
}

/** The host answers everything except the requests `fails` picks, which get `error`. */
async function failHostRequests(
  page: Page,
  fails: (request: HostRequest) => boolean,
  error: string,
): Promise<void> {
  await routeHostRequests(page, (request) => (fails(request) ? "refuse" : "answer"), error);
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
  return routeHostRequests(
    page,
    (request) => {
      if (request.type !== "workspace.recovery.restore.request") return "answer";
      unarchives += 1;
      if (unarchives === 1) return "refuse";
      return unarchives === 2 ? "hold" : "answer";
    },
    "Test unarchive failure.",
  );
}

/** The row shows its unarchive in progress, in place of its time and menu. */
export async function expectUnarchiving(page: Page, workspaceId: string): Promise<void> {
  await expect(
    archivedRow(page, workspaceId).getByTestId("workspace-archive-pending-indicator"),
  ).toBeVisible();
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

export function archivedHeader(page: Page): Locator {
  return page.getByTestId("sidebar-archived-section-header");
}

export function archivedRow(page: Page, workspaceId: string, serverId = getServerId()): Locator {
  return page.getByTestId(`sidebar-archived-row-${serverId}:${workspaceId}`);
}

/** An archived workspace's row in the Command Center's Archived list or search results. */
export function archivedResult(page: Page, workspaceId: string, serverId = getServerId()): Locator {
  return page
    .getByTestId("command-center-panel")
    .getByTestId(`command-center-workspace-${serverId}:${workspaceId}`);
}

export function liveRow(page: Page, workspaceId: string): Locator {
  return page.getByTestId(`sidebar-workspace-row-${getServerId()}:${workspaceId}`);
}

/** The titles of the rows the Archived group shows, top to bottom. */
export function archivedTitles(page: Page): Locator {
  return page
    .getByTestId("sidebar-archived-group")
    .locator('[data-testid^="sidebar-workspace-title-"]');
}

/** Waits until the open group shows fewer than `count` rows. */
export async function expectArchivedRowsFewerThan(page: Page, count: number) {
  await expect.poll(() => archivedTitles(page).count()).toBeLessThan(count);
}

/** The scroll of the live list above Archived, in project or status grouping. */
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

/** How far the live list is scrolled, to tell whether something moved it. */
export function liveListScrollOffset(page: Page): Promise<number> {
  return liveList(page).evaluate((element) => element.scrollTop);
}

/** The fade the list dissolves into above Archived while rows run on out of sight under it. */
export function listCutOffFade(page: Page): Locator {
  return page.getByTestId("sidebar-list-cut-off-fade");
}

/** Moves the pointer onto the Archived header and returns where it is, to press there again. */
export async function pointAtArchivedHeader(page: Page): Promise<{ x: number; y: number }> {
  const box = await archivedHeader(page).boundingBox();
  if (!box) throw new Error("The Archived header is not on screen");
  const pointer = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(pointer.x, pointer.y);
  return pointer;
}

export async function toggleArchivedGroup(page: Page): Promise<void> {
  await archivedHeader(page).click();
}

export async function expectArchivedGroup(
  page: Page,
  state: "open" | "closed",
  titles: readonly string[],
): Promise<void> {
  await expect(archivedHeader(page)).toHaveAttribute("aria-expanded", String(state === "open"), {
    timeout: 30_000,
  });
  await expect(archivedTitles(page)).toHaveText([...titles], { timeout: 30_000 });
}

/** The Archived bar and these rows take a press: nothing, such as a toast, sits over them. */
export async function expectArchivedGroupInReach(
  page: Page,
  workspaceIds: readonly string[],
): Promise<void> {
  await archivedHeader(page).click({ trial: true, timeout: 5_000 });
  for (const workspaceId of workspaceIds) {
    await archivedRow(page, workspaceId).click({ trial: true, timeout: 5_000 });
  }
}

export async function expectArchiveTimeOnEveryRow(page: Page, count: number): Promise<void> {
  await expect(
    page.getByTestId("sidebar-archived-group").getByTestId("sidebar-workspace-timestamp"),
  ).toHaveText(Array(count).fill("now"));
}

/**
 * The Archived header shows what the rows are, so no row draws its own archived badge; a screen
 * reader still hears "Archived" on every row, because it does not hear the header with each one.
 */
export async function expectRowsMarkedArchivedOnlyForScreenReaders(
  page: Page,
  count: number,
): Promise<void> {
  const group = page.getByTestId("sidebar-archived-group");
  await expect(group.getByRole("button", { name: /, Archived$/ })).toHaveCount(count);
  await expect(group.getByText("Archived", { exact: true })).toHaveCount(1);
}

export async function unarchiveFromRowMenu(page: Page, workspaceId: string): Promise<void> {
  const key = `${getServerId()}:${workspaceId}`;
  await archivedRow(page, workspaceId).hover();
  await page.getByTestId(`sidebar-archived-kebab-${key}`).click();
  await page.getByTestId(`sidebar-archived-menu-unarchive-${key}`).click();
}

export async function unarchiveFromContextMenu(page: Page, workspaceId: string): Promise<void> {
  const key = `${getServerId()}:${workspaceId}`;
  await archivedRow(page, workspaceId).click({ button: "right" });
  await page.getByTestId(`sidebar-archived-context-unarchive-${key}`).click();
}

/** The titles the command center's archived list shows, top to bottom. */
export async function expectArchivedList(panel: Locator, titles: readonly string[]): Promise<void> {
  const rows = panel.locator(`[data-testid^="command-center-workspace-${getServerId()}:"]`);
  await expect(rows).toHaveCount(titles.length, { timeout: 30_000 });
  for (const [index, title] of titles.entries()) {
    await expect(rows.nth(index)).toContainText(title);
  }
}

/** Each result's time reads in full. Text cut off by an ellipsis still has all of it in the DOM. */
export async function expectResultTimesUncut(panel: Locator, count: number): Promise<void> {
  const times = panel.getByTestId("command-center-result-timestamp");
  await expect(times).toHaveCount(count, { timeout: 30_000 });
  await expect
    .poll(() => times.evaluateAll((nodes) => nodes.filter((n) => n.scrollWidth > n.clientWidth)))
    .toHaveLength(0);
}

/** Where the list's fade and Archived's top edge were in one painted frame. */
export interface ArchivedEdgeFrame {
  /** Which press it followed, and which frame after the press. */
  press: number;
  frame: number;
  /**
   * The fade's painted bottom, or null when the frame painted no fade. The bar hides whatever
   * slides below its top, the fade included.
   */
  fadeBottom: number | null;
  /** The top of whatever Archived shows highest: its rows, or its bar when no row is up. */
  edge: number;
  /** The top of Archived's bar, which never moves. */
  bar: number;
}

/**
 * Presses at `pointer` `presses` times, recording every frame painted from just before each press
 * until the group has come to rest after it.
 */
export async function recordArchivedEdge(
  page: Page,
  pointer: { x: number; y: number },
  presses: number,
): Promise<ArchivedEdgeFrame[]> {
  const frames: ArchivedEdgeFrame[] = [];
  for (let press = 0; press < presses; press += 1) {
    await page.evaluate((pressIndex) => {
      const recorded: ArchivedEdgeFrame[] = [];
      const state = window as unknown as { __archivedEdge?: ArchivedEdgeFrame[] };
      state.__archivedEdge = recorded;
      const sample = () => {
        if (state.__archivedEdge !== recorded) return;
        const bar = document
          .querySelector('[data-testid="sidebar-archived-section-header"]')!
          .getBoundingClientRect().top;
        const rows = document.querySelector('[data-testid="sidebar-archived-rows"]');
        const fade = document.querySelector('[data-testid="sidebar-list-cut-off-fade"]');
        recorded.push({
          press: pressIndex,
          frame: recorded.length,
          fadeBottom: fade ? Math.min(fade.getBoundingClientRect().bottom, bar) : null,
          edge: Math.min(bar, rows ? rows.getBoundingClientRect().top : bar),
          bar,
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, press);
    // A frame at rest before the press, so the recording starts where the group was.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as unknown as { __archivedEdge: ArchivedEdgeFrame[] }).__archivedEdge.length,
        ),
      )
      .toBeGreaterThan(0);
    await page.mouse.click(pointer.x, pointer.y);
    // At rest once the edge has held still for a quarter of a second.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const recorded = (window as unknown as { __archivedEdge: ArchivedEdgeFrame[] })
            .__archivedEdge;
          const last = recorded.slice(-15);
          return last.length === 15 && last.every((frame) => frame.edge === last[0]!.edge);
        }),
      )
      .toBe(true);
    frames.push(
      ...(await page.evaluate(() => {
        const state = window as unknown as { __archivedEdge?: ArchivedEdgeFrame[] };
        const recorded = state.__archivedEdge ?? [];
        state.__archivedEdge = undefined;
        return recorded;
      })),
    );
  }
  return frames;
}

/**
 * The list's fade sits on Archived's top edge in every frame it paints, and is painted in every
 * frame where the list runs on under that edge: in all of them, or only while rows are up. Each
 * press moves the edge and paints it part-way at least once, so the frames hold the slide itself.
 */
export function expectFadeOnArchivedEdge(
  frames: readonly ArchivedEdgeFrame[],
  listRunsOnUnder: "always" | "while-rows-are-up",
): void {
  for (const press of new Set(frames.map((frame) => frame.press))) {
    const edges = frames.filter((frame) => frame.press === press).map((frame) => frame.edge);
    const from = edges[0]!;
    const to = edges[edges.length - 1]!;
    expect(Math.abs(to - from), `press ${press + 1} moves Archived's edge`).toBeGreaterThan(1);
    const partWay = edges.filter(
      (edge) => edge > Math.min(from, to) + 1 && edge < Math.max(from, to) - 1,
    );
    expect(partWay.length, `frames of press ${press + 1} with the edge part-way`).toBeGreaterThan(
      0,
    );
  }
  const detached = frames.filter(
    (frame) => frame.fadeBottom !== null && Math.abs(frame.fadeBottom - frame.edge) > 1,
  );
  expect(detached, "frames whose fade is away from Archived's top edge").toEqual([]);
  const unfaded = frames.filter(
    (frame) =>
      frame.fadeBottom === null && (listRunsOnUnder === "always" || frame.edge < frame.bar - 1),
  );
  expect(unfaded, "frames whose edge cuts the list with no fade").toEqual([]);
}
