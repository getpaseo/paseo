import { mkdirSync } from "node:fs";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { createMockIdleAgent } from "../support/helpers/archive-tab";
import {
  closeCommandCenter,
  enterChangeThemeSublist,
  enterCommandCenterSublist,
  expectCommandCenterSublist,
  expectCommandCenterTab,
  expectCommandCenterTabs,
  expectCommandCenterThemeSelected,
  openCommandCenter,
  selectCommandCenterTab,
  switchThemeViaCommandCenter,
} from "../support/helpers/command-center";
import { expectWorkspaceAgentConfiguration } from "../support/helpers/command-center-agent-controls";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { expectFileTabOpen } from "../support/helpers/file-explorer";
import { gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";

const FILE_PATH =
  "packages/app/src/command-center/features/workspace-file-search/layout-stability/needle-layout-stability-command-center.tsx";
const FILE_NAME = "needle-layout-stability-command-center.tsx";
const FILE_DIRECTORY =
  "packages/app/src/command-center/features/workspace-file-search/layout-stability";

const SAMPLE_FILES = [
  { path: "README.md", content: "# Command Center Sub-lists\n" },
  { path: "package.json", content: '{"name":"paseo-demo"}\n' },
  {
    path: "packages/app/src/command-center/sublist.ts",
    content: "export const COMMAND_CENTER_FILES_SUBLIST_ID = 'files';\n",
  },
  {
    path: "src/specs/auth-spec.ts",
    content: "export const authSpec = true;\n",
  },
];

const WORKSPACE_ROWS =
  '[data-testid^="command-center-workspace-"]:not([data-testid="command-center-workspace-subtitle"]):not([data-testid="command-center-workspace-agent"])';

test.use({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36",
});

function paseoSizedFiles(): Array<{ path: string; content: string }> {
  const files = Array.from({ length: 120 }, (_, index) => ({
    path: `packages/app/src/features/feature-${String(index).padStart(3, "0")}/index.ts`,
    content: `export const feature${index} = ${index};\n`,
  }));
  files.push({ path: FILE_PATH, content: "export const layoutNeedle = true;\n" });
  return files;
}

async function seedMatchingWorkspaces(count: number): Promise<SeededWorkspace[]> {
  return Promise.all(
    Array.from({ length: count }, (_, index) =>
      seedWorkspace({
        repoPrefix: `command-center-file-search-error-${String(index).padStart(2, "0")}-`,
        title: `Home failure ${String(index).padStart(2, "0")}`,
      }),
    ),
  );
}

async function openCommandCenterWithKeyboard(page: Page): Promise<Locator> {
  await expect(page.getByTestId("sidebar-search")).toBeVisible({ timeout: 30_000 });
  await page.keyboard.press("Meta+K");
  const panel = page.getByTestId("command-center-panel");
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
}

async function expectPrimaryCommandCenterActions(panel: Locator): Promise<void> {
  const expectedActions = [
    { title: "New workspace", shortcut: "⌘N" },
    { title: "Import session" },
    { title: "Schedules" },
    { title: "Settings", shortcut: "⌘," },
    { title: "Keyboard shortcuts", shortcut: "?" },
  ] as const;

  for (const action of expectedActions) {
    const row = panel.getByRole("button").filter({ hasText: action.title });
    await expect(row).toBeVisible();
    if ("shortcut" in action) await expect(row).toContainText(action.shortcut);
  }

  await expect(panel.getByRole("button").filter({ hasText: "Add project" })).toHaveCount(0);
  await expect(panel.getByRole("button").filter({ hasText: "Home" })).toHaveCount(0);

  const input = panel.getByTestId("command-center-input");
  await input.fill("add project");
  await expect(panel.getByRole("button").filter({ hasText: "Add project" })).toBeVisible();
  await expect(panel.getByRole("button").filter({ hasText: "Home" })).toHaveCount(0);
  await input.fill("home");
  await expect(panel.getByRole("button").filter({ hasText: "Home" })).toBeVisible();
  await expect(panel.getByRole("button").filter({ hasText: "Add project" })).toHaveCount(0);
  await input.fill("import");
  await expect(panel.getByRole("button").filter({ hasText: "Import session" })).toBeVisible();
  await expect(panel.getByRole("button").filter({ hasText: "Home" })).toHaveCount(0);
  await input.fill("");
}

async function expectRecentWorkspacesUntilSearch(panel: Locator): Promise<void> {
  const workspaces = panel.locator(WORKSPACE_ROWS);
  const distinctWorkspaceCount = async () =>
    new Set(
      await workspaces.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-testid")),
      ),
    ).size;

  await expect(panel.getByText("Recent workspaces", { exact: true })).toBeVisible();
  await expect.poll(distinctWorkspaceCount).toBe(3);

  await panel.getByTestId("command-center-input").fill("Command Center Scroll");
  await expect(panel.getByText("Recent workspaces", { exact: true })).toHaveCount(0);
  await expect.poll(distinctWorkspaceCount).toBe(9);
}

