import { expect, type Locator, type Page } from "@playwright/test";
import { daemonWsRoutePattern } from "./daemon-port";
import { getServerId } from "./server-id";
import { projectEquivalenceViewKey } from "./project-view-key";
import { parseWsJsonFrame } from "./ws-frames";

export function workspaceRowTestId(workspaceId: string, serverId = getServerId()): string {
  return `sidebar-workspace-row-${serverId}:${workspaceId}`;
}

export interface HostRequest {
  type?: string;
  requestId?: string;
  query?: string;
  workspaceId?: string;
  filter?: { archivedOnly?: boolean };
}

export type HostAnswer = "answer" | "refuse" | "hold";

interface HostRouteRule {
  decide: (request: HostRequest) => HostAnswer | null;
  error: string;
  /** Requests this rule holds, sent on when it releases them. */
  held: (() => void)[];
}

const pageRouters = new WeakMap<Page, { rules: HostRouteRule[] }>();

async function getOrInstallHostRouter(page: Page): Promise<{ rules: HostRouteRule[] }> {
  const existing = pageRouters.get(page);
  if (existing) return existing;

  const router: { rules: HostRouteRule[] } = { rules: [] };
  pageRouters.set(page, router);

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      try {
        ws.send(message);
      } catch {
        // client socket already closed
      }
    });
    ws.onMessage((message) => {
      const request = parseWsJsonFrame<{ message?: HostRequest }>(message)?.message;
      let match: { answer: HostAnswer; rule: HostRouteRule } | null = null;
      if (request) {
        for (const rule of router.rules) {
          const answer = rule.decide(request);
          if (answer && answer !== "answer") {
            match = { answer, rule };
            break;
          }
        }
      }
      if (!match || !request || match.answer === "answer") {
        try {
          server.send(message);
        } catch {
          // server socket already closed
        }
        return;
      }
      if (match.answer === "hold") {
        match.rule.held.push(() => {
          try {
            server.send(message);
          } catch {
            // server socket already closed
          }
        });
        return;
      }
      try {
        ws.send(
          JSON.stringify({
            type: "session",
            message: {
              type: "rpc_error",
              payload: {
                requestId: request.requestId,
                requestType: request.type,
                error: match.rule.error,
                code: "transport",
              },
            },
          }),
        );
      } catch {
        // client socket already closed
      }
    });
  });

  return router;
}

/**
 * Installs or appends a rule answering host requests as `decide` says (`null` / `"answer"`
 * passes through, `"refuse"` replies with `error`, `"hold"` buffers until the returned function).
 */
export async function routeHostRequests(
  page: Page,
  decide: (request: HostRequest) => HostAnswer | null,
  error: string,
): Promise<() => void> {
  const router = await getOrInstallHostRouter(page);
  const rule: HostRouteRule = { decide, error, held: [] };
  router.rules.push(rule);
  return () => {
    for (const send of rule.held.splice(0)) send();
  };
}

interface ContextMenuAnchor {
  x: number;
  y: number;
}

async function openContextMenuAtRowPoint(
  page: Page,
  rowTestID: string,
  menuTestID: string,
): Promise<ContextMenuAnchor> {
  const row = page.getByTestId(rowTestID);
  await expect(row).toBeVisible({ timeout: 30_000 });
  const bounds = await row.boundingBox();
  if (!bounds) throw new Error(`Could not measure ${rowTestID}`);

  const anchor = {
    x: bounds.x + Math.min(60, bounds.width / 2),
    y: bounds.y + bounds.height / 2,
  };
  await page.mouse.click(anchor.x, anchor.y, { button: "right" });
  await expect(page.getByTestId(menuTestID)).toBeVisible({ timeout: 10_000 });
  return anchor;
}

