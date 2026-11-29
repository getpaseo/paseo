import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { openCommandCenter } from "../support/helpers/command-center";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { submitMessageWithButton } from "../support/helpers/composer";
import { openFileExplorer, openFileFromExplorer } from "../support/helpers/file-explorer";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";
import { copyPluginExample } from "../support/helpers/plugin-fixture";
import { runCommand } from "../support/helpers/plugin-sidebar-items";
import { closeSheet, promptMentioning, sheet } from "../support/helpers/sheet";
import {
  closeMobileExplorer,
  expectMobileExplorerHidden,
  expectMobileExplorerVisible,
  openMobileAgentSidebar,
} from "../support/helpers/sidebar";

const WIDE = { width: 1600, height: 900 };
const COMPACT = { width: 390, height: 844 };
const AGENT_TITLE = "Layout agent";
const FILE_LINK = "README.md:1";
const NO_FILE = "Focus a file to see its outline";

const REPO_FILES = [
  { path: "README.md", content: "# Guide\n\n## Install\n" },
  { path: "notes.md", content: "# Notes\n\n## Open questions\n" },
  { path: "src/app.ts", content: "// TODO: handle errors\nexport const ready = true;\n" },
];

const REVIEW_TAB = "workspace-tab-plugin_agent_16_workspace-layout_6_review_";
const FINDINGS_TAB = "workspace-tab-plugin_workspace_16_workspace-layout_8_findings";
const OUTLINE_TAB = "workspace-tab-plugin_workspace_16_workspace-layout_7_outline";

async function withLayoutExample(
  initialPrompt: string | undefined,
  run: (agent: { agentId: string; workspaceId: string }) => Promise<void>,
): Promise<void> {
  const example = await copyPluginExample("workspace-layout");
  const workspace = await seedMockAgentWorkspace({
    repoPrefix: "plugin-workspace-layout-",
    title: AGENT_TITLE,
    repo: { files: REPO_FILES },
    initialPrompt,
  });
  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const previous = await client.getDaemonConfig();
  try {
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(example.directory);
    await run(workspace);
  } finally {
    await client.removePlugin("workspace-layout").catch(() => undefined);
    await client.patchDaemonConfig({ pluginsEnabled: previous.config.pluginsEnabled ?? false });
    await client.close();
    await workspace.cleanup();
    await example.cleanup();
  }
}

function mainPanes(page: Page): Locator {
  return page.locator('[data-testid^="workspace-pane-"]').filter({ visible: true });
}

function explorer(page: Page): Locator {
  return page.getByTestId("workspace-explorer-sidebar");
}

function agentTabs(scope: Locator): Locator {
  return scope.locator('[data-testid^="workspace-tab-agent_"]');
}

function composerIn(scope: Locator): Locator {
  return scope.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true });
}

async function sendToMainChat(page: Page, text: string): Promise<void> {
  const composer = composerIn(mainPanes(page).first());
  await expect(composer).toBeEditable({ timeout: 30_000 });
  await composer.fill(text);
  await composer.press("Enter");
}

async function expectAsideChat(page: Page, input: { message: string; tabs: number }) {
  const chats = agentTabs(explorer(page));
  await expect(chats).toHaveCount(input.tabs, { timeout: 30_000 });
  await expect(chats.last()).toHaveAttribute("aria-selected", "true");
  await expect(
    explorer(page).getByTestId("user-message").getByText(input.message, { exact: true }),
  ).toBeVisible();
  await expect(composerIn(explorer(page))).toBeEditable();
}

/** Every visible tab chip, pane by pane, to compare the arrangement before and after. */
async function tabsByPane(page: Page): Promise<string[][]> {
  const scopes = [...(await mainPanes(page).all()), explorer(page)];
  return Promise.all(
    scopes.map((scope) =>
      scope
        .getByTestId("workspace-tabs-row")
        .locator('[data-testid^="workspace-tab-"]:not([data-testid^="workspace-tab-tooltip"])')
        .evaluateAll((chips) => chips.map((chip) => chip.getAttribute("data-testid") ?? "")),
    ),
  );
}

async function expectReviewLayout(page: Page, agentId: string): Promise<void> {
  await expect(mainPanes(page)).toHaveCount(2);
  const left = mainPanes(page).first();
  const right = mainPanes(page).last();
  await expect(left.getByTestId(`workspace-tab-agent_${agentId}`)).toBeVisible();

  const review = right.getByTestId(`${REVIEW_TAB}${agentId.length}_${agentId}`);
  await expect(review).toHaveAttribute("aria-selected", "true");
  await expect(right.getByText(`Reviewing ${AGENT_TITLE}`, { exact: true })).toBeVisible();
  await expect(right.getByTestId("workspace-tab-working_diff")).toHaveAttribute(
    "aria-selected",
    "false",
  );
  await expect(explorer(page).getByTestId(FINDINGS_TAB)).toBeVisible();

  const [leftBox, rightBox] = [await left.boundingBox(), await right.boundingBox()];
  if (!leftBox || !rightBox) throw new Error("Review layout panes have no bounds");
  expect(rightBox.x).toBeGreaterThan(leftBox.x);
  expect(rightBox.width / (leftBox.width + rightBox.width)).toBeCloseTo(0.4, 1);
}

