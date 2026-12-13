import { expect, test, type Page } from "../support/fixtures";
import { gotoWorkspace } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { dragTabIntoExplorer, ensureExplorerSidebar } from "../support/helpers/workspace-tabs";

type SeededWorkspace = Awaited<ReturnType<typeof seedWorkspace>>;
type Pane = "main" | "dock";

const PANE_TEST_IDS: Record<Pane, string> = {
  main: "workspace-pane-main",
  dock: "workspace-explorer-sidebar",
};

test.use({ viewport: { width: 1600, height: 900 } });

function pane(page: Page, which: Pane) {
  return page.getByTestId(PANE_TEST_IDS[which]).filter({ visible: true });
}

function composerInput(page: Page, which: Pane) {
  return pane(page, which).getByRole("textbox", { name: "Message agent..." });
}

function agentTab(page: Page, which: Pane, agentId: string) {
  return pane(page, which).getByTestId(`workspace-tab-agent_${agentId}`);
}

/** Starts a long-streaming mock agent and waits until its tab shows in the main pane. */
async function startRunningAgent(
  page: Page,
  workspace: SeededWorkspace,
  title: string,
): Promise<string> {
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
  await expect(agentTab(page, "main", agent.id)).toBeVisible();
  return agent.id;
}

/** Moves an agent's tab into the Explorer dock, then shows the other agent in the main pane. */
async function dockAgentBesideMain(page: Page, dockAgentId: string, mainAgentId: string) {
  await ensureExplorerSidebar(page);
  await dragTabIntoExplorer(page, `agent_${dockAgentId}`);
  await expect(agentTab(page, "dock", dockAgentId)).toBeVisible();
  // Click the tab's leading edge; its close button overlays the trailing edge on hover.
  await agentTab(page, "main", mainAgentId).click({ position: { x: 12, y: 13 } });
  await expect(composerInput(page, "dock")).toBeVisible();
}

async function focusComposer(page: Page, which: Pane) {
  await composerInput(page, which).click();
}

/** Leaves the composer the way a click on the agent's timeline does. */
async function blurComposer(page: Page, which: Pane) {
  await composerInput(page, which).blur();
}

async function openSettings(page: Page) {
  await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
  await expect(page).toHaveURL(/\/settings/);
}

async function agentStatus(workspace: SeededWorkspace, agentId: string): Promise<string | null> {
  const fetched = await workspace.client.fetchAgent({ agentId });
  return fetched?.agent.status ?? null;
}

async function expectAgentInterrupted(workspace: SeededWorkspace, agentId: string) {
  await expect.poll(() => agentStatus(workspace, agentId), { timeout: 15_000 }).toBe("idle");
}

async function expectAgentRunning(workspace: SeededWorkspace, agentId: string) {
  expect(await agentStatus(workspace, agentId)).toBe("running");
}

test("Escape interrupts the agent whose composer had focus last, not the Explorer dock's", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const workspace = await seedWorkspace({ repoPrefix: "composer-escape-dock-" });
  try {
    await gotoWorkspace(page, workspace.workspaceId);
    const mainAgentId = await startRunningAgent(page, workspace, "main agent");
    // The dock's composer mounts after the main pane's.
    const dockAgentId = await startRunningAgent(page, workspace, "dock agent");
    await dockAgentBesideMain(page, dockAgentId, mainAgentId);

    await test.step("Escape after the main composer blurs interrupts only the main agent", async () => {
      await focusComposer(page, "main");
      await blurComposer(page, "main");
      await page.keyboard.press("Escape");
      await expectAgentInterrupted(workspace, mainAgentId);
      await expectAgentRunning(workspace, dockAgentId);
    });

    await test.step("Escape in the dock's composer interrupts the dock agent", async () => {
      await focusComposer(page, "dock");
      await page.keyboard.press("Escape");
      await expectAgentInterrupted(workspace, dockAgentId);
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
    const agentId = await startRunningAgent(page, workspace, "running agent");
    await focusComposer(page, "main");
    await openSettings(page);

    await page.keyboard.press("Escape");

    await expect(page).toHaveURL(new RegExp(`/workspace/${workspace.workspaceId}`));
    await expectAgentRunning(workspace, agentId);
  } finally {
    await workspace.cleanup();
  }
});