async function expectContextMenuAtPointer(
  page: Page,
  menuTestID: string,
  anchor: ContextMenuAnchor,
): Promise<void> {
  // The visible measuring surface is replaced when layout places the menu at its anchor.
  await expect(async () => {
    const bounds = await page.getByTestId(menuTestID).boundingBox();
    if (!bounds) throw new Error(`Could not measure ${menuTestID}`);
    expect(Math.abs(bounds.x - anchor.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(bounds.y - (anchor.y + 4))).toBeLessThanOrEqual(2);
  }).toPass({ timeout: 10_000 });
}

export async function openWorkspaceContextMenu(page: Page, workspaceId: string): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  const menuTestID = `sidebar-workspace-context-menu-${workspaceKey}`;
  const anchor = await openContextMenuAtRowPoint(page, workspaceRowTestId(workspaceId), menuTestID);
  await expectContextMenuAtPointer(page, menuTestID, anchor);
}

export async function showWorkspaceHoverCard(page: Page, workspaceId: string): Promise<void> {
  await page.getByTestId(workspaceRowTestId(workspaceId)).hover();
  await expect(page.getByTestId("workspace-hover-card")).toBeVisible();
}

export async function movePointerAwayFromWorkspaceHoverCard(page: Page): Promise<void> {
  // Two moves, so the pointer always moves even when it is already parked here.
  await page.mouse.move(1200, 200, { steps: 5 });
  await page.mouse.move(1200, 400, { steps: 5 });
}

export async function focusWorkspaceRowWithKeyboard(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const row = page.getByTestId(workspaceRowTestId(workspaceId));
  await row.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(row).toBeFocused();
}

export async function scrollWorkspaceList(page: Page): Promise<void> {
  const list = page.getByTestId("sidebar-project-workspace-list-scroll");
  const before = await list.evaluate((element) => element.scrollTop);
  await list.evaluate((element) =>
    element.scrollBy({ top: element.scrollTop > 0 ? -40 : 40, behavior: "instant" }),
  );
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).not.toBe(before);
}

export async function expectWorkspaceHoverCardOpen(page: Page): Promise<void> {
  const cards = page.getByTestId("workspace-hover-card");
  // Keyboard navigation can leave the previous card closing while the next opens.
  // Retry both checks together: another card may mount between count and visibility.
  await expect(async () => {
    expect(await cards.count()).toBe(1);
    expect(await cards.isVisible()).toBe(true);
  }).toPass({ timeout: 10_000 });
}

/** Polls a single DOM snapshot so list order assertions retry cleanly without cross-element races. */
export async function expectDomTestIdOrder(
  scope: Page | Locator,
  selector: string,
  expectedTestIds: readonly string[],
  options: { subject?: string; timeout?: number; dedupe?: boolean } = {},
): Promise<void> {
  const { subject = "rows", timeout = 15_000, dedupe = false } = options;
  await expect
    .poll(
      () =>
        scope.locator(selector).evaluateAll((elements, shouldDedupe) => {
          const seen = new Set<string>();
          const ordered: string[] = [];
          for (const element of elements) {
            const testID = element.getAttribute("data-testid");
            if (!testID) continue;
            if (shouldDedupe) {
              if (seen.has(testID)) continue;
              seen.add(testID);
            }
            ordered.push(testID);
          }
          return ordered;
        }, dedupe),
      { message: `Expected ${subject} in order`, timeout },
    )
    .toEqual([...expectedTestIds]);
}

