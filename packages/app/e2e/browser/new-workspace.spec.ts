import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildHostWorkspaceRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  archiveWorkspaceFromDaemon,
  archiveLocalWorkspaceFromDaemon,
  assertNewWorkspaceSidebarAndHeader,
  closeBranchPicker,
  connectNewWorkspaceDaemonClient,
  createWorktreeViaDaemon,
  delayBrowserAgentCreatedStatus,
  expectComposerGithubAttachmentPill,
  expectNewWorkspaceProjectSelected,
  expectPickerClosed,
  expectPickerOpen,
  expectPickerSelected,
  expectStartingRefPickerTriggerPr,
  fillNewWorkspaceDraft,
  openGlobalNewWorkspaceComposer,
  openBranchPicker,
  openNewWorkspaceComposer,
  openProjectViaDaemon,
  openStartingRefPicker,
  pasteGithubPrUrl,
  captureStartingRefPicker,
  expectStartingRefRows,
  startingRefRow,
  submitNewWorkspaceEmpty,
  searchAndSelectBranchInPicker,
  selectBranchInPicker,
  selectGitHubPrInPicker,
  selectPickerOptionByKeyboard,
  selectWorkspaceIsolation,
  submitNewWorkspacePrompt,
} from "../support/helpers/new-workspace";
import {
  commitLocalOnly,
  createTempGitRepo,
  readRepoRef,
  readWorktreeBaseMetadata,
  readWorktreeBranchInfo,
  trackForkUpstream,
} from "../support/helpers/workspace";
import {
  createLocalGithubPrFixture,
  cloneGithubRepoDefaultBranchOnly,
  createTempGithubRepo,
  hasGithubAuth,
  type LocalGhPrFixture,
} from "../support/helpers/github-fixtures";
import { getServerId } from "../support/helpers/server-id";
import { selectSidebarStatusGrouping } from "../support/helpers/sidebar";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import { expectAddProjectTab } from "../support/helpers/add-project-flow";
import { seedSavedSettingsHosts } from "../support/helpers/settings";
import {
  expectSidebarWorkspaceSelected,
  expectWorkspaceHeader,
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
  waitForWorkspaceInSidebar,
} from "../support/helpers/workspace-ui";
import { dropFileOnComposer, expectAttachmentPill } from "../support/helpers/composer";

const BACKGROUND_RESOLUTION_FILE = {
  name: "background-context.json",
  mimeType: "application/json",
  buffer: Buffer.from(JSON.stringify({ composer: "background-resolution" })),
};

interface WorkspaceStatusGroupEvent {
  rowTestId: string;
  bucket: string;
  indicatorTestId: string | null;
  label: string;
  at: number;
}

async function switchSidebarToStatusGrouping(page: import("@playwright/test").Page) {
  await selectSidebarStatusGrouping(page);
  await expect(page.getByTestId("sidebar-status-group-done")).toBeVisible({ timeout: 30_000 });
}

async function startTrackingSidebarStatusGroups(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    interface StatusGroupEvent {
      rowTestId: string;
      bucket: string;
      indicatorTestId: string | null;
      label: string;
      at: number;
    }
    const win = window as typeof window & {
      __workspaceStatusGroupEvents?: StatusGroupEvent[];
      __workspaceStatusGroupObserver?: MutationObserver;
    };
    win.__workspaceStatusGroupEvents = [];
    win.__workspaceStatusGroupObserver?.disconnect();

    const capture = () => {
      const events = win.__workspaceStatusGroupEvents;
      if (!events) return;
      const groups = document.querySelectorAll<HTMLElement>(
        '[data-testid^="sidebar-status-group-"]',
      );
      for (const group of groups) {
        const groupTestId = group.getAttribute("data-testid") ?? "";
        const bucket = groupTestId.replace("sidebar-status-group-", "");
        const label = group.textContent ?? "";
        const block = group.parentElement?.parentElement;
        if (!block) continue;
        const rows = block.querySelectorAll<HTMLElement>('[data-testid^="sidebar-workspace-row-"]');
        for (const row of rows) {
          const rowTestId = row.getAttribute("data-testid");
          if (!rowTestId) continue;
          const indicatorTestId =
            row
              .querySelector<HTMLElement>('[data-testid^="workspace-status-indicator-"]')
              ?.getAttribute("data-testid") ?? null;
          const last = events.at(-1);
          if (
            last?.rowTestId === rowTestId &&
            last.bucket === bucket &&
            last.indicatorTestId === indicatorTestId
          ) {
            continue;
          }
          events.push({ rowTestId, bucket, indicatorTestId, label, at: performance.now() });
        }
      }
    };

    capture();
    const observer = new MutationObserver(capture);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["data-testid"],
    });
    win.__workspaceStatusGroupObserver = observer;
  });
}

async function getTrackedSidebarStatusGroups(
  page: import("@playwright/test").Page,
): Promise<WorkspaceStatusGroupEvent[]> {
  return page.evaluate(() => {
    const win = window as typeof window & {
      __workspaceStatusGroupEvents?: WorkspaceStatusGroupEvent[];
    };
    return win.__workspaceStatusGroupEvents ?? [];
  });
}

async function waitForWorkspaceStatusGroupEvent(input: {
  page: import("@playwright/test").Page;
  rowTestId: string;
  bucket: string;
}) {
  await input.page.waitForFunction(
    ({ expectedRowTestId, expectedBucket }) => {
      const win = window as typeof window & {
        __workspaceStatusGroupEvents?: WorkspaceStatusGroupEvent[];
      };
      for (const event of win.__workspaceStatusGroupEvents ?? []) {
        if (event.rowTestId === expectedRowTestId && event.bucket === expectedBucket) {
          return true;
        }
      }
      return false;
    },
    { expectedRowTestId: input.rowTestId, expectedBucket: input.bucket },
    { timeout: 30_000 },
  );
}

async function expectWorkspaceStatusGroupEvents(input: {
  page: import("@playwright/test").Page;
  rowTestId: string;
  includes: string;
  excludes: string;
  excludesIndicator?: string;
}) {
  await waitForWorkspaceStatusGroupEvent({
    page: input.page,
    rowTestId: input.rowTestId,
    bucket: input.includes,
  });
  const createdWorkspaceEvents = (await getTrackedSidebarStatusGroups(input.page)).filter(
    (event) => event.rowTestId === input.rowTestId,
  );
  expect(createdWorkspaceEvents.map((event) => event.bucket)).toContain(input.includes);
  expect(createdWorkspaceEvents.filter((event) => event.bucket === input.excludes)).toEqual([]);
  if (input.excludesIndicator) {
    expect(
      createdWorkspaceEvents.filter((event) => event.indicatorTestId === input.excludesIndicator),
    ).toEqual([]);
  }
}

