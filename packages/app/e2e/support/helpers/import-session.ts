import { expect, type Page } from "@playwright/test";
import { buildHostWorkspaceRoute, parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";
import { gotoAppShell } from "./app";
import { openCommandCenter } from "./command-center";
import { openGlobalNewWorkspaceComposer } from "./new-workspace";
import { expectAppRoute } from "./route-assertions";
import { getServerId } from "./server-id";
import { expectMobileAgentSidebarVisible, openMobileAgentSidebar } from "./sidebar";

const rowTestId = (id: string) => `import-session-session-claude-${id}`;
const rowFolderTestId = (id: string) => `import-session-row-folder-claude-${id}`;

export class ImportSessionFlow {
  constructor(private readonly page: Page) {}
  async openWorkspace(workspaceId: string, viewport: { width: number; height: number }) {
    await this.page.setViewportSize(viewport);
    await gotoAppShell(this.page);
    await this.page.goto(buildHostWorkspaceRoute(getServerId(), workspaceId));
    await expect(this.page.getByRole("button", { name: "Workspace actions" })).toBeVisible({
      timeout: 30_000,
    });
  }
  /** The new workspace screen's Import session button, reached from the sidebar. */
  async revealNewWorkspaceEntryPoint() {
    const compact = (this.page.viewportSize()?.width ?? 0) < 768;
    if (compact) {
      await openMobileAgentSidebar(this.page);
      await expectMobileAgentSidebarVisible(this.page);
    }
    await openGlobalNewWorkspaceComposer(this.page);
    const button = this.page.getByTestId("new-workspace-import-session").filter({ visible: true });
    await expect(button).toHaveAccessibleName("Import session");
    await expect(button).toBeInViewport();
  }
  async openGlobally() {
    await this.revealNewWorkspaceEntryPoint();
    await this.openFromNewWorkspace();
  }
  async openFromNewWorkspace() {
    await this.page.getByTestId("new-workspace-import-session").filter({ visible: true }).click();
    await this.expectSheetReady();
  }
  async openFromWorkspaceHeader() {
    await this.page.getByRole("button", { name: "Workspace actions" }).click();
    await this.page.getByTestId("workspace-header-import-agent").click();
    await this.expectScope("This workspace");
    await expect(this.page.getByTestId("import-session-show-all")).toBeVisible();
    await expect(this.page.getByText("Workspace actions", { exact: true })).not.toBeVisible();
  }
  async expectScope(text: string, exact = true) {
    const scope = this.page.getByTestId("import-session-scope");
    if (exact) await expect(scope).toHaveText(text);
    else await expect(scope).toContainText(text);
    await expect(scope).toBeVisible();
  }
  async expectRows(input: {
    first?: string[];
    before?: [string, string];
    folders?: Array<[string, string]>;
  }) {
    for (const id of input.first ?? input.before ?? []) {
      await expect(this.page.getByTestId(rowTestId(id))).toHaveCount(1);
    }
    const ids = await this.rowIds();
    if (input.first) expect(ids.slice(0, input.first.length)).toEqual(input.first.map(rowTestId));
    if (input.before) {
      expect(ids.indexOf(rowTestId(input.before[0]))).toBeGreaterThanOrEqual(0);
      expect(ids.indexOf(rowTestId(input.before[0]))).toBeLessThan(
        ids.indexOf(rowTestId(input.before[1])),
      );
    }
    for (const [id, folder] of input.folders ?? []) {
      await expect(this.page.getByTestId(rowFolderTestId(id))).toHaveText(folder);
    }
  }
  async expectProviderError(label: string) {
    await expect(this.page.getByTestId("import-session-provider-errors")).toContainText(
      `Could not load ${label} sessions`,
    );
  }
  async expectProviderFilterFits(width: number) {
    await expect(this.page.getByTestId("import-session-scope")).toBeInViewport();
    const filter = this.page.getByRole("button", { name: "Filter: All" });
    await expect(filter).toBeInViewport();
    const bounds = await filter.boundingBox();
    expect(bounds?.x ?? width).toBeGreaterThanOrEqual(0);
    expect((bounds?.x ?? width) + (bounds?.width ?? 1)).toBeLessThanOrEqual(width);
  }
  async revealSession(id: string) {
    const target = this.page.getByTestId(rowTestId(id));
    if ((await target.count()) === 0) {
      await this.scrollList(false);
      await expect(async () => {
        if ((await target.count()) === 0) await this.scrollList(true);
        await expect(target).toHaveCount(1, { timeout: 100 });
      }).toPass({ timeout: 10_000 });
    }
    await target.scrollIntoViewIfNeeded();
    await expect(target).toBeInViewport();
  }
  /**
   * Scrolls the virtualized list, the only one that leaves rows unmounted. A row handle is no way
   * in: the list unmounts rows as it scrolls, and a detached row has no scroller above it.
   */
  private async scrollList(forward: boolean) {
    await this.page.getByTestId("import-session-list").evaluate((list, advance) => {
      list.scrollTop = advance ? list.scrollTop + list.clientHeight * 0.8 : 0;
      list.dispatchEvent(new Event("scroll"));
    }, forward);
  }
  async search(query: string) {
    await this.page.getByTestId("import-session-search").fill(query);
    await expect(this.page.getByText("Invoice migration plan", { exact: true })).toBeVisible();
    await expect(this.page.getByText("Root session 01", { exact: true })).toHaveCount(0);
    await expect(this.page.getByTestId("import-session-load-more")).toHaveCount(0);
  }
  async resetSearch() {
    await this.page.getByTestId("import-session-search").fill("");
    await expect(this.page.getByTestId("import-session-load-more")).toBeVisible();
  }
  /** Load more keeps the reader down the list instead of sending them back to the top. */
  async loadMore() {
    const loadMore = this.page.getByTestId("import-session-load-more");
    const topRow = this.page.getByTestId((await this.rowIds())[0]!);
    await expect(topRow).toBeInViewport();
    await loadMore.click();
    // The next page is the last and short, so the button leaves once it lands.
    await expect(loadMore).toHaveCount(0);
    await expect(this.page.getByText("Loading sessions...", { exact: true })).toHaveCount(0);
    await expect(topRow).not.toBeInViewport();
    await this.revealSession("fixture-root-20");
    await expect(this.page.getByText("Root session 20", { exact: true })).toBeInViewport();
  }
  async retryProvider(provider: string, label: string) {
    await this.expectProviderError(label);
    await this.startProviderRetry(provider);
    await expect(this.page.getByTestId(`import-session-retry-${provider}`)).toBeEnabled();
    await this.expectProviderError(label);
    await expect(this.page.getByRole("progressbar")).toHaveCount(0);
  }
  async startProviderRetry(provider: string) {
    await this.page.getByTestId(`import-session-retry-${provider}`).click();
  }
  async expectProviderRetryPending(provider: string) {
    await expect(this.page.getByTestId(`import-session-retry-${provider}`)).toBeDisabled();
  }
  async expectProviderRequestTimeout() {
    await expect(
      this.page
        .getByText("No response to fetch_recent_provider_sessions_request after 100000ms", {
          exact: true,
        })
        .first(),
    ).toBeVisible();
  }
  async expectProviderRecovered(label: string) {
    await expect(
      this.page.getByText(`Could not load ${label} sessions`, { exact: true }),
    ).toHaveCount(0);
  }
  async startImport(id: string) {
    await this.revealSession(id);
    await this.page.getByTestId(rowTestId(id)).click();
  }
  async importSession(id: string) {
    await this.startImport(id);
    await this.expectClosed();
  }
  async expectClosed() {
    await expect(this.page.getByTestId("import-session-sheet")).toHaveCount(0, {
      timeout: 30_000,
    });
  }
  async expectSessionUnavailable(id: string) {
    await expect(this.page.getByTestId(rowTestId(id))).toHaveCount(0);
  }
  async expectTranscript(userText: string, assistantText: string) {
    await expect(this.page.getByTestId("user-message").filter({ visible: true })).toContainText(
      userText,
    );
    await expect(
      this.page.getByTestId("assistant-message").filter({ visible: true }),
    ).toContainText(assistantText);
  }
  async showAll() {
    await this.page.getByTestId("import-session-show-all").click();
    await expect(this.page.getByTestId("import-session-scope")).toContainText("Sessions on");
  }
  async expectImportedIntoWorkspace(workspaceId: string, userText: string) {
    await expectAppRoute(this.page, buildHostWorkspaceRoute(getServerId(), workspaceId), {
      timeout: 30_000,
    });
    const workspace = this.page.getByTestId(`workspace-deck-entry-${getServerId()}:${workspaceId}`);
    await expect(workspace.getByTestId("user-message").filter({ visible: true })).toContainText(
      userText,
    );
  }
  /** The import opened in a workspace of its own, listed in the sidebar beside `existingWorkspaceId`. */
  async expectImportedIntoNewWorkspace(input: {
    existingWorkspaceId: string;
    userText: string;
  }): Promise<string> {
    await expect
      .poll(
        () => {
          const workspaceId = this.currentWorkspaceId();
          return workspaceId !== null && workspaceId !== input.existingWorkspaceId;
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const importedWorkspaceId = this.currentWorkspaceId();
    if (!importedWorkspaceId) throw new Error("The import left the workspace route");
    await this.expectImportedIntoWorkspace(importedWorkspaceId, input.userText);
    for (const id of [input.existingWorkspaceId, importedWorkspaceId]) {
      await expect(
        this.page.getByTestId(`sidebar-workspace-row-${getServerId()}:${id}`),
      ).toBeVisible();
    }
    return importedWorkspaceId;
  }
  async close() {
    await this.page.getByRole("button", { name: "Close", exact: true }).last().click();
    await expect(this.page.getByTestId("import-session-sheet")).toHaveCount(0);
  }
  async chooseHostForImport(hostLabel: string) {
    const panel = await openCommandCenter(this.page);
    await panel.getByTestId("command-center-input").fill("import");
    await panel.getByText("Import session", { exact: true }).click();
    await this.page.getByRole("dialog").getByRole("option", { name: hostLabel }).click();
    await this.expectScope(`Sessions on ${hostLabel}`);
  }
  async expectCommandCenterMatch() {
    const panel = await openCommandCenter(this.page);
    await panel.getByTestId("command-center-input").fill("import");
    await expect(panel.getByText("Import session", { exact: true })).toBeVisible();
    await expect(panel.getByText("Home", { exact: true })).toHaveCount(0);
  }
  private async expectSheetReady() {
    const sheet = this.page.getByTestId("import-session-sheet");
    await expect(sheet).toBeVisible({ timeout: 30_000 });
    await expect(sheet.getByText("Loading sessions...", { exact: true })).toHaveCount(0, {
      timeout: 30_000,
    });
  }
  private currentWorkspaceId(): string | null {
    return (
      parseHostWorkspaceRouteFromPathname(new URL(this.page.url()).pathname)?.workspaceId ?? null
    );
  }
  private async rowIds() {
    return await this.page
      .locator('[data-testid^="import-session-session-claude-"]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-testid")));
  }
}