async function readResultsScrollTop(panel: Locator): Promise<number> {
  return panel.getByTestId("command-center-results").evaluate((el) => el.scrollTop);
}

async function scrollResultsToBottom(panel: Locator): Promise<void> {
  await panel.getByTestId("command-center-results").evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dispatchEvent(new Event("scroll"));
  });
}

async function expectTabsOverflowAndReset(panel: Locator): Promise<void> {
  const tabsBar = panel.getByTestId("command-center-tabs");
  const metrics = await tabsBar.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
  await panel.page().keyboard.press("Shift+Tab");
  await expectCommandCenterTab(panel, "Actions");
  const actionsTab = panel.getByTestId("command-center-tab-actions");
  await expect(actionsTab).toBeInViewport({ ratio: 1 });
  await panel.page().keyboard.press("Tab");
  await expectCommandCenterTab(panel, "All");
  const scrollLeft = await tabsBar.evaluate((el) => el.scrollLeft);
  expect(scrollLeft).toBe(0);
}

async function scrollCommandCenterAwayFromSelection(page: Page, panel: Locator): Promise<number> {
  await page.setViewportSize({ width: 1280, height: 500 });
  const viewport = panel.getByTestId("command-center-results");
  await viewport.hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(() => readResultsScrollTop(panel)).toBeGreaterThan(100);
  return readResultsScrollTop(panel);
}

async function expectKeyboardNavigationToResume(
  page: Page,
  panel: Locator,
  offset: number,
): Promise<void> {
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => readResultsScrollTop(panel)).toBeLessThan(offset);
  const second = panel.getByTestId("command-center-results").getByRole("button").nth(1);
  await expect(second).toBeInViewport({ ratio: 1 });
}

async function seedSearchableCommandCenter() {
  const seed = await seedWorkspace({
    repoPrefix: "command-center-performance-",
    title: "Search workspace",
    git: false,
  });
  try {
    const agents = [];
    for (let index = 0; index < 3; index += 1) {
      agents.push(
        await createMockIdleAgent(seed.client, {
          cwd: seed.repoPath,
          workspaceId: seed.workspaceId,
          title: `Search agent ${String(index).padStart(3, "0")}`,
        }),
      );
    }
    const workspaces = [];
    for (let index = 0; index < 40; index += 1) {
      const workspacePath = `${seed.repoPath}/workspace-${index}`;
      mkdirSync(workspacePath);
      const result = await seed.client.createWorkspace({
        source: { kind: "directory", path: workspacePath, projectId: seed.projectId },
        title: `Search workspace ${String(index).padStart(3, "0")}`,
      });
      if (!result.workspace) throw new Error(result.error ?? "Workspace creation failed");
      workspaces.push(result.workspace);
    }
    return { ...seed, agents, workspaces };
  } catch (error) {
    await seed.cleanup();
    throw error;
  }
}

async function countRowRendersOverQuietPeriod() {
  globalThis.__PASEO_RENDER_PROFILE_REASONS__ = {};
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  return Object.keys(globalThis.__PASEO_RENDER_PROFILE_REASONS__ ?? {}).filter((id) =>
    id.startsWith("CommandCenterResultRow:"),
  ).length;
}

async function warmCommandCenterRows(page: Page) {
  await expect
    .poll(() => page.evaluate(countRowRendersOverQuietPeriod), {
      intervals: [0],
      timeout: 15_000,
    })
    .toBe(0);
}

async function expectOnlyCommandCenterRowRendered(page: Page, resultId: string) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const renders = await page.evaluate(() =>
    Object.fromEntries(
      Object.entries(globalThis.__PASEO_RENDER_PROFILE_REASONS__ ?? {}).filter(([id]) =>
        id.startsWith("CommandCenterResultRow:"),
      ),
    ),
  );
  expect(renders).toEqual({ [`CommandCenterResultRow:${resultId}`]: { render: 1 } });
}