async function submitNewWorkspaceWithoutPrompt(page: import("@playwright/test").Page) {
  const createButton = page
    .getByTestId("message-input-root")
    .getByRole("button", { name: "Create" });
  await expect(createButton).toBeVisible({ timeout: 30_000 });
  await createButton.click();
}

test.describe("New workspace flow", () => {
  let client: Awaited<ReturnType<typeof connectNewWorkspaceDaemonClient>>;
  const localWorkspaceIds = new Set<string>();
  const localProjectIds = new Set<string>();
  const createdWorktreeDirectories = new Set<string>();
  const localGithubFixtures = new Set<LocalGhPrFixture>();

  test.describe.configure({ timeout: 240_000 });

  test.beforeEach(async () => {
    client = await connectNewWorkspaceDaemonClient();
  });

  test.afterEach(async () => {
    if (client) {
      for (const workspaceDirectory of createdWorktreeDirectories) {
        await archiveWorkspaceFromDaemon(client, workspaceDirectory).catch(() => undefined);
      }
      for (const workspaceId of localWorkspaceIds) {
        await archiveLocalWorkspaceFromDaemon(client, workspaceId).catch(() => undefined);
      }
      for (const projectId of localProjectIds) {
        await client.removeProject(projectId).catch(() => undefined);
      }
    }
    createdWorktreeDirectories.clear();
    localWorkspaceIds.clear();
    localProjectIds.clear();
    await client?.close().catch(() => undefined);
  });

  test.afterAll(async () => {
    for (const fixture of localGithubFixtures) {
      await fixture.cleanup();
    }
    localGithubFixtures.clear();
  });

  test("adds a project from the selected empty host", async ({ page }) => {
    const repo = await createTempGitRepo("new-workspace-project-picker-");
    const primaryServerId = getServerId();
    const emptyServerId = "empty-new-workspace-host";

    try {
      const openedProject = await openProjectViaDaemon(client, repo.path);
      localWorkspaceIds.add(openedProject.workspaceId);
      await seedSavedSettingsHosts(page, [
        {
          serverId: primaryServerId,
          label: "Primary host",
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: emptyServerId,
          label: "Empty host",
          endpoint: "127.0.0.1:9",
        },
      ]);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);

      const projectTrigger = page.getByTestId("new-workspace-project-picker-trigger");
      await projectTrigger.click();
      await page.getByPlaceholder("Search projects").fill("no matching project");
      await expect(page.getByTestId("new-workspace-project-picker-add-project")).toBeVisible();
      await page.keyboard.press("Escape");

      await page.getByTestId("host-picker-trigger").click();
      await page.getByTestId(`new-workspace-host-picker-option-${emptyServerId}`).click();
      await expect(projectTrigger).toContainText("Choose project");
      await projectTrigger.click();

      const addProject = page.getByTestId("new-workspace-project-picker-add-project");
      await expect(addProject).toContainText("Add project");
      await expect(addProject).toContainText(/(?:⌘|Ctrl\+)O/);
      await addProject.click();

      await expectAddProjectTab(page, "existing");
    } finally {
      await repo.cleanup();
    }
  });

  test("sidebar workspace navigation updates URL and header", async ({ page }) => {
    const serverId = getServerId();

    const firstRepo = await createTempGitRepo("workspace-nav-a-");
    const secondRepo = await createTempGitRepo("workspace-nav-b-");

    try {
      const firstWorkspace = await openProjectViaDaemon(client, firstRepo.path);
      const secondWorkspace = await openProjectViaDaemon(client, secondRepo.path);
      localWorkspaceIds.add(firstWorkspace.workspaceId);
      localWorkspaceIds.add(secondWorkspace.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: firstWorkspace.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: firstWorkspace.workspaceName,
        subtitle: firstWorkspace.projectDisplayName,
      });

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: secondWorkspace.workspaceId,
      });
      await waitForWorkspaceInSidebar(page, {
        serverId,
        workspaceId: secondWorkspace.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: secondWorkspace.workspaceName,
        subtitle: secondWorkspace.projectDisplayName,
      });

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: firstWorkspace.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: firstWorkspace.workspaceName,
        subtitle: firstWorkspace.projectDisplayName,
      });
    } finally {
      await secondRepo.cleanup();
      await firstRepo.cleanup();
    }
  });

  test("same-project workspaces switch content without requiring refresh", async ({ page }) => {
    const serverId = getServerId();

    const repo = await createTempGitRepo("workspace-nav-same-project-");

    try {
      const rootWorkspace = await openProjectViaDaemon(client, repo.path);
      const worktreeWorkspace = await createWorktreeViaDaemon(client, {
        cwd: repo.path,
        slug: `nav-${Date.now()}`,
      });
      localWorkspaceIds.add(rootWorkspace.workspaceId);
      createdWorktreeDirectories.add(worktreeWorkspace.workspaceDirectory);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: rootWorkspace.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: rootWorkspace.workspaceName,
        subtitle: rootWorkspace.projectDisplayName,
      });
      await expectSidebarWorkspaceSelected({
        page,
        serverId,
        workspaceId: rootWorkspace.workspaceId,
      });

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: worktreeWorkspace.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: worktreeWorkspace.workspaceName,
        subtitle: worktreeWorkspace.projectDisplayName,
      });
      await expectSidebarWorkspaceSelected({
        page,
        serverId,
        workspaceId: worktreeWorkspace.workspaceId,
      });
      await expectSidebarWorkspaceSelected({
        page,
        serverId,
        workspaceId: rootWorkspace.workspaceId,
        selected: false,
      });

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: rootWorkspace.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: rootWorkspace.workspaceName,
        subtitle: rootWorkspace.projectDisplayName,
      });
      await expectSidebarWorkspaceSelected({
        page,
        serverId,
        workspaceId: rootWorkspace.workspaceId,
      });
      await expectSidebarWorkspaceSelected({
        page,
        serverId,
        workspaceId: worktreeWorkspace.workspaceId,
        selected: false,
      });
    } finally {
      await repo.cleanup();
    }
  });

  test("global new workspace uses the last active project and creates one agent tab", async ({
    page,
  }) => {
    const serverId = getServerId();

    const tempRepo = await createTempGitRepo("new-workspace-");

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: openedProject.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: openedProject.workspaceName,
        subtitle: openedProject.projectDisplayName,
      });

      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, openedProject.projectDisplayName);
      await submitNewWorkspacePrompt(page);

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
        assertSidebarRow: false,
        assertHeader: false,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);

      expect(createdWorkspace.workspaceId).not.toBe(openedProject.workspaceId);
      await expect(page).toHaveURL(
        buildHostWorkspaceRoute(serverId, createdWorkspace.workspaceId),
        {
          timeout: 30_000,
        },
      );

      const createdWorkspaceRow = page.getByTestId(
        `sidebar-workspace-row-${serverId}:${createdWorkspace.workspaceId}`,
      );
      await expect(createdWorkspaceRow).toBeVisible({ timeout: 30_000 });

      await expectWorkspaceHeader(page, {
        title: createdWorkspace.workspaceName,
        subtitle: openedProject.projectDisplayName,
      });

      const activeWorkspaceDeckEntry = page
        .getByTestId(`workspace-deck-entry-${serverId}:${createdWorkspace.workspaceId}`)
        .filter({ visible: true });
      await expect(activeWorkspaceDeckEntry).toBeVisible({ timeout: 30_000 });

      const agentTabs = activeWorkspaceDeckEntry.locator('[data-testid^="workspace-tab-agent_"]');
      await expect(agentTabs).toHaveCount(1, { timeout: 30_000 });

      // Workspace setup may auto-open a setup tab that steals focus,
      // hiding the agent panel (display:none removes it from the
      // accessibility tree). Click the agent tab to ensure it's active.
      await agentTabs.first().click();

      const composer = page.getByRole("textbox", { name: "Message agent..." });
      await expect(composer).toBeVisible({ timeout: 30_000 });
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("redirects to the optimistic draft tab before agent creation resolves", async ({ page }) => {
    const serverId = getServerId();

    const tempRepo = await createTempGitRepo("new-workspace-optimistic-");
    const agentCreatedDelay = await delayBrowserAgentCreatedStatus(page);

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: openedProject.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: openedProject.workspaceName,
        subtitle: openedProject.projectDisplayName,
      });

      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });

      const composer = page.getByRole("textbox", { name: "Message agent..." });
      await expect(composer).toBeVisible({ timeout: 30_000 });
      await composer.fill("Hello from e2e");

      const createButton = page
        .getByTestId("message-input-root")
        .getByRole("button", { name: "Create" });
      await expect(createButton).toBeVisible({ timeout: 30_000 });
      await createButton.click();

      await agentCreatedDelay.waitForCreateRequest();
      await agentCreatedDelay.waitForDelayedCreatedStatus();

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
        assertSidebarRow: false,
        assertHeader: false,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);

      await expect(page).toHaveURL(
        buildHostWorkspaceRoute(serverId, createdWorkspace.workspaceId),
        {
          timeout: 30_000,
        },
      );

      const activeWorkspaceDeckEntry = page
        .getByTestId(`workspace-deck-entry-${serverId}:${createdWorkspace.workspaceId}`)
        .filter({ visible: true });
      await expect(activeWorkspaceDeckEntry).toBeVisible({ timeout: 30_000 });

      const draftTabs = activeWorkspaceDeckEntry.locator('[data-testid^="workspace-tab-draft_"]');
      await expect(draftTabs).toHaveCount(1, { timeout: 30_000 });
      await expect(
        activeWorkspaceDeckEntry.locator('[data-testid^="workspace-tab-agent_"]'),
      ).toHaveCount(0);

      agentCreatedDelay.release();
      await expect(
        activeWorkspaceDeckEntry.locator('[data-testid^="workspace-tab-agent_"]'),
      ).toHaveCount(1, { timeout: 30_000 });
    } finally {
      agentCreatedDelay.release();
      await tempRepo.cleanup();
    }
  });

  test("new workspace with initial agent never appears in the Done status group", async ({
    page,
  }) => {
    const serverId = getServerId();

    const tempRepo = await createTempGitRepo("new-workspace-status-optimistic-");

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: openedProject.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: openedProject.workspaceName,
        subtitle: openedProject.projectDisplayName,
      });

      await switchSidebarToStatusGrouping(page);
      await startTrackingSidebarStatusGroups(page);

      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, openedProject.projectDisplayName);
      await submitNewWorkspacePrompt(page);

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
        assertSidebarRow: false,
        assertHeader: false,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);

      const rowTestId = `sidebar-workspace-row-${serverId}:${createdWorkspace.workspaceId}`;
      await expectWorkspaceStatusGroupEvents({
        page,
        rowTestId,
        includes: "running",
        excludes: "done",
      });
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("new workspace without an initial agent appears in the Done status group", async ({
    page,
  }) => {
    const serverId = getServerId();

    const tempRepo = await createTempGitRepo("new-workspace-status-empty-");

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: openedProject.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: openedProject.workspaceName,
        subtitle: openedProject.projectDisplayName,
      });

      await switchSidebarToStatusGrouping(page);
      await startTrackingSidebarStatusGroups(page);

      await openGlobalNewWorkspaceComposer(page);
      await expectNewWorkspaceProjectSelected(page, openedProject.projectDisplayName);
      await submitNewWorkspaceWithoutPrompt(page);

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);

      const rowTestId = `sidebar-workspace-row-${serverId}:${createdWorkspace.workspaceId}`;
      await expectWorkspaceStatusGroupEvents({
        page,
        rowTestId,
        includes: "done",
        excludes: "running",
        excludesIndicator: "workspace-status-indicator-loading",
      });
      await expectWorkspaceStatusGroupEvents({
        page,
        rowTestId,
        includes: "done",
        excludes: "running",
        excludesIndicator: "workspace-status-indicator-running",
      });
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("selected branch becomes the base of a new workspace worktree", async ({ page }) => {
    const serverId = getServerId();

    const tempRepo = await createTempGitRepo("new-workspace-ref-", {
      branches: ["main", "dev"],
    });

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await switchWorkspaceViaSidebar({
        page,
        serverId,
        workspaceId: openedProject.workspaceId,
      });
      await expectWorkspaceHeader(page, {
        title: openedProject.workspaceName,
        subtitle: openedProject.projectDisplayName,
      });

      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");
      await openStartingRefPicker(page);
      await selectBranchInPicker(page, "dev");

      const createButton = page
        .getByTestId("message-input-root")
        .getByRole("button", { name: "Create" });
      await expect(createButton).toBeVisible({ timeout: 30_000 });
      await createButton.click();

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId,
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);

      expect(existsSync(createdWorkspace.workspaceDirectory)).toBe(true);

      const branchInfo = await readWorktreeBranchInfo({
        worktreePath: createdWorkspace.workspaceDirectory,
      });
      expect(branchInfo.currentBranch).toBe(path.basename(createdWorkspace.workspaceDirectory));
      expect(branchInfo.hasAncestor(tempRepo.branchHeads.main)).toBe(true);
      expect(branchInfo.hasAncestor(tempRepo.branchHeads.dev)).toBe(true);
    } finally {
      await tempRepo.cleanup();
    }
  });

  // The starting ref the daemon actually cuts from is the thing that broke: the picker said
  // one ref and the worktree was created from another. Every assertion here reads the
  // created worktree's commits or its recorded base, never the trigger text alone.
  test.describe("default starting ref", () => {
    async function openWorktreeComposerForRepo(
      page: import("@playwright/test").Page,
      repoPath: string,
    ) {
      const openedProject = await openProjectViaDaemon(client, repoPath);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");
      return openedProject;
    }

    async function createWorktreeAndRead(
      page: import("@playwright/test").Page,
      openedProject: Awaited<ReturnType<typeof openProjectViaDaemon>>,
    ) {
      await submitNewWorkspaceEmpty(page);
      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId: getServerId(),
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
      });
      createdWorktreeDirectories.add(createdWorkspace.workspaceDirectory);
      return {
        ...createdWorkspace,
        branchInfo: await readWorktreeBranchInfo({
          worktreePath: createdWorkspace.workspaceDirectory,
        }),
      };
    }

    for (const branch of ["develop", "trunk"]) {
      test(`creates an untouched workspace from the sole local ${branch} branch`, async ({
        page,
      }) => {
        const tempRepo = await createTempGitRepo("ref-default-local-");
        try {
          execFileSync("git", ["branch", "-m", branch], { cwd: tempRepo.path });
          const sourceHead = readRepoRef(tempRepo.path, "HEAD");
          const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
          await expectPickerSelected(page, branch);
          const created = await createWorktreeAndRead(page, openedProject);
          expect(created.branchInfo.hasAncestor(sourceHead)).toBe(true);
          expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toEqual({
            baseRefName: branch,
            baseRef: `refs/heads/${branch}`,
          });
        } finally {
          await tempRepo.cleanup();
        }
      });
    }

    test("requires an explicit branch when the repository default is ambiguous", async ({
      page,
    }) => {
      const tempRepo = await createTempGitRepo("ref-default-ambiguous-");
      try {
        execFileSync("git", ["branch", "-m", "integration"], { cwd: tempRepo.path });
        execFileSync("git", ["branch", "feature/other"], { cwd: tempRepo.path });
        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        await expectPickerSelected(page, "Choose where to start from");
        const before = await client.fetchWorkspaces();
        await submitNewWorkspaceEmpty(page);
        await expect(page.getByTestId("composer-error")).toHaveText("Choose where to start from");
        expect((await client.fetchWorkspaces()).entries.length).toBe(before.entries.length);
        await openStartingRefPicker(page);
        await startingRefRow(page, "integration, local branch").click();
        const created = await createWorktreeAndRead(page, openedProject);
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toEqual({
          baseRefName: "integration",
          baseRef: "refs/heads/integration",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("excludes unpushed commits when the default remote is named company", async ({ page }) => {
      const tempRepo = await createTempGitRepo("ref-default-company-", { withRemote: true });
      try {
        execFileSync("git", ["remote", "rename", "origin", "company"], { cwd: tempRepo.path });
        execFileSync(
          "git",
          ["symbolic-ref", "refs/remotes/company/HEAD", "refs/remotes/company/main"],
          { cwd: tempRepo.path },
        );
        const remoteHead = readRepoRef(tempRepo.path, "refs/remotes/company/main");
        const localHead = commitLocalOnly(tempRepo.path, "local-only");
        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        await expectPickerSelected(page, "main");
        const created = await createWorktreeAndRead(page, openedProject);
        expect(created.branchInfo.hasAncestor(remoteHead)).toBe(true);
        expect(created.branchInfo.hasAncestor(localHead)).toBe(false);
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toEqual({
          baseRefName: "main",
          baseRef: "refs/remotes/company/main",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("keeps custom origin destination refs selectable by search", async ({ page }) => {
      const tempRepo = await createTempGitRepo("custom-origin-destination-", { withRemote: true });
      try {
        function git(args: string[]) {
          return execFileSync("git", args, {
            cwd: tempRepo.path,
            encoding: "utf8",
            stdio: "pipe",
          }).trim();
        }
        git(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/cache/*"]);
        git(["push", "origin", "main:refs/heads/topic"]);
        git(["fetch", "origin"]);
        git(["update-ref", "-d", "refs/remotes/origin/main"]);
        git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/cache/main"]);
        const topicTip = git(["rev-parse", "refs/remotes/cache/topic"]);
        const opened = await openWorktreeComposerForRepo(page, tempRepo.path);
        await openStartingRefPicker(page);
        await page.getByPlaceholder("Search branches").fill("topic");
        await selectBranchInPicker(page, "topic (origin)");
        const created = await createWorktreeAndRead(page, opened);
        expect(created.branchInfo.hasAncestor(topicTip)).toBe(true);
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toEqual({
          baseRefName: "topic",
          baseRef: "refs/remotes/cache/topic",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("explains unsupported custom-namespace checkout and recovers with Branch off", async ({
      page,
    }) => {
      const tempRepo = await createTempGitRepo("ref-custom-fetch-", { withRemote: true });
      try {
        execFileSync("git", ["remote", "rename", "origin", "company"], { cwd: tempRepo.path });
        execFileSync(
          "git",
          ["config", "remote.company.fetch", "+refs/heads/*:refs/vendor/company/*"],
          { cwd: tempRepo.path },
        );
        execFileSync("git", ["fetch", "company"], { cwd: tempRepo.path });
        execFileSync("git", ["branch", "--set-upstream-to=refs/vendor/company/main", "main"], {
          cwd: tempRepo.path,
        });
        for (const ref of ["refs/remotes/company/HEAD", "refs/remotes/company/main"])
          execFileSync("git", ["update-ref", "--no-deref", "-d", ref], { cwd: tempRepo.path });
        const localHead = commitLocalOnly(tempRepo.path, "local-main-only");
        execFileSync("git", ["switch", "-c", "feature/source"], { cwd: tempRepo.path });
        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        await openStartingRefPicker(page);
        await page.getByTestId("new-workspace-ref-picker-checkout").click();
        await closeBranchPicker(page);
        const before = await client.fetchWorkspaces();
        await submitNewWorkspaceEmpty(page);
        await expect(page.getByTestId("composer-error")).toContainText("Choose Branch off");
        expect((await client.fetchWorkspaces()).entries.length).toBe(before.entries.length);
        await openStartingRefPicker(page);
        await page.getByTestId("new-workspace-ref-picker-branch-off").click();
        await closeBranchPicker(page);
        const created = await createWorktreeAndRead(page, openedProject);
        expect(created.branchInfo.hasAncestor(localHead)).toBe(false);
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toMatchObject({
          baseRef: "refs/vendor/company/main",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("validates the automatic non-origin checkout against an existing holder", async ({
      page,
    }) => {
      const tempRepo = await createTempGitRepo("ref-auto-holder-", { withRemote: true });
      try {
        execFileSync("git", ["remote", "rename", "origin", "company"], { cwd: tempRepo.path });
        execFileSync(
          "git",
          ["symbolic-ref", "refs/remotes/company/HEAD", "refs/remotes/company/main"],
          { cwd: tempRepo.path },
        );
        execFileSync("git", ["switch", "-c", "feature/source"], { cwd: tempRepo.path });
        const holder = path.join(tempRepo.path, "holder");
        execFileSync("git", ["worktree", "add", holder, "main"], { cwd: tempRepo.path });
        await openWorktreeComposerForRepo(page, tempRepo.path);
        await openStartingRefPicker(page);
        await page.getByTestId("new-workspace-ref-picker-checkout").click();
        await closeBranchPicker(page);
        const before = await client.fetchWorkspaces();
        await submitNewWorkspaceEmpty(page);
        await expect(page.getByTestId("composer-error")).toContainText("main");
        await expect(page.getByTestId("composer-error")).toContainText("holder");
        expect((await client.fetchWorkspaces()).entries.length).toBe(before.entries.length);
        expect(
          execFileSync("git", ["branch", "--list", "main-*"], {
            cwd: tempRepo.path,
            encoding: "utf8",
          }).trim(),
        ).toBe("");
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("validates an automatic origin-prefixed checkout outside the suggestion cap", async ({
      page,
    }) => {
      const tempRepo = await createTempGitRepo("ref-auto-holder-", { withRemote: true });
      try {
        execFileSync("git", ["remote", "remove", "origin"], { cwd: tempRepo.path });
        execFileSync(
          "git",
          ["remote", "add", "origin/team", path.join(tempRepo.path, "remote.git")],
          { cwd: tempRepo.path },
        );
        execFileSync("git", ["fetch", "origin/team"], { cwd: tempRepo.path });
        execFileSync("git", ["branch", "--set-upstream-to=refs/remotes/origin/team/main", "main"], {
          cwd: tempRepo.path,
        });
        execFileSync(
          "git",
          ["symbolic-ref", "refs/remotes/origin/team/HEAD", "refs/remotes/origin/team/main"],
          { cwd: tempRepo.path },
        );
        execFileSync("git", ["switch", "-c", "feature/source"], { cwd: tempRepo.path });
        const timestamp = Number(
          execFileSync("git", ["show", "-s", "--format=%ct", "HEAD"], {
            cwd: tempRepo.path,
            encoding: "utf8",
          }).trim(),
        );
        execFileSync("git", ["commit", "--allow-empty", "-m", "newer suggestion tips"], {
          cwd: tempRepo.path,
          env: {
            ...process.env,
            GIT_COMMITTER_DATE: new Date((timestamp + 60) * 1000).toISOString(),
          },
        });
        const newerTip = readRepoRef(tempRepo.path, "HEAD");
        let updates = "";
        for (let index = 0; index < 201; index += 1)
          updates += `update refs/remotes/origin/team/new-${index} ${newerTip}\n`;
        execFileSync("git", ["update-ref", "--stdin"], { cwd: tempRepo.path, input: updates });
        const holder = path.join(tempRepo.path, "holder");
        execFileSync("git", ["worktree", "add", holder, "main"], { cwd: tempRepo.path });
        const suggestions = await client.getBranchSuggestions({
          cwd: tempRepo.path,
          refMode: "exact",
          limit: 200,
        });
        expect(suggestions.branches).toHaveLength(200);
        expect(suggestions.branches).not.toContain("refs/remotes/origin/team/main");
        await openWorktreeComposerForRepo(page, tempRepo.path);
        await openStartingRefPicker(page);
        await page.getByTestId("new-workspace-ref-picker-checkout").click();
        await closeBranchPicker(page);
        const before = await client.fetchWorkspaces();
        await submitNewWorkspaceEmpty(page);
        await expect(page.getByTestId("composer-error")).toContainText("main");
        await expect(page.getByTestId("composer-error")).toContainText("holder");
        expect((await client.fetchWorkspaces()).entries.length).toBe(before.entries.length);
        expect(
          execFileSync("git", ["branch", "--list", "main-*"], {
            cwd: tempRepo.path,
            encoding: "utf8",
          }).trim(),
        ).toBe("");
      } finally {
        await tempRepo.cleanup();
      }
    });

    for (const remote of ["company", "upstream"]) {
      test(`checks out topic from ${remote} when both non-origin remotes have it`, async ({
        page,
      }) => {
        const tempRepo = await createTempGitRepo("checkout-remote-choice-", { withRemote: true });
        try {
          execFileSync("git", ["remote", "rename", "origin", "company"], { cwd: tempRepo.path });
          const upstreamPath = path.join(tempRepo.path, "upstream.git");
          execFileSync("git", ["init", "--bare", upstreamPath], { cwd: tempRepo.path });
          execFileSync("git", ["remote", "add", "upstream", upstreamPath], { cwd: tempRepo.path });
          const tips: Record<string, string> = {};
          for (const name of ["company", "upstream"]) {
            execFileSync("git", ["switch", "-c", `${name}-source`, "main"], { cwd: tempRepo.path });
            tips[name] = commitLocalOnly(tempRepo.path, `${name}-only`);
            execFileSync("git", ["push", name, "HEAD:topic"], { cwd: tempRepo.path });
          }
          execFileSync("git", ["switch", "main"], { cwd: tempRepo.path });
          const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
          await openStartingRefPicker(page);
          await page.getByTestId("new-workspace-ref-picker-checkout").click();
          await page.getByPlaceholder("Search branches").fill("topic");
          await expectStartingRefRows(page, [
            "topic (company), company branch",
            "topic (upstream), upstream branch",
          ]);
          await startingRefRow(page, `topic (${remote}), ${remote} branch`).click();
          const created = await createWorktreeAndRead(page, openedProject);
          expect(created.branchInfo.hasAncestor(tips[remote])).toBe(true);
          expect(
            created.branchInfo.hasAncestor(tips[remote === "company" ? "upstream" : "company"]),
          ).toBe(false);
          expect(
            execFileSync("git", ["branch", "--show-current"], {
              cwd: created.workspaceDirectory,
              encoding: "utf8",
            }).trim(),
          ).toBe("topic");
          expect(
            execFileSync("git", ["rev-parse", "--symbolic-full-name", "@{upstream}"], {
              cwd: created.workspaceDirectory,
              encoding: "utf8",
            }).trim(),
          ).toBe(`refs/remotes/${remote}/topic`);
        } finally {
          await tempRepo.cleanup();
        }
      });
    }

    test("checks out a slash-containing remote without reusing an unrelated worktree", async ({
      page,
    }) => {
      const tempRepo = await createTempGitRepo("ref-slash-remote-", { withRemote: true });
      try {
        const remote = "team/company";
        execFileSync("git", ["remote", "rename", "origin", remote], { cwd: tempRepo.path });
        execFileSync("git", ["switch", "-c", "producer"], { cwd: tempRepo.path });
        const selectedTip = commitLocalOnly(tempRepo.path, "selected-remote-only");
        execFileSync("git", ["push", remote, "HEAD:topic"], { cwd: tempRepo.path });
        execFileSync("git", ["switch", "main"], { cwd: tempRepo.path });
        const unrelated = path.join(tempRepo.path, "unrelated-worktree");
        execFileSync("git", ["worktree", "add", "-b", "company/topic", unrelated, "main"], {
          cwd: tempRepo.path,
        });
        const unrelatedTip = commitLocalOnly(unrelated, "unrelated-worktree-only");
        // The shorter remote has company/topic too, but must never refresh the selected ref.
        const otherRemote = path.join(tempRepo.path, "team.git");
        execFileSync("git", ["init", "--bare", "-b", "main", otherRemote], { cwd: tempRepo.path });
        execFileSync("git", ["config", "remote.team.url", otherRemote], { cwd: tempRepo.path });
        execFileSync(
          "git",
          ["config", "remote.team.fetch", "+refs/heads/main:refs/remotes/team/main"],
          { cwd: tempRepo.path },
        );
        execFileSync("git", ["push", otherRemote, "HEAD:company/topic"], { cwd: unrelated });
        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        await openStartingRefPicker(page);
        await page.getByTestId("new-workspace-ref-picker-checkout").click();
        await page.getByPlaceholder("Search branches").fill("topic");
        await expectStartingRefRows(page, ["topic (team/company), team/company branch"]);
        await startingRefRow(page, "topic (team/company), team/company branch").click();
        const created = await createWorktreeAndRead(page, openedProject);
        expect(created.workspaceDirectory).not.toBe(unrelated);
        expect(created.branchInfo.hasAncestor(selectedTip)).toBe(true);
        expect(created.branchInfo.hasAncestor(unrelatedTip)).toBe(false);
        expect(
          execFileSync("git", ["branch", "--show-current"], {
            cwd: created.workspaceDirectory,
            encoding: "utf8",
          }).trim(),
        ).toBe("topic");
        expect(
          execFileSync("git", ["rev-parse", "--symbolic-full-name", "@{upstream}"], {
            cwd: created.workspaceDirectory,
            encoding: "utf8",
          }).trim(),
        ).toBe("refs/remotes/team/company/topic");
        expect(readRepoRef(unrelated, "HEAD")).toBe(unrelatedTip);
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("selects a local branch whose name resembles an exact remote ref", async ({ page }) => {
      const tempRepo = await createTempGitRepo("ref-local-exact-name-", { withRemote: true });
      try {
        execFileSync("git", ["remote", "rename", "origin", "company"], { cwd: tempRepo.path });
        execFileSync("git", ["checkout", "-b", "remote-topic"], { cwd: tempRepo.path });
        const remoteHead = commitLocalOnly(tempRepo.path, "remote-topic-only");
        execFileSync("git", ["update-ref", "refs/remotes/company/topic", remoteHead], {
          cwd: tempRepo.path,
        });
        execFileSync("git", ["switch", "main"], { cwd: tempRepo.path });
        execFileSync("git", ["switch", "-c", "refs/remotes/company/topic"], { cwd: tempRepo.path });
        const localHead = commitLocalOnly(tempRepo.path, "local-topic-only");
        execFileSync("git", ["switch", "main"], { cwd: tempRepo.path });
        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        await openStartingRefPicker(page);
        await page.getByPlaceholder("Search branches").fill("topic");
        await expectStartingRefRows(page, [
          "refs/remotes/company/topic, local branch",
          "topic (company), company branch",
        ]);
        await startingRefRow(page, "refs/remotes/company/topic, local branch").click();
        const created = await createWorktreeAndRead(page, openedProject);
        expect(created.branchInfo.hasAncestor(localHead)).toBe(true);
        expect(created.branchInfo.hasAncestor(remoteHead)).toBe(false);
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toMatchObject({
          baseRef: "refs/heads/refs/remotes/company/topic",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });

    for (const remote of ["company", "upstream"]) {
      test(`selects ${remote} explicitly when non-origin remote defaults are ambiguous`, async ({
        page,
      }) => {
        const tempRepo = await createTempGitRepo("ref-ambiguous-remotes-", { withRemote: true });
        try {
          execFileSync("git", ["remote", "rename", "origin", "company"], { cwd: tempRepo.path });
          const remoteUrl = execFileSync("git", ["remote", "get-url", "company"], {
            cwd: tempRepo.path,
            encoding: "utf8",
          }).trim();
          execFileSync("git", ["remote", "add", "upstream", remoteUrl], { cwd: tempRepo.path });
          execFileSync(
            "git",
            ["update-ref", "refs/remotes/upstream/main", "refs/remotes/company/main"],
            { cwd: tempRepo.path },
          );
          for (const name of ["company", "upstream"]) {
            execFileSync(
              "git",
              ["symbolic-ref", `refs/remotes/${name}/HEAD`, `refs/remotes/${name}/main`],
              { cwd: tempRepo.path },
            );
          }
          const remoteHead = readRepoRef(tempRepo.path, `refs/remotes/${remote}/main`);
          const localHead = commitLocalOnly(tempRepo.path, "unpushed-main");
          const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
          await expectPickerSelected(page, "Choose where to start from");
          await openStartingRefPicker(page);
          await expectStartingRefRows(page, [
            "main (company), company branch",
            "main (upstream), upstream branch",
            "main, local branch",
          ]);
          await page.getByPlaceholder("Search branches").fill(remote);
          const otherRemote = remote === "company" ? "upstream" : "company";
          await expect(
            startingRefRow(page, `main (${otherRemote}), ${otherRemote} branch`),
          ).toHaveCount(0);
          await startingRefRow(page, `main (${remote}), ${remote} branch`).click();
          await expectPickerSelected(page, `main (${remote})`);
          const created = await createWorktreeAndRead(page, openedProject);
          expect(created.branchInfo.hasAncestor(remoteHead)).toBe(true);
          expect(created.branchInfo.hasAncestor(localHead)).toBe(false);
          expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toMatchObject({
            baseRef: `refs/remotes/${remote}/main`,
          });
        } finally {
          await tempRepo.cleanup();
        }
      });
    }

    test("starts from the repository default when the source checkout is on an unrelated branch", async ({
      page,
    }, testInfo) => {
      const tempRepo = await createTempGitRepo("ref-default-feature-", { withRemote: true });
      try {
        const originHead = readRepoRef(tempRepo.path, "refs/remotes/origin/main");
        execFileSync("git", ["checkout", "-b", "feature/unrelated"], { cwd: tempRepo.path });
        const featureHead = commitLocalOnly(tempRepo.path, "feature-only");
        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        await expectPickerSelected(page, "main");
        await page.screenshot({ path: testInfo.outputPath("default-main-from-feature.png") });
        const created = await createWorktreeAndRead(page, openedProject);
        expect(created.branchInfo.hasAncestor(originHead)).toBe(true);
        expect(created.branchInfo.hasAncestor(featureHead)).toBe(false);
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toEqual({
          baseRefName: "main",
          baseRef: "refs/remotes/origin/main",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("branches off the upstream when the local branch is ahead and the picker is untouched", async ({
      page,
    }) => {
      const tempRepo = await createTempGitRepo("ref-default-ahead-", { withRemote: true });

      try {
        const originHead = readRepoRef(tempRepo.path, "refs/remotes/origin/main");
        commitLocalOnly(tempRepo.path, "one");
        const localHead = commitLocalOnly(tempRepo.path, "two");

        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);
        const created = await createWorktreeAndRead(page, openedProject);

        expect(created.branchInfo.hasAncestor(originHead)).toBe(true);
        expect(created.branchInfo.hasAncestor(localHead)).toBe(false);
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("branches off the local ref when the local row is chosen explicitly", async ({
      page,
    }, testInfo) => {
      const tempRepo = await createTempGitRepo("ref-default-local-pick-", { withRemote: true });

      try {
        commitLocalOnly(tempRepo.path, "one");
        const localHead = commitLocalOnly(tempRepo.path, "two");

        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);

        await openStartingRefPicker(page);
        await expectStartingRefRows(page, [
          "main, origin branch",
          "main, local branch, 2 commits ahead of origin main",
        ]);
        const screenshotPath = testInfo.outputPath("ref-picker-local-ahead.png");
        await captureStartingRefPicker(page, screenshotPath);
        await testInfo.attach("Ref picker: local ahead of upstream", {
          path: screenshotPath,
          contentType: "image/png",
        });
        await startingRefRow(page, "main, local branch, 2 commits ahead of origin main").click();
        await expectPickerSelected(page, "main (local)");

        const created = await createWorktreeAndRead(page, openedProject);
        expect(created.branchInfo.hasAncestor(localHead)).toBe(true);
      } finally {
        await tempRepo.cleanup();
      }
    });

    test("uses the repository default rather than the current branch's non-origin upstream", async ({
      page,
    }, testInfo) => {
      const tempRepo = await createTempGitRepo("ref-default-fork-", { withRemote: true });

      try {
        execFileSync(
          "git",
          ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
          { cwd: tempRepo.path },
        );
        const upstreamHead = await trackForkUpstream(tempRepo.path);
        const originHead = readRepoRef(tempRepo.path, "refs/remotes/origin/main");

        const openedProject = await openWorktreeComposerForRepo(page, tempRepo.path);

        await openStartingRefPicker(page);
        await expectStartingRefRows(page, ["main, origin branch"]);
        await expectPickerSelected(page, "main");
        const screenshotPath = testInfo.outputPath("ref-picker-fork.png");
        await captureStartingRefPicker(page, screenshotPath);
        await testInfo.attach("Ref picker: fork tracking upstream/main", {
          path: screenshotPath,
          contentType: "image/png",
        });
        await closeBranchPicker(page);

        const created = await createWorktreeAndRead(page, openedProject);

        expect(created.branchInfo.hasAncestor(upstreamHead)).toBe(false);
        expect(created.branchInfo.hasAncestor(originHead)).toBe(true);
        expect(upstreamHead).not.toBe(originHead);
        // The name is what the UI shows; the ref is what resolves back to this commit.
        expect(await readWorktreeBaseMetadata(created.workspaceDirectory)).toEqual({
          baseRefName: "main",
          baseRef: "refs/remotes/origin/main",
        });
      } finally {
        await tempRepo.cleanup();
      }
    });
  });

  test("existing worktree starts the first agent in the chosen worktree", async ({ page }) => {
    const tempRepo = await createTempGitRepo("existing-worktree-");
    // Made with git, not Paseo: the list holds every git worktree of the repository.
    const worktreePath = path.join(tempRepo.path, "manual-worktree");
    execSync(`git worktree add -b e2e/manual ${JSON.stringify(worktreePath)}`, {
      cwd: tempRepo.path,
      stdio: "ignore",
    });

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);
      localProjectIds.add(openedProject.projectId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "existing");
      await expect(page.getByTestId("new-workspace-worktree-picker-trigger")).toContainText(
        "e2e/manual",
      );
      await submitNewWorkspacePrompt(page);

      const createdWorkspace = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId: getServerId(),
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
      });
      localWorkspaceIds.add(createdWorkspace.workspaceId);
      expect(await realpath(createdWorkspace.workspaceDirectory)).toBe(
        await realpath(worktreePath),
      );

      const agentTabs = page
        .getByTestId(`workspace-deck-entry-${getServerId()}:${createdWorkspace.workspaceId}`)
        .filter({ visible: true })
        .locator('[data-testid^="workspace-tab-agent_"]');
      await expect(agentTabs).toHaveCount(1, { timeout: 30_000 });
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("branch picker opens via keyboard and selects the filtered option on Enter", async ({
    page,
  }) => {
    const tempRepo = await createTempGitRepo("picker-keyboard-", { branches: ["main", "dev"] });

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");

      await openBranchPicker(page);
      await expectPickerOpen(page);
      await selectPickerOptionByKeyboard(page, "dev");
      await expectPickerSelected(page, "dev");
      await expectPickerClosed(page);
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("branch picker closes on Escape without selecting an option", async ({ page }) => {
    const tempRepo = await createTempGitRepo("picker-escape-");

    try {
      const openedProject = await openProjectViaDaemon(client, tempRepo.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");

      await openBranchPicker(page);
      await expectPickerOpen(page);
      await closeBranchPicker(page);
      await expectPickerClosed(page);
    } finally {
      await tempRepo.cleanup();
    }
  });

  test("selected GitHub PR shows PR context in the trigger and composer", async ({ page }) => {
    test.skip(!hasGithubAuth(), "Requires GitHub authentication (gh auth login)");

    const ghRepo = await createTempGithubRepo({
      category: "new-workspace-pr-ref",
      prs: [{ title: "Review selected start ref", state: "open" }],
    });
    const pr = ghRepo.prs[0]!;

    try {
      const openedProject = await openProjectViaDaemon(client, pr.localPath);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");
      await openStartingRefPicker(page);
      await selectGitHubPrInPicker(page, pr.number);

      await expectStartingRefPickerTriggerPr(page, {
        number: pr.number,
        title: pr.title,
        headRef: pr.branch,
      });
      await expectComposerGithubAttachmentPill(page, {
        number: pr.number,
        title: pr.title,
      });
    } finally {
      await ghRepo.cleanup();
    }
  });

  test("pasted GitHub PR replaces a selected branch and creates its worktree", async ({
    page,
    context,
  }) => {
    const fixture = await createLocalGithubPrFixture();
    localGithubFixtures.add(fixture);
    const { pr, mainCheckout } = fixture;

    const openedProject = await openProjectViaDaemon(client, mainCheckout.path);
    localWorkspaceIds.add(openedProject.workspaceId);
    localProjectIds.add(openedProject.projectId);

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, {
      projectKey: openedProject.projectKey,
      projectDisplayName: openedProject.projectDisplayName,
    });
    await selectWorkspaceIsolation(page, "worktree");
    await openStartingRefPicker(page);
    await selectBranchInPicker(page, "main");

    await pasteGithubPrUrl(page, context, pr.url);

    const createButton = page.getByTestId("workspace-create-submit");
    await expect(createButton).toBeDisabled();
    await expect(createButton.getByRole("progressbar")).toHaveCount(0);

    await dropFileOnComposer(page, BACKGROUND_RESOLUTION_FILE);
    await expectAttachmentPill(page, "composer-file-attachment-pill");

    await expectComposerGithubAttachmentPill(page, {
      number: pr.number,
      title: pr.title,
    });
    await expectStartingRefPickerTriggerPr(page, {
      number: pr.number,
      title: pr.title,
      headRef: pr.branch,
    });

    await submitNewWorkspaceWithoutPrompt(page);

    const worktree = await assertNewWorkspaceSidebarAndHeader(page, {
      serverId: getServerId(),
      client,
      previousWorkspaceId: openedProject.workspaceId,
      projectDisplayName: openedProject.projectDisplayName,
    });
    createdWorktreeDirectories.add(worktree.workspaceDirectory);

    const branchInfo = await readWorktreeBranchInfo({
      worktreePath: worktree.workspaceDirectory,
    });
    expect(branchInfo.currentBranch).toBe(pr.branch);
    expect(existsSync(path.join(worktree.workspaceDirectory, "pr-1.txt"))).toBe(true);
  });

  test("branches remain searchable after a pasted PR and determine the created worktree", async ({
    page,
    context,
  }) => {
    const fixture = await createLocalGithubPrFixture();
    localGithubFixtures.add(fixture);
    const { pr, mainCheckout } = fixture;

    const openedProject = await openProjectViaDaemon(client, mainCheckout.path);
    localWorkspaceIds.add(openedProject.workspaceId);
    localProjectIds.add(openedProject.projectId);

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, {
      projectKey: openedProject.projectKey,
      projectDisplayName: openedProject.projectDisplayName,
    });
    await selectWorkspaceIsolation(page, "worktree");
    await pasteGithubPrUrl(page, context, pr.url);
    await expectStartingRefPickerTriggerPr(page, {
      number: pr.number,
      title: pr.title,
      headRef: pr.branch,
    });

    await openStartingRefPicker(page);
    await searchAndSelectBranchInPicker(page, "main");
    await expectPickerSelected(page, "main");
    await fillNewWorkspaceDraft(page, `${pr.url}\nKeep this checkout on main`);
    await expectPickerSelected(page, "main");
    await submitNewWorkspaceWithoutPrompt(page);

    const worktree = await assertNewWorkspaceSidebarAndHeader(page, {
      serverId: getServerId(),
      client,
      previousWorkspaceId: openedProject.workspaceId,
      projectDisplayName: openedProject.projectDisplayName,
    });
    createdWorktreeDirectories.add(worktree.workspaceDirectory);

    expect(existsSync(path.join(worktree.workspaceDirectory, "pr-1.txt"))).toBe(false);
  });

  test("selected GitHub PR creates the worktree from the PR head even when the head branch is not fetched", async ({
    page,
  }) => {
    test.skip(!hasGithubAuth(), "Requires GitHub authentication (gh auth login)");

    const ghRepo = await createTempGithubRepo({
      category: "new-workspace-pr-worktree",
      prs: [{ title: "Checkout PR worktree", state: "open" }],
    });
    const pr = ghRepo.prs[0]!;
    const mainCheckout = await cloneGithubRepoDefaultBranchOnly(ghRepo);

    try {
      const openedProject = await openProjectViaDaemon(client, mainCheckout.path);
      localWorkspaceIds.add(openedProject.workspaceId);

      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: openedProject.projectKey,
        projectDisplayName: openedProject.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "worktree");
      await openStartingRefPicker(page);
      await selectGitHubPrInPicker(page, pr.number);
      await submitNewWorkspaceWithoutPrompt(page);

      const worktree = await assertNewWorkspaceSidebarAndHeader(page, {
        serverId: getServerId(),
        client,
        previousWorkspaceId: openedProject.workspaceId,
        projectDisplayName: openedProject.projectDisplayName,
      });
      createdWorktreeDirectories.add(worktree.workspaceDirectory);

      const branchInfo = await readWorktreeBranchInfo({
        worktreePath: worktree.workspaceDirectory,
      });
      expect(branchInfo.currentBranch).toBe(pr.branch);
      expect(existsSync(path.join(worktree.workspaceDirectory, "pr-1.txt"))).toBe(true);
    } finally {
      await mainCheckout.cleanup();
      await ghRepo.cleanup();
    }
  });
});