async function openFileInFocusedPane(page: Page, name: string): Promise<void> {
  await openFileExplorer(page);
  await openFileFromExplorer(page, name);
  await expect(mainPanes(page).getByTestId(`workspace-tab-file_${name}`)).toBeVisible();
}

async function expectOutline(page: Page, lines: string[]): Promise<void> {
  const outline = page.getByTestId("workspace-layout-outline");
  for (const line of lines) {
    await expect(outline.getByText(line, { exact: true })).toHaveCount(1);
  }
}

test("the workspace layout example arranges a wide workspace", async ({ page }) => {
  test.setTimeout(180_000);
  await withLayoutExample(undefined, async ({ agentId, workspaceId }) => {
    await page.setViewportSize(WIDE);
    await openAgentRoute(page, { workspaceId, agentId });

    await test.step("/aside opens the child agent's chat in the Explorer", async () => {
      await sendToMainChat(page, "/aside hey");
      await expectAsideChat(page, { message: "hey", tabs: 1 });
      await expect(agentTabs(mainPanes(page))).toHaveCount(1);
    });

    await test.step("a second /aside adds a second tab", async () => {
      await sendToMainChat(page, "/aside again");
      await expectAsideChat(page, { message: "again", tabs: 2 });
      await expect(agentTabs(mainPanes(page))).toHaveCount(1);
    });

    await test.step("Review layout splits the workspace, and running it again changes nothing", async () => {
      await runCommand(page, "Review layout");
      await expectReviewLayout(page, agentId);
      const arranged = await tabsByPane(page);

      await mainPanes(page).first().getByTestId(`workspace-tab-agent_${agentId}`).click();
      await runCommand(page, "Review layout");
      await expectReviewLayout(page, agentId);
      expect(await tabsByPane(page)).toEqual(arranged);
    });

    await test.step("the outline follows the focused file across split panes", async () => {
      await mainPanes(page).first().getByTestId(`workspace-tab-agent_${agentId}`).click();
      await runCommand(page, "Show outline");
      await expectOutline(page, [NO_FILE]);

      await openFileInFocusedPane(page, "README.md");
      await explorer(page).getByTestId(OUTLINE_TAB).click();
      await expectOutline(page, ["README.md", "Guide", "Install"]);

      await runWorkspaceActionFromCommandCenter(page, "Split pane right");
      await expect(mainPanes(page)).toHaveCount(3);
      await openFileInFocusedPane(page, "notes.md");
      await explorer(page).getByTestId(OUTLINE_TAB).click();
      await expectOutline(page, ["notes.md", "Notes", "Open questions"]);

      await mainPanes(page).getByTestId("workspace-tab-file_README.md").click();
      await expectOutline(page, ["README.md", "Guide", "Install"]);
    });
  });
});

test("the workspace layout example opens over a phone's chat", async ({ page }) => {
  test.setTimeout(180_000);
  await withLayoutExample(promptMentioning(FILE_LINK), async ({ agentId, workspaceId }) => {
    await page.setViewportSize(COMPACT);
    await openAgentRoute(page, { workspaceId, agentId });

    await test.step("/aside opens the Explorer over the chat", async () => {
      await submitMessageWithButton(page, "/aside hey");
      await expectMobileExplorerVisible(page);
      await expectAsideChat(page, { message: "hey", tabs: 1 });
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);
      await expect(
        page.getByRole("button", { name: "Switch tabs (1 open)" }).filter({ visible: true }),
      ).toBeVisible();
    });

    await test.step("a file sheet updates the outline, and closing it restores it", async () => {
      await openMobileAgentSidebar(page);
      const commandCenter = await openCommandCenter(page);
      await commandCenter.getByTestId("command-center-input").fill("Show outline");
      await commandCenter.getByRole("button", { name: "Show outline", exact: true }).click();
      await expectMobileExplorerVisible(page);
      await expectOutline(page, [NO_FILE]);
      await closeMobileExplorer(page);
      await expectMobileExplorerHidden(page);

      await page.getByText(FILE_LINK, { exact: true }).first().click();
      await expect(sheet(page, "README.md")).toBeVisible();
      // The sheet covers the Explorer, so the outline can only be read, not seen.
      await expectOutline(page, ["README.md", "Guide", "Install"]);
      await closeSheet(page, "README.md");
      await expectOutline(page, [NO_FILE]);
    });
  });
});