/** Scans the rows in the given order at about a user's pace, then rests on the last one. */
export async function sweepPointerAcrossWorkspaceRows(
  page: Page,
  workspaceIds: string[],
): Promise<void> {
  const centers: Array<{ x: number; y: number }> = [];
  for (const workspaceId of workspaceIds) {
    const row = page.getByTestId(workspaceRowTestId(workspaceId));
    await expect(row).toBeVisible({ timeout: 30_000 });
    const bounds = await row.boundingBox();
    if (!bounds) throw new Error(`Could not measure the row of ${workspaceId}`);
    centers.push({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
  }
  const [first, ...rest] = centers;
  await page.mouse.move(first!.x, first!.y);
  for (const center of rest) {
    await page.mouse.move(center.x, center.y, { steps: 3 });
  }
}

export async function expectOnlyWorkspaceHoverCardFor(
  page: Page,
  workspaceName: string,
): Promise<void> {
  const cards = page.getByTestId("workspace-hover-card");
  await expect(cards).toHaveCount(1);
  await expect(cards.getByTestId("hover-card-workspace-name")).toHaveText(workspaceName);
}

export async function expectWorkspaceHoverCardClosed(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-hover-card")).toHaveCount(0);
}

export async function closeWorkspaceContextMenu(page: Page, workspaceId: string): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  await page.getByTestId(`sidebar-workspace-context-menu-${workspaceKey}-backdrop`).click();
}

export async function expectWorkspaceContextMenuOwnsAttention(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-hover-card")).toHaveCount(0);
}

export async function expectWorkspaceRowHoverCleared(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  await expect(page.getByTestId(`sidebar-workspace-kebab-${workspaceKey}`)).toBeHidden();
  await expect(page.getByTestId("workspace-hover-card")).toHaveCount(0);
}

export async function expectWorkspaceContextMenuActions(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const workspaceKey = `${getServerId()}:${workspaceId}`;
  const menu = page.getByTestId(`sidebar-workspace-context-menu-${workspaceKey}`);
  await expect(menu.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Rename workspace" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Archive" })).toBeVisible();
}

export async function openProjectContextMenu(page: Page, projectViewKey: string): Promise<void> {
  const menuTestID = `sidebar-project-context-menu-${projectViewKey}`;
  const anchor = await openContextMenuAtRowPoint(
    page,
    `sidebar-project-row-${projectViewKey}`,
    menuTestID,
  );
  await expectContextMenuAtPointer(page, menuTestID, anchor);
}

export async function closeProjectContextMenu(page: Page, projectViewKey: string): Promise<void> {
  await page.getByTestId(`sidebar-project-context-menu-${projectViewKey}-backdrop`).click();
}

