import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { openSettings } from "../support/helpers/app";
import { expectWorkspaceTabVisible } from "../support/helpers/archive-tab";
import { runWorkspaceActionFromCommandCenter } from "../support/helpers/command-center-workspace-actions";
import { expectAgentTabActive, gotoWorkspace } from "../support/helpers/launcher";
import { installLocalDesktopHost } from "../support/helpers/local-desktop-host";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { clickSettingsBackToWorkspace, openSettingsSection } from "../support/helpers/settings";
import {
  detachSubagentFromTrack,
  expectSubagentRowGone,
  expectSubagentRowVisible,
  openSubagentsTrack,
  seedParentWithCrossWorkspaceSubagent,
  seedParentWithSubagent,
  seedSubagent,
  seedSubagentInOtherProject,
  visibleSubagentsPill,
  watchProvidersSnapshot,
} from "../support/helpers/subagents";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

const SETTINGS_KEY = "@paseo:app-settings";

async function openParentInRightPane(page: Page, parentId: string, workspaceId: string) {
  await page.setViewportSize({ width: 1400, height: 900 });
  await openAgentRoute(page, { workspaceId, agentId: parentId });
  await expect(page.getByTestId(`workspace-tab-agent_${parentId}`)).toBeVisible();
  await page.getByTestId("workspace-pane-main").getByTestId("workspace-new-tab-button").click();
  await page.getByTestId("workspace-new-tab-menu-agent").click();
  await page.getByTestId(`workspace-tab-agent_${parentId}`).click();
  await runWorkspaceActionFromCommandCenter(page, "Split pane right");
  await page
    .getByTestId("workspace-pane-main")
    .getByTestId(`workspace-tab-agent_${parentId}`)
    .click();
  await page.keyboard.press("Meta+Alt+Shift+ArrowRight");

  const left = page.getByTestId("workspace-pane-main");
  const right = page
    .locator('[data-testid^="workspace-pane-"]')
    .filter({ has: page.getByTestId(`workspace-tab-agent_${parentId}`) });
  await expect(left).toBeVisible();
  await expect(right).toBeVisible();
  await expect(right).not.toHaveAttribute("data-testid", "workspace-pane-main");
  // A later split can replace the parent pane's rail with compact chrome.
  // Keep the pane identity instead of finding it again through that rail.
  const rightPaneId = await right.getAttribute("data-testid");
  expect(rightPaneId).not.toBeNull();
  await left.locator('[data-testid^="workspace-tab-draft_"]').click();
  return { left, right: page.getByTestId(rightPaneId!) };
}