async function expectCommandCenterWorkspaceWindow(panel: Locator, total: number) {
  const count = await panel.locator(WORKSPACE_ROWS).count();
  expect(count).toBeGreaterThan(0);
  expect(count).toBeLessThan(total);
}

test.describe("Command Center search, tabs, sublists, and scroll", () => {
  test("workspace file search keeps results visible through delayed loading and opens the file", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-file-search-",
      title: "Paseo-shaped file search",
      repo: { files: paseoSizedFiles() },
    });

    try {
      const gate = await installDaemonWebSocketGate(page);
      await gotoWorkspace(page, seeded.workspaceId);
      await page.keyboard.press("Meta+P");

      const panel = page.getByTestId("command-center-panel");
      await expect(panel).toBeVisible({ timeout: 30_000 });
      await expectCommandCenterSublist(panel, "Search files", "Search files...");

      await panel.getByTestId("command-center-input").fill(FILE_NAME);
      const row = panel.getByRole("button", {
        name: `${FILE_NAME} ${FILE_DIRECTORY}`,
      });
      await expect(row).toBeVisible({ timeout: 30_000 });
      await expect(row).toContainText(`${FILE_NAME} ${FILE_DIRECTORY}`);
      await expect(row.getByTestId("command-center-file-icon")).toBeVisible();
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();

      gate.holdNextServerMessage("directory_suggestions_response");
      await panel.getByTestId("command-center-input").fill("needle-layout");
      await gate.waitForHeldServerMessage("directory_suggestions_response");
      await expect(row).toBeVisible();
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeVisible();
      await expect(panel.getByText("Searching files...", { exact: true })).toHaveCount(0);

      gate.releaseHeldServerMessage("directory_suggestions_response");
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();

      await row.click();
      await expectFileTabOpen(page, FILE_PATH);
    } finally {
      await seeded.cleanup();
    }
  });

  test("command center tabs rotate with Tab, preserve query, and stay available off workspace routes", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-tabs-",
      title: "Tab rotation",
    });

    try {
      await gotoWorkspace(page, seeded.workspaceId);
      const panel = page.getByTestId("command-center-panel");
      const input = panel.getByTestId("command-center-input");

      await test.step("⌘P opens on Search files sub-list and Backspace on an empty field returns to All", async () => {
        await page.keyboard.press("Meta+P");
        await expect(panel).toBeVisible({ timeout: 30_000 });
        await expectCommandCenterSublist(panel, "Search files", "Search files...");
        await page.keyboard.press("Backspace");
        await expectCommandCenterTab(panel, "All");
      });

      await test.step("Tab walks forward and wraps; Shift+Tab walks back", async () => {
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Workspaces");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Archived");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Actions");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "All");
        await page.keyboard.press("Shift+Tab");
        await expectCommandCenterTab(panel, "Actions");
        await page.keyboard.press("Shift+Tab");
        await expectCommandCenterTab(panel, "Archived");
        await page.keyboard.press("Shift+Tab");
        await expectCommandCenterTab(panel, "Workspaces");
      });

      await test.step("rotating keeps the query", async () => {
        await input.fill("tab rot");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Archived");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Actions");
        await expect(input).toHaveValue("tab rot");
      });

      await test.step("clicking a tab keeps typing in the search field", async () => {
        await selectCommandCenterTab(panel, "Workspaces");
        await page.keyboard.press("Backspace");
        await expect(input).toHaveValue("tab ro");
        await expect(
          panel.getByTestId(`command-center-workspace-${getServerId()}:${seeded.workspaceId}`),
        ).toBeVisible();
      });

      await test.step("⌘K opens on All with All, Workspaces, Archived, Actions tabs", async () => {
        await page.keyboard.press("Escape");
        await expect(panel).not.toBeVisible();
        await page.keyboard.press("Meta+K");
        await expectCommandCenterTab(panel, "All");
        await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
      });

      await test.step("overflowing filter tabs scroll into view on narrow viewports", async () => {
        const originalViewport = page.viewportSize() ?? { width: 1280, height: 720 };
        await page.setViewportSize({ width: 220, height: 640 });
        try {
          await expectTabsOverflowAndReset(panel);
        } finally {
          await page.setViewportSize(originalViewport);
        }
      });

      await test.step("outside a workspace the same root tabs stay available without Search files", async () => {
        await closeCommandCenter(page);
        await openSettings(page);
        await page.keyboard.press("Meta+K");
        await expectCommandCenterTab(panel, "All");
        await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
        await expect(panel.getByTestId("command-center-search-files")).toHaveCount(0);
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Workspaces");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Archived");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "Actions");
        await page.keyboard.press("Tab");
        await expectCommandCenterTab(panel, "All");
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("root All stays free of file-search failures while Search files reports them", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const seeded = await seedMatchingWorkspaces(9);

    try {
      const gate = await installDaemonWebSocketGate(page);
      gate.routeClientRequests(
        (request) => (request.type === "directory_suggestions_request" ? "refuse" : null),
        "Test file search transport failure.",
      );
      await gotoWorkspace(page, seeded[0].workspaceId);
      const panel = await openCommandCenter(page);
      await panel.getByTestId("command-center-input").fill("home");

      await expect(panel.getByRole("button", { name: "Home", exact: true })).toBeVisible();
      await expect(panel.getByRole("button", { name: /Home failure 08/ })).toBeVisible();
      await expect(panel.getByTestId("command-center-search-error")).toHaveCount(0);

      await enterCommandCenterSublist(panel, "Search files", "Search files...");
      await expect(panel.getByTestId("command-center-search-error")).toHaveText(
        "Error: Test file search transport failure.",
      );
      await expect(panel.getByTestId("command-center-search-error")).toBeInViewport({
        ratio: 1,
      });
      await expect(panel.getByText("No matches", { exact: true })).toHaveCount(0);
    } finally {
      await Promise.allSettled(seeded.map((workspace) => workspace.cleanup()));
    }
  });

  test("manual scrolling cancels a pending file-search reveal and query editing restores it", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-delayed-scroll-",
      title: "Delayed file search scroll",
      repo: { files: paseoSizedFiles() },
    });
    try {
      const gate = await installDaemonWebSocketGate(page);
      await gotoWorkspace(page, seeded.workspaceId);
      await page.keyboard.press("Meta+P");
      const panel = page.getByTestId("command-center-panel");
      await expect(panel).toBeVisible();
      await panel.getByTestId("command-center-input").fill("index");
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
      await expect(
        panel.getByRole("button", {
          name: "index.ts packages/app/src/features/feature-000",
          exact: true,
        }),
      ).toBeVisible();

      gate.holdNextServerMessage("directory_suggestions_response");
      await panel.getByTestId("command-center-input").fill("index.");
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeVisible();
      const offset = await scrollCommandCenterAwayFromSelection(page, panel);
      await gate.waitForHeldServerMessage("directory_suggestions_response");
      gate.releaseHeldServerMessage("directory_suggestions_response");
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
      await expect.poll(() => readResultsScrollTop(panel)).toBe(offset);
      await expectKeyboardNavigationToResume(page, panel, offset);

      const nextOffset = await scrollCommandCenterAwayFromSelection(page, panel);
      await panel.getByTestId("command-center-input").fill("index.ts");
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden();
      await expect.poll(() => readResultsScrollTop(panel)).toBeLessThan(nextOffset);
      await expect(
        panel.getByRole("button", {
          name: "index.ts packages/app/src/features/feature-000",
          exact: true,
        }),
      ).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Meta+P");
      await expect(panel.getByTestId("command-center-input")).toHaveValue("");
      await panel.getByTestId("command-center-input").fill("index");
      await expect(
        panel.getByRole("button", {
          name: "index.ts packages/app/src/features/feature-000",
          exact: true,
        }),
      ).toBeInViewport({ ratio: 1 });
    } finally {
      await seeded.cleanup();
    }
  });

  test("Command Center preserves manual scrolling through live updates and resumes keyboard navigation", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "command-center-scroll-",
      title: "Command Center Scroll 00",
    });

    let newestWorkspaceId = seeded.workspaceId;
    try {
      for (let index = 1; index <= 8; index += 1) {
        const created = await seeded.client.createWorkspace({
          source: {
            kind: "worktree",
            projectId: seeded.projectId,
            baseBranch: "main",
            worktreeSlug: `command-center-scroll-${index}`,
          },
          title: `Command Center Scroll ${String(index).padStart(2, "0")}`,
        });
        if (!created.workspace) {
          throw new Error(created.error ?? `Failed to seed workspace ${index}`);
        }
        newestWorkspaceId = created.workspace.id;
      }

      await gotoAppShell(page);
      const panel = await openCommandCenterWithKeyboard(page);

      await expectPrimaryCommandCenterActions(panel);
      for (let index = 0; index < 4; index += 1) await page.keyboard.press("ArrowDown");
      await expect.poll(() => readResultsScrollTop(panel)).toBe(0);

      await expectRecentWorkspacesUntilSearch(panel);
      const offset = await scrollCommandCenterAwayFromSelection(page, panel);
      await seeded.client.setWorkspaceTitle(newestWorkspaceId, "Command Center Scroll renamed");
      await expect(panel.getByText("Command Center Scroll renamed", { exact: true })).toHaveCount(
        1,
      );
      await expect.poll(() => readResultsScrollTop(panel)).toBe(offset);
      await expectKeyboardNavigationToResume(page, panel, offset);
    } finally {
      await seeded.cleanup();
    }
  });

  test("live search updates render only the changed row and keep workspaces virtualized", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const seeded = await seedSearchableCommandCenter();
    const agentWorkspaceRowId = `workspace:${getServerId()}:${seeded.workspaceId}`;
    try {
      await page.addInitScript(() => {
        globalThis.__PASEO_RENDER_PROFILE_ENABLED__ = true;
      });
      await gotoAppShell(page);
      const panel = await openCommandCenterWithKeyboard(page);

      await test.step("renaming a matched agent re-renders only its workspace", async () => {
        await panel.getByTestId("command-center-input").fill("Search agent 002");
        const agentLine = panel
          .getByTestId(`command-center-workspace-${getServerId()}:${seeded.workspaceId}`)
          .getByTestId("command-center-workspace-agent");
        await expect(agentLine).toHaveText("Search agent 002");
        await warmCommandCenterRows(page);
        await seeded.client.updateAgent(seeded.agents[2].id, {
          name: "Search agent 002 revised",
        });
        await expect(agentLine).toHaveText("Search agent 002 revised");
        await expectOnlyCommandCenterRowRendered(page, agentWorkspaceRowId);
      });

      await test.step("renaming a workspace re-renders only its row", async () => {
        await panel.getByTestId("command-center-input").fill("Search workspace");
        await expect(panel.getByText("Search workspace 039", { exact: true })).toBeVisible();
        await warmCommandCenterRows(page);
        await seeded.client.setWorkspaceTitle(
          seeded.workspaces[39].id,
          "Search workspace 039 revised",
        );
        await expect(
          panel.getByText("Search workspace 039 revised", { exact: true }),
        ).toBeVisible();
        await expectOnlyCommandCenterRowRendered(
          page,
          `workspace:${getServerId()}:${seeded.workspaces[39].id}`,
        );
      });

      await test.step("a long list mounts only a window of rows", async () => {
        await expectCommandCenterWorkspaceWindow(panel, seeded.workspaces.length + 1);
        await scrollResultsToBottom(panel);
        await expect(panel.getByText("Search workspace 000", { exact: true })).toBeVisible();
        await expectCommandCenterWorkspaceWindow(panel, seeded.workspaces.length + 1);
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("Switch model and Search files sub-lists keep top-level search clean and queue fast Cmd+P Enter", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    const leanSpec = await seedWorkspace({
      repoPrefix: "lean-spec-",
      title: "lean-spec",
    });
    const activeWorkspace = await seedMockAgentWorkspace({
      repoPrefix: "cc-sublists-",
      title: "Command center sublists",
      model: "five-minute-stream",
      repo: { files: SAMPLE_FILES },
    });

    try {
      const gate = await installDaemonWebSocketGate(page);
      await openAgentRoute(page, {
        workspaceId: activeWorkspace.workspaceId,
        agentId: activeWorkspace.agentId,
      });
      await expect(
        page.getByRole("button", { name: /^Select agent mode \(/ }).filter({ visible: true }),
      ).toBeVisible({ timeout: 30_000 });

      const panel = await openCommandCenter(page);
      const searchInput = panel.getByRole("textbox");

      await test.step("top-level Cmd+K lists All, Workspaces, Archived, Actions and never mixes models or files", async () => {
        await expectCommandCenterTab(panel, "All");
        await expectCommandCenterTabs(panel, ["All", "Workspaces", "Archived", "Actions"]);
        await expect(panel.getByRole("button", { name: /^Search files/ })).toBeVisible();
        await expect(panel.getByRole("button", { name: /^Switch model/ })).toBeVisible();

        await searchInput.fill("spec");
        await expect(panel.getByRole("button", { name: /lean-spec/ })).toBeVisible({
          timeout: 15_000,
        });
        await expect(panel.locator('[data-testid^="command-center-model-"]')).toHaveCount(0);
        await expect(panel.locator('[data-testid^="command-center-file-row-"]')).toHaveCount(0);
      });

      await test.step("Switch model sub-list shows active model and switches directly on Enter", async () => {
        await enterCommandCenterSublist(panel, "Switch model", "Search models...");
        await expect(searchInput).toHaveValue("");
        await expect(searchInput).toBeFocused();
        await expect(
          panel.getByRole("button", { name: "Mock Load Test › Five minute stream", exact: true }),
        ).toHaveAttribute("aria-pressed", "true");

        await searchInput.fill("ten second stream");
        await expect(
          panel.getByRole("button", { name: "Mock Load Test › Ten second stream", exact: true }),
        ).toBeVisible();
        await page.keyboard.press("Enter");
        await expect(panel).not.toBeVisible();

        await expectWorkspaceAgentConfiguration(activeWorkspace, {
          id: activeWorkspace.agentId,
          provider: "mock",
          model: "ten-second-stream",
          modeId: "load-test",
        });
      });

      await test.step("Escape pops a drilled-in sub-list back to root, while Backspace on empty and Tab-to-Back also return", async () => {
        await openCommandCenter(page);
        await enterCommandCenterSublist(panel, "Switch model", "Search models...");
        await page.keyboard.press("Escape");
        await expectCommandCenterTab(panel, "All");

        await enterCommandCenterSublist(panel, "Switch model", "Search models...");
        const backButton = panel.getByTestId("command-center-sublist-back");
        await page.keyboard.press("Tab");
        await expect(backButton).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(searchInput).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(backButton).toBeFocused();
        await page.keyboard.press("Enter");
        await expectCommandCenterTab(panel, "All");

        await enterCommandCenterSublist(panel, "Search files", "Search files...");
        await page.keyboard.press("Backspace");
        await expectCommandCenterTab(panel, "All");
        await closeCommandCenter(page);
      });

      await test.step("Cmd+P opens Search files and queues fast Enter until the query settles", async () => {
        await page.keyboard.press("Meta+P");
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expectCommandCenterSublist(panel, "Search files", "Search files...");
        await expect(panel.getByTestId("command-center-file-search-loading")).toBeHidden({
          timeout: 15_000,
        });

        gate.holdNextServerMessage("directory_suggestions_response");
        await searchInput.fill("sublist.ts");
        await gate.waitForHeldServerMessage("directory_suggestions_response");
        await expect(panel.getByTestId("command-center-file-search-loading")).toBeVisible();
        await page.keyboard.press("Enter");
        await expect(panel).toBeVisible();

        gate.releaseHeldServerMessage("directory_suggestions_response");
        await expect(panel).not.toBeVisible({ timeout: 15_000 });
        await expectFileTabOpen(page, "packages/app/src/command-center/sublist.ts");
      });

      await test.step("Escape closes directly when opened via Cmd+P", async () => {
        await page.keyboard.press("Meta+P");
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expectCommandCenterSublist(panel, "Search files", "Search files...");
        await page.keyboard.press("Escape");
        await expect(panel).not.toBeVisible();
      });
    } finally {
      await activeWorkspace.cleanup();
      await leanSpec.cleanup();
    }
  });

  test("Change theme sub-list filters, switches themes across Dark, Light, and Pure black, and backs out cleanly", async ({
    page,
  }) => {
    test.setTimeout(180_000);

    const workspace = await seedWorkspace({
      repoPrefix: "cc-theme-switcher-",
      title: "Theme switcher workspace",
    });

    try {
      await page.goto(`/h/${encodeURIComponent(getServerId())}/workspace/${workspace.workspaceId}`);
      const sidebarRow = page.getByTestId(
        `sidebar-workspace-row-${getServerId()}:${workspace.workspaceId}`,
      );
      await expect(sidebarRow).toBeVisible({ timeout: 30_000 });

      const panel = await openCommandCenter(page);
      const searchInput = panel.getByTestId("command-center-input");

      await test.step("top-level Change theme shows active theme and keeps theme options out of root search", async () => {
        const trigger = panel.getByTestId("command-center-change-theme");
        await expect(trigger).toBeVisible();
        await expect(trigger).toContainText("Change theme");
        await expect(trigger).toContainText("System");

        await searchInput.fill("pure black");
        await expect(panel.locator('[data-testid^="command-center-theme-"]')).toHaveCount(0);
        await expect(panel.getByTestId("command-center-change-theme")).toHaveCount(0);
      });

      await test.step("entering Change theme lists all supported themes with active indicator and backs out without changing theme", async () => {
        await enterChangeThemeSublist(panel);
        await expect(searchInput).toHaveValue("");
        await expect(searchInput).toBeFocused();

        for (const themeName of [
          "System",
          "Light",
          "Dark",
          "Zinc",
          "Midnight",
          "Claude",
          "Ghostty",
          "Pure black",
        ]) {
          await expect(panel.getByRole("button", { name: themeName, exact: true })).toBeVisible();
        }
        await expectCommandCenterThemeSelected(panel, "System");

        await searchInput.fill("pure");
        await expect(panel.getByRole("button", { name: "Pure black", exact: true })).toBeVisible();
        await expect(panel.getByRole("button", { name: "Light", exact: true })).toHaveCount(0);

        await page.keyboard.press("Escape");
        await expectCommandCenterTab(panel, "All");
        await expect(panel.getByTestId("command-center-change-theme")).toContainText("System");

        await enterChangeThemeSublist(panel);
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Backspace");
        await expectCommandCenterTab(panel, "All");
        await expect(panel.getByTestId("command-center-change-theme")).toContainText("System");
        await closeCommandCenter(page);
      });

      await test.step("switching to Dark updates the active indicator", async () => {
        await switchThemeViaCommandCenter(page, "dark", "Dark");
        await openCommandCenter(page);
        await expect(panel.getByTestId("command-center-change-theme")).toContainText("Dark");
        await enterChangeThemeSublist(panel);
        await expectCommandCenterThemeSelected(panel, "Dark");
        await page.keyboard.press("Escape");
        await expectCommandCenterTab(panel, "All");
        await closeCommandCenter(page);
      });

      await test.step("switching to Light updates the active indicator", async () => {
        await switchThemeViaCommandCenter(page, "light", "Light");
        await openCommandCenter(page);
        await expect(panel.getByTestId("command-center-change-theme")).toContainText("Light");
        await enterChangeThemeSublist(panel);
        await expectCommandCenterThemeSelected(panel, "Light");
        await page.keyboard.press("Escape");
        await expectCommandCenterTab(panel, "All");
        await closeCommandCenter(page);
      });

      await test.step("switching to Pure black updates the active indicator and persists across reload", async () => {
        await switchThemeViaCommandCenter(page, "pure black", "Pure black");

        await page.reload();
        await expect(sidebarRow).toBeVisible({ timeout: 30_000 });

        await openCommandCenter(page);
        await expect(panel.getByTestId("command-center-change-theme")).toContainText("Pure black");
        await enterChangeThemeSublist(panel);
        await expectCommandCenterThemeSelected(panel, "Pure black");
        await page.keyboard.press("Escape");
        await expectCommandCenterTab(panel, "All");
        await closeCommandCenter(page);
      });
    } finally {
      await workspace.cleanup();
    }
  });
});

test.describe("Compact file search context", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a file result opens a sheet above the left sidebar", async ({ page }) => {
    const seeded = await seedWorkspace({
      repoPrefix: "compact-search-file-",
      title: "Compact file lookup",
      repo: { files: [{ path: "lookup.ts", content: "export const lookup = true;\n" }] },
    });
    try {
      await page.goto(`/h/${process.env.E2E_SERVER_ID}/workspace/${seeded.workspaceId}`);
      await page.getByRole("button", { name: "Open menu", exact: true }).click();
      const search = await openCommandCenter(page);
      await enterCommandCenterSublist(search, "Search files", "Search files...");
      await search.getByTestId("command-center-input").fill("lookup.ts");
      await search.getByRole("button", { name: "lookup.ts", exact: true }).click();
      await expect(page.getByTestId("sheet-tab-body")).toBeVisible();
      await expect(page.getByTestId("sheet-tab-header")).toContainText("lookup.ts");
      await page
        .getByTestId("sheet-tab-header")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(page.getByTestId("sheet-tab-body")).not.toBeVisible();
      await expect(page.getByRole("button", { name: "Close menu", exact: true })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      await expect(page.getByTestId("sidebar-search")).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });
});