export async function expectProjectContextMenuActions(
  page: Page,
  projectViewKey: string,
): Promise<void> {
  const menu = page.getByTestId(`sidebar-project-context-menu-${projectViewKey}`);
  await expect(menu.getByRole("menuitem", { name: "Open project settings" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Remove project" })).toBeVisible();
}

export async function selectWorkspaceInSidebar(page: Page, workspaceId: string): Promise<void> {
  const row = page.getByTestId(workspaceRowTestId(workspaceId));
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.click();
}

/**
 * Opens a workspace row's kebab menu the way a pointer does: enter the row, then press the kebab
 * it reveals.
 *
 * The kebab only mounts while the row holds hover, and hover only arrives on pointerenter. A row
 * that re-renders or shifts under a parked pointer drops that hover with no new pointerenter to
 * restore it, so each attempt leaves the row and enters it again instead of waiting on a kebab
 * that a still pointer cannot bring back.
 */
export async function openWorkspaceSidebarKebab(page: Page, workspaceId: string) {
  const serverId = getServerId();
  const row = page.getByTestId(workspaceRowTestId(workspaceId, serverId));
  const kebab = page.getByTestId(`sidebar-workspace-kebab-${serverId}:${workspaceId}`);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(async () => {
    await page.mouse.move(0, 0);
    await row.hover();
    await expect(kebab).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await kebab.click();

  return serverId;
}

export async function expectWorkspaceListed(page: Page, name: string): Promise<void> {
  await expect(
    page.locator('[data-testid^="sidebar-workspace-row-"]').filter({ hasText: name }).first(),
  ).toBeVisible({ timeout: 30_000 });
}

// The workspace row kebab and its menu items carry no web ARIA role, so the sidebar
// suite addresses them by the stable test ids the app assigns per workspace — the same
// convention the rename flow uses. The kebab only reveals on hover.
export async function clickArchiveWorkspaceMenuItem(
  page: Page,
  workspaceId: string,
): Promise<void> {
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  const archiveItem = page.getByTestId(`sidebar-workspace-menu-archive-${serverId}:${workspaceId}`);
  await expect(archiveItem).toBeVisible({ timeout: 10_000 });
  await archiveItem.click();
}

export async function pinWorkspaceFromSidebar(page: Page, workspaceId: string): Promise<void> {
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  const pinItem = page.getByTestId(`sidebar-workspace-menu-pin-${serverId}:${workspaceId}`);
  await expect(pinItem).toBeVisible({ timeout: 10_000 });
  await pinItem.click();
}

/** Copies the workspace's branch name from its sidebar row menu and checks the clipboard holds it. */
export async function copyBranchNameFromSidebar(
  page: Page,
  workspaceId: string,
  expectedBranch: string,
): Promise<void> {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const serverId = await openWorkspaceSidebarKebab(page, workspaceId);
  const copyItem = page.getByTestId(
    `sidebar-workspace-menu-copy-branch-name-${serverId}:${workspaceId}`,
  );
  await expect(copyItem).toBeVisible({ timeout: 10_000 });
  await copyItem.click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 10_000 })
    .toBe(expectedBranch);
}

export async function archiveWorkspaceFromSidebar(page: Page, workspaceId: string): Promise<void> {
  // A clean workspace archives with no prompt. Managed worktree backing may raise
  // a browser confirm for unsynced work, so accept it when present.
  page.once("dialog", (dialog) => void dialog.accept());
  await clickArchiveWorkspaceMenuItem(page, workspaceId);
}

export async function expectWorkspaceAbsentFromSidebar(
  page: Page,
  workspaceId: string,
): Promise<void> {
  await expect(page.getByTestId(workspaceRowTestId(workspaceId))).toHaveCount(0, {
    timeout: 30_000,
  });
}

// The display-preferences menu is one row per decision, and the options sit a page below that
// row. Every caller has to walk the same path, so it lives here: when the menu's shape moves
// again, this is the only place that has to follow.
export async function openSidebarDisplayPage(page: Page, branchTestID: string): Promise<void> {
  await page.getByTestId("sidebar-display-preferences-menu").click();
  await page.getByTestId(branchTestID).click();
}

// Project filters live a page below the display-preferences root, like the host filters.
export async function openSidebarProjectFilter(page: Page): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-project-filter");
}

// The filter rows are keyed by the project's sidebar view key. A project seeded from its own temp
// repo has a `projectKey` unique on the host, so the view key IS that key — see
// `buildWorkspaceStructureProjects`.
export async function toggleProjectFilter(page: Page, projectViewKey: string): Promise<void> {
  await page.getByTestId(`sidebar-project-filter-${projectViewKey}`).click();
}

export async function selectAllProjectsFilter(page: Page): Promise<void> {
  await page.getByTestId("sidebar-project-filter-all").click();
}

export async function filterSidebarByLabel(page: Page, label: string): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-label-filter");
  await page.getByTestId(`sidebar-label-filter-option-${label}`).click();
  await closeSidebarDisplayPreferences(page);
}

export async function clearSidebarLabelFilter(page: Page): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-label-filter");
  await page.getByTestId("sidebar-label-filter-clear").click();
  await closeSidebarDisplayPreferences(page);
}

export async function closeSidebarDisplayPreferences(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("sidebar-display-preferences-content")).toHaveCount(0);
}

export async function selectSidebarStatusGrouping(page: Page): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-grouping");
  await page.getByTestId("sidebar-grouping-status").click();
}

export type SidebarGrouping = "project" | "status" | "none";
export type SidebarSortChoice = "manual" | "created" | "lastPrompt" | "status" | "statusChange";

export async function selectSidebarGrouping(page: Page, grouping: SidebarGrouping): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-grouping");
  await page.getByTestId(`sidebar-grouping-${grouping}`).click();
}

