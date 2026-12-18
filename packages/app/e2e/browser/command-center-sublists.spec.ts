import { expect, test } from "../support/fixtures";
import {
  closeCommandCenter,
  enterChangeThemeSublist,
  enterCommandCenterSublist,
  expectCommandCenterSublist,
  expectCommandCenterTab,
  expectCommandCenterTabs,
  expectCommandCenterThemeSelected,
  openCommandCenter,
  switchThemeViaCommandCenter,
} from "../support/helpers/command-center";
import { expectWorkspaceAgentConfiguration } from "../support/helpers/command-center-agent-controls";
import { holdDirectorySuggestionResponses } from "../support/helpers/command-center-file-search";
import { expectFileTabOpen } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { getServerId } from "../support/helpers/server-id";
import { seedWorkspace } from "../support/helpers/seed-client";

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

test.use({
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/145.0 Safari/537.36",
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
    const fileResponses = await holdDirectorySuggestionResponses(page);
    await openAgentRoute(page, {
      workspaceId: activeWorkspace.workspaceId,
      agentId: activeWorkspace.agentId,
    });
    await expect(
      page.getByRole("button", { name: /^Select agent mode \(/ }).filter({ visible: true }),
    ).toBeVisible({ timeout: 30_000 });

    const panel = await openCommandCenter(page);
    const searchInput = panel.getByRole("textbox");

    await test.step("top-level Cmd+K lists All, Workspaces, Projects, Archived, Actions and never mixes models or files", async () => {
      await expectCommandCenterTab(panel, "All");
      await expectCommandCenterTabs(panel, [
        "All",
        "Workspaces",
        "Projects",
        "Archived",
        "Actions",
      ]);
      await expect(panel.getByRole("button", { name: /^Search files/ })).toBeVisible();
      await expect(panel.getByRole("button", { name: /^Switch model/ })).toBeVisible();

      await searchInput.fill("spec");
      await expect(
        panel.getByTestId(`command-center-workspace-${getServerId()}:${leanSpec.workspaceId}`),
      ).toBeVisible({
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
      // Result rows stay out of the Tab order, so Tab wraps straight back to the search input.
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

      // Hold the next file search response, type a query, and hit Enter before it arrives.
      fileResponses.hold();
      await searchInput.fill("sublist.ts");
      await expect(panel.getByTestId("command-center-file-search-loading")).toBeVisible();
      await page.keyboard.press("Enter");
      // Panel stays open while waiting for the in-flight query to settle.
      await expect(panel).toBeVisible();

      await fileResponses.release();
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

      // Backing out via Escape returns to root without applying the filtered/highlighted theme.
      await page.keyboard.press("Escape");
      await expectCommandCenterTab(panel, "All");
      await expect(panel.getByTestId("command-center-change-theme")).toContainText("System");

      // Re-entering and backing out via Backspace on empty query also keeps System active.
      await enterChangeThemeSublist(panel);
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Backspace");
      await expectCommandCenterTab(panel, "All");
      await expect(panel.getByTestId("command-center-change-theme")).toContainText("System");
      await closeCommandCenter(page);
    });

    await test.step("switching to Default Dark updates the app theme and active indicator", async () => {
      await switchThemeViaCommandCenter(page, "dark", "Dark");
      await expect(sidebarRow).toHaveCSS("background-color", "rgb(40, 42, 41)");

      await openCommandCenter(page);
      await expect(panel.getByTestId("command-center-change-theme")).toContainText("Dark");
      await expect(panel).toHaveCSS("background-color", "rgb(24, 27, 26)");
      await enterChangeThemeSublist(panel);
      await expectCommandCenterThemeSelected(panel, "Dark");
      await page.keyboard.press("Escape");
      await expectCommandCenterTab(panel, "All");
      await closeCommandCenter(page);
    });

    await test.step("switching to Light updates the app theme and active indicator", async () => {
      await switchThemeViaCommandCenter(page, "light", "Light");
      await expect(sidebarRow).toHaveCSS("background-color", "rgb(212, 212, 213)");

      await openCommandCenter(page);
      await expect(panel.getByTestId("command-center-change-theme")).toContainText("Light");
      await expect(panel).toHaveCSS("background-color", "rgb(255, 255, 255)");
      await enterChangeThemeSublist(panel);
      await expectCommandCenterThemeSelected(panel, "Light");
      await page.keyboard.press("Escape");
      await expectCommandCenterTab(panel, "All");
      await closeCommandCenter(page);
    });

    await test.step("switching to Pure black updates the app theme and persists across reload", async () => {
      await switchThemeViaCommandCenter(page, "pure black", "Pure black");
      await expect(sidebarRow).toHaveCSS("background-color", "rgb(29, 29, 29)");

      await page.reload();
      await expect(sidebarRow).toBeVisible({ timeout: 30_000 });
      await expect(sidebarRow).toHaveCSS("background-color", "rgb(29, 29, 29)");

      await openCommandCenter(page);
      await expect(panel.getByTestId("command-center-change-theme")).toContainText("Pure black");
      await expect(panel).toHaveCSS("background-color", "rgb(0, 0, 0)");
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