test.describe("Subagents", () => {
  let workspace: SeededWorkspace;

  test.beforeAll(async () => {
    workspace = await seedWorkspace({ repoPrefix: "subagents-e2e-" });
  });

  test.afterAll(async () => {
    await workspace?.cleanup();
  });

  test("omits same-project cross-workspace meta and branch", async ({ page }) => {
    const branch = execFileSync("git", ["-C", workspace.repoPath, "branch", "--show-current"], {
      encoding: "utf8",
    }).trim();
    const agents = await seedParentWithCrossWorkspaceSubagent(workspace, {
      parentTitle: "Meta parent agent",
      childTitle: "Cross-workspace subagent",
    });
    const sibling = await seedSubagent(workspace, {
      parentId: agents.parent.id,
      title: "Same-workspace subagent",
    });

    await gotoWorkspace(page, agents.parent.workspaceId);
    await waitForSidebarHydration(page);
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, agents.child.id);
    await expectSubagentRowVisible(page, sibling.id);

    // Same project, no change request and no diff: nothing to add, and never the branch.
    const childRow = page.getByTestId(`subagents-track-row-${agents.child.id}`);
    await expect(childRow).not.toContainText(branch);
    await expect(page.getByTestId(`subagents-track-row-meta-${agents.child.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`subagents-track-row-meta-${sibling.id}`)).toHaveCount(0);

    await childRow.click();
    await expectWorkspaceTabVisible(page, agents.child.id);
  });

  test("detaches a subagent into a focused workspace tab", async ({ page }) => {
    const agents = await seedParentWithSubagent(workspace, {
      parentTitle: "Detach parent",
      childTitle: "Detached child",
    });

    await openAgentRoute(page, {
      workspaceId: agents.workspaceId,
      agentId: agents.parent.id,
    });
    await openSubagentsTrack(page);
    await expectSubagentRowVisible(page, agents.child.id);

    await detachSubagentFromTrack(page, agents.child.id);

    await expectSubagentRowGone(page, agents.child.id);
    await expectWorkspaceTabVisible(page, agents.child.id);
    await expectAgentTabActive(page, agents.child.id);
  });

  test("shows a cross-project subagent's model facts and project name once its catalog loads", async ({
    page,
  }) => {
    const childWorkspace = await seedWorkspace({ repoPrefix: "subagent-open-child-" });
    try {
      const parent = await workspace.client.createAgent({
        provider: "mock",
        cwd: workspace.repoPath,
        workspaceId: workspace.workspaceId,
        title: "Catalog parent agent",
        modeId: "load-test",
        model: "ten-second-stream",
      });
      // Another project's directory, so the row reads a model catalog the parent's composer has not.
      const child = await seedSubagentInOtherProject(workspace, childWorkspace, {
        parentId: parent.id,
        title: "Subagent in another project",
      });
      const childCatalog = await watchProvidersSnapshot(page, child.cwd);

      await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: parent.id });
      await expect(visibleSubagentsPill(page)).toBeVisible({ timeout: 30_000 });
      await expect
        .poll(() => childCatalog.settled(), {
          message:
            "the subagent's model catalog loads while the pill is on screen, before it opens",
          timeout: 15_000,
        })
        .toBe(true);

      await openSubagentsTrack(page);
      await expectSubagentRowVisible(page, child.id);
      await expect(page.getByTestId(`subagents-track-row-facts-${child.id}`)).toHaveText(
        "Ten second stream · High · Load test",
      );
      await expect(page.getByTestId(`subagents-track-row-meta-${child.id}`)).toContainText(
        childWorkspace.projectDisplayName,
      );
    } finally {
      await childWorkspace.cleanup();
    }
  });
});

test.describe("Subagent origin pane", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { get: () => "MacIntel" });
    });
  });

  test("keeps a right-pane parent's subagent with its parent, reveals existing tabs, and returns via the parent pill", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "subagent-origin-pane-" });
    try {
      const pair = await seedParentWithSubagent(workspace, {
        parentTitle: "Right parent",
        childTitle: "Child agent",
      });
      const { left, right } = await openParentInRightPane(page, pair.parent.id, pair.workspaceId);

      const parentTab = right.getByTestId(`workspace-tab-agent_${pair.parent.id}`);
      const childTab = right.getByTestId(`workspace-tab-agent_${pair.child.id}`);

      await test.step("opening from the track keeps the subagent with its right-pane parent when left has focus", async () => {
        await openSubagentsTrack(page);
        await page.getByTestId(`subagents-track-row-${pair.child.id}`).click();

        await expect(childTab).toBeVisible();
        await expect(left.getByTestId(`workspace-tab-agent_${pair.child.id}`)).toHaveCount(0);
      });

      await test.step("the subagent's parent pill moves selection back to its parent in the same pane", async () => {
        await expect(childTab).toHaveAttribute("aria-selected", "true");
        await expect(parentTab).toHaveAttribute("aria-selected", "false");
        const pill = page.getByTestId("composer-parent-agent-pill");
        await expect(pill).toHaveAccessibleName("Back to Right parent");
        await pill.click();

        await expect(parentTab).toHaveAttribute("aria-selected", "true");
        await expect(childTab).toHaveAttribute("aria-selected", "false");
      });

      await test.step("reopening an already-tabbed subagent reveals its left tab without a duplicate", async () => {
        await childTab.click();
        await expect(childTab).toHaveAttribute("aria-selected", "true");
        await page.keyboard.press("Meta+Alt+Shift+ArrowLeft");
        await expect(left.getByTestId(`workspace-tab-agent_${pair.child.id}`)).toBeVisible();
        await parentTab.click();
        await openSubagentsTrack(page);
        await page.getByTestId(`subagents-track-row-${pair.child.id}`).click();

        await expect(left.getByTestId(`workspace-tab-agent_${pair.child.id}`)).toBeVisible();
        await expect(childTab).toHaveCount(0);
        await expect(page.getByTestId(`workspace-tab-agent_${pair.child.id}`)).toHaveCount(1);
      });
    } finally {
      await workspace.cleanup();
    }
  });

  test("choosing Explorer sidebar opens a subagent there and keeps the parent selected", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "subagent-explorer-" });
    try {
      await installLocalDesktopHost(page, workspace.repoPath);
      const { parent, child, workspaceId } = await seedParentWithSubagent(workspace, {
        parentTitle: "Parent agent",
        childTitle: "Research agent",
      });
      await openAgentRoute(page, { workspaceId, agentId: parent.id });
      await openSettings(page);
      await openSettingsSection(page, "chat");
      const location = page.getByRole("button", { name: /^Clicking a subagent in an agent chat:/ });
      await location.click();
      await page.getByRole("menuitem", { name: "Explorer sidebar", exact: true }).click();
      await expect(location).toContainText("Explorer sidebar");
      await clickSettingsBackToWorkspace(page);

      await openSubagentsTrack(page);
      await page.getByTestId(`subagents-track-row-${child.id}`).click();

      const explorer = page.getByTestId("workspace-explorer-sidebar");
      await expect(explorer.getByTestId("composer-parent-agent-pill")).toBeVisible();
      await expect(explorer.getByTestId(`workspace-tab-agent_${child.id}`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(page.getByTestId(`workspace-tab-agent_${parent.id}`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
    } finally {
      await workspace.cleanup();
    }
  });

  test("the side preference opens a right-pane parent's subagent in the side pane", async ({
    page,
  }) => {
    await page.addInitScript((key) => {
      localStorage.setItem(key, JSON.stringify({ openInSidePane: { subagents: true } }));
    }, SETTINGS_KEY);
    const workspace = await seedWorkspace({ repoPrefix: "subagent-side-preference-" });
    try {
      const pair = await seedParentWithSubagent(workspace, {
        parentTitle: "Right parent",
        childTitle: "Child agent",
      });
      const { left, right } = await openParentInRightPane(page, pair.parent.id, pair.workspaceId);
      await openSubagentsTrack(page);
      await page.getByTestId(`subagents-track-row-${pair.child.id}`).click();

      const childPane = page
        .locator('[data-testid^="workspace-pane-"]')
        .filter({ has: page.getByTestId(`workspace-tab-agent_${pair.child.id}`) });
      await expect(childPane).toBeVisible();
      expect(await childPane.getAttribute("data-testid")).not.toBe(
        await right.getAttribute("data-testid"),
      );
      await expect(childPane).not.toHaveAttribute("data-testid", "workspace-pane-main");
      await expect(left.getByTestId(`workspace-tab-agent_${pair.child.id}`)).toHaveCount(0);
    } finally {
      await workspace.cleanup();
    }
  });

  test("a preferred chat file link still opens beside its right-pane agent", async ({ page }) => {
    const target = "linked.ts:3";
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "chat-file-origin-pane-",
      title: "File link parent",
      initialPrompt: [
        "Generate a title and a git branch name for a coding agent from the user prompt and attachments.",
        "Return JSON only with fields 'title' and 'branch'.",
        "",
        "<user-prompt>",
        `Open \`${target}\` now`,
        "</user-prompt>",
      ].join("\n"),
    });
    try {
      await writeFile(path.join(workspace.cwd, "linked.ts"), "one\ntwo\nthree\n", "utf8");
      const { left, right } = await openParentInRightPane(
        page,
        workspace.agentId,
        workspace.workspaceId,
      );
      const fileLink = right.getByText(target, { exact: true });
      await expect(fileLink).toBeVisible({ timeout: 15_000 });
      await fileLink.click();

      await expect(right.getByTestId("workspace-tab-file_linked.ts")).toBeVisible();
      await expect(left.getByTestId("workspace-tab-file_linked.ts")).toHaveCount(0);
    } finally {
      await workspace.cleanup();
    }
  });
});