export async function selectSidebarSort(page: Page, sort: SidebarSortChoice): Promise<void> {
  await openSidebarDisplayPage(page, "sidebar-display-sort");
  await page.getByTestId(`sidebar-sort-${sort}`).click();
}

/** The sorts the Sort page offers, in the order it lists them. */
export async function listOfferedSidebarSorts(page: Page): Promise<string[]> {
  await openSidebarDisplayPage(page, "sidebar-display-sort");
  const ids = await page
    .locator('[data-testid^="sidebar-sort-"]')
    .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid")));
  await closeSidebarDisplayPreferences(page);
  return ids.map((id) => (id ?? "").replace("sidebar-sort-", ""));
}

/** What the Sort row on the menu's first page currently reads, or null when there is no row. */
export async function readSidebarSortValue(page: Page): Promise<string | null> {
  await page.getByTestId("sidebar-display-preferences-menu").click();
  const row = page.getByTestId("sidebar-display-sort");
  const text = (await row.count()) === 0 ? null : await row.innerText();
  await closeSidebarDisplayPreferences(page);
  return text;
}

export async function openMobileAgentSidebar(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Open menu" }).click();
}

export async function closeMobileAgentSidebar(page: Page): Promise<void> {
  const closeButton = page.getByTestId("sidebar-close");
  await expect(closeButton).toBeInViewport({ ratio: 1, timeout: 5_000 });
  await closeButton.click();
}

// Search is inset, so it can be fully visible while the drawer is still sliding.
// The backdrop appears when the panel settles and accepts a closing gesture.
export async function expectMobileAgentSidebarVisible(page: Page): Promise<void> {
  await expect(page.getByTestId("agent-list-backdrop")).toBeVisible();
  await expect(page.getByTestId("sidebar-search")).toBeInViewport({ ratio: 1, timeout: 5_000 });
}

/**
 * Closed, not closing: the overlay hides once the panel has slid all the way out. A control near
 * the panel's leading edge leaves the viewport early in the slide, while the panel still holds the
 * screen's gestures.
 */
export async function expectMobileAgentSidebarHidden(page: Page): Promise<void> {
  await expect(page.getByTestId("sidebar-search")).toBeHidden({ timeout: 5_000 });
}

/** Opens navigation without moving focus to the header, including over a fullscreen editor. */
export async function openMobileAgentSidebarWithKeyboard(page: Page): Promise<void> {
  await page.keyboard.press("ControlOrMeta+b");
}

/** Drag from the right edge to open the compact Explorer over the agent. */
export async function swipeOpenMobileExplorer(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("viewport size is required");
  const y = Math.round(viewport.height / 2);
  await page.mouse.move(viewport.width - 8, y);
  await page.mouse.down();
  await page.mouse.move(viewport.width - 40, y, { steps: 4 });
  await page.mouse.move(Math.round(viewport.width * 0.3), y, { steps: 12 });
  await page.mouse.up();
}

export async function closeMobileExplorer(page: Page): Promise<void> {
  const closeButton = page
    .getByTestId("workspace-explorer-sidebar")
    .getByRole("button", { name: "Close Explorer sidebar", exact: true });
  await expect(closeButton).toBeInViewport({ ratio: 1, timeout: 5_000 });
  await closeButton.click();
}

export async function expectMobileExplorerVisible(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-explorer-sidebar")).toBeInViewport({
    ratio: 1,
    timeout: 5_000,
  });
}

export async function expectMobileExplorerHidden(page: Page): Promise<void> {
  await expect(page.getByTestId("workspace-explorer-sidebar")).not.toBeInViewport({
    timeout: 5_000,
  });
}

export async function revealSidebarProjectWorkspaces(
  page: Page,
  projectKey: string,
): Promise<void> {
  await page
    .getByTestId(`sidebar-project-show-more-${projectEquivalenceViewKey(projectKey)}`)
    .click();
}
