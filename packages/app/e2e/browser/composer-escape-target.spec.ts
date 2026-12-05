import { expect, test, type Page } from "../support/fixtures";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { dragTabIntoExplorer, ensureExplorerSidebar } from "../support/helpers/workspace-tabs";

type SeededWorkspace = Awaited<ReturnType<typeof seedWorkspace>>;

test.use({ viewport: { width: 1600, height: 900 } });

async function startRunningAgent(workspace: SeededWorkspace, title: string): Promise<string> {
  const agent = await workspace.client.createAgent({
    provider: "mock",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title,
    modeId: "load-test",
    model: "one-minute-stream",
    initialPrompt: `Keep running ${title}.`,
  });
  await workspace.client.waitForAgentUpsert(
    agent.id,
    (snapshot) => snapshot.status === "running",
    15_000,
  );
  return agent.id;
}

async function agentStatus(workspace: SeededWorkspace, agentId: string): Promise<string | null> {
  const fetched = await workspace.client.fetchAgent({ agentId });
  return fetched?.agent.status ?? null;
}

function composerInput(page: Page, paneTestId: string) {
  return page
    .getByTestId(paneTestId)
    .filter({ visible: true })
    .getByRole("textbox", { name: "Message agent..." });
}

test("Escape interrupts the agent whose composer had focus last, not the Explorer dock's", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({ repoPrefix: "composer-escape-dock-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    await ensureExplorerSidebar(page);
    const mainAgentId = await startRunningAgent(workspace, "main agent");
    const main = page.getByTestId("workspace-pane-main");
    await expect(main.getByTestId(`workspace-tab-agent_${mainAgentId}`)).toBeVisible();

    // The dock's composer mounts after the main pane's.
    const dockAgentId = await startRunningAgent(workspace, "dock agent");
    await expect(main.getByTestId(`workspace-tab-agent_${dockAgentId}`)).toBeVisible();
    await dragTabIntoExplorer(page, `agent_${dockAgentId}`);
    const dock = page.getByTestId("workspace-explorer-sidebar").filter({ visible: true });
    await expect(dock.getByTestId(`workspace-tab-agent_${dockAgentId}`)).toBeVisible();
    await main
      .getByTestId(`workspace-tab-agent_${mainAgentId}`)
      .click({ position: { x: 12, y: 13 } });
    await expect(composerInput(page, "workspace-explorer-sidebar")).toBeVisible();

    await test.step("Escape after the main pane's composer blurs interrupts only the main agent", async () => {
      const mainComposer = composerInput(page, "workspace-pane-main");
      await mainComposer.click();
      await mainComposer.blur();
      await page.keyboard.press("Escape");
      await expect
        .poll(() => agentStatus(workspace, mainAgentId), { timeout: 15_000 })
        .toBe("idle");
      expect(await agentStatus(workspace, dockAgentId)).toBe("running");
    });

    await test.step("Escape in the dock's composer interrupts the dock agent", async () => {
      await composerInput(page, "workspace-explorer-sidebar").click();
      await page.keyboard.press("Escape");
      await expect
        .poll(() => agentStatus(workspace, dockAgentId), { timeout: 15_000 })
        .toBe("idle");
    });
  } finally {
    await workspace.cleanup();
  }
});

test("Escape on desktop Settings closes it and leaves the agent running", async ({ page }) => {
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({ repoPrefix: "composer-escape-settings-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    const agentId = await startRunningAgent(workspace, "running agent");
    const main = page.getByTestId("workspace-pane-main");
    await expect(main.getByTestId(`workspace-tab-agent_${agentId}`)).toBeVisible();
    await composerInput(page, "workspace-pane-main").click();

    await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
    await expect(page).toHaveURL(/\/settings/);

    await page.keyboard.press("Escape");

    await expect(page).toHaveURL(new RegExp(`/workspace/${workspace.workspaceId}`));
    expect(await agentStatus(workspace, agentId)).toBe("running");
  } finally {
    await workspace.cleanup();
  }
});
