import { expect, test } from "../support/fixtures";
import { openSettings as openGeneralSettings } from "../support/helpers/app";
import {
  expectAgentProfileNameDraft,
  fillAgentProfileName,
  openAgentProfileEditor,
  saveOpenAgentProfile,
  seedAgentProfiles,
} from "../support/helpers/agent-profiles";
import {
  archiveAgentFromDaemon,
  createMockIdleAgent,
  fetchAgentArchivedAt,
  openWorkspaceWithAgents,
  type ArchiveTabAgent,
} from "../support/helpers/archive-tab";
import {
  openArchivedAgentFromMenu,
  openArchivedAgentsMenu,
} from "../support/helpers/archived-agents";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { clickNewTerminal } from "../support/helpers/launcher";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { openSettingsHost } from "../support/helpers/settings";
import { switchWorkspaceViaSidebar } from "../support/helpers/workspace-ui";
import {
  dragTabIntoExplorer,
  ensureExplorerSidebar,
  openFilesPanel,
} from "../support/helpers/workspace-tabs";
import {
  BOTS_PLUGIN_ID,
  approveSidebarPluginsInUi,
  headerRow,
  installSidebarPlugins,
} from "../support/helpers/plugin-sidebar-items";

function listsTerminal(
  message: string,
  terminalId: string,
  type = "list_terminals_response",
): boolean {
  const envelope = JSON.parse(message) as {
    message?: { type: string; payload?: { terminals?: { id: string }[] } };
  };
  return (
    envelope.message?.type === type &&
    (envelope.message.payload?.terminals?.some(({ id }) => id === terminalId) ?? false)
  );
}

function replaceWithIncompleteTerminalList(message: string): string {
  const envelope = JSON.parse(message) as {
    message: { payload: { cwd?: string; requestId: string } };
  };
  const { cwd, requestId } = envelope.message.payload;
  return JSON.stringify({
    ...envelope,
    message: { ...envelope.message, payload: { cwd, requestId, terminals: [] } },
  });
}

test("can retry Back after canceling the Settings discard dialog", async ({ page }) => {
  await page.setViewportSize({ width: 1680, height: 900 });
  const profiles = await seedAgentProfiles([
    {
      id: "agent_profile_history_guard",
      name: "UI work",
      provider: "mock",
      model: "one-minute-stream",
    },
  ]);
  const workspace = await seedWorkspace({ repoPrefix: "visit-history-settings-" });
  try {
    const agent = await createMockIdleAgent(workspace.client, {
      cwd: workspace.repoPath,
      workspaceId: workspace.workspaceId,
      title: "Alpha",
    });
    await openWorkspaceWithAgents(page, [agent]);
    const workspaceUrl = page.url();
    await openGeneralSettings(page);
    await openSettingsHost(page, getServerId());
    await page.getByRole("button", { name: "Agent profiles", exact: true }).click();
    await openAgentProfileEditor(page, "UI work");
    await fillAgentProfileName(page, "Draft name");
    const settingsUrl = page.url();

    const discarded = page.waitForEvent("dialog").then(async (dialog) => {
      const message = dialog.message();
      await dialog.dismiss();
      return message;
    });
    await page.keyboard.press("Alt+[");
    expect(await discarded).toMatch(/discard|unsaved/i);
    await expect(page).toHaveURL(settingsUrl);
    await expectAgentProfileNameDraft(page, "Draft name");

    await saveOpenAgentProfile(page);
    await page.keyboard.press("Alt+[");
    await expect(page).toHaveURL(workspaceUrl);
  } finally {
    await workspace.cleanup();
    await profiles.restore();
  }
});

test("keeps Forward when the restored workspace gets a delayed terminal update", async ({
  page,
}) => {
  const first = await seedWorkspace({ repoPrefix: "terminal-refresh-history-source-" });
  const empty = await seedWorkspace({ repoPrefix: "terminal-refresh-history-empty-" });
  let hiddenTerminalId: string | undefined;
  const deliverTerminal: Array<() => void> = [];
  try {
    await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
      const server = browser.connectToServer();
      server.onMessage((message) => {
        if (
          hiddenTerminalId &&
          typeof message === "string" &&
          (listsTerminal(message, hiddenTerminalId, "terminals_changed") ||
            listsTerminal(message, hiddenTerminalId))
        ) {
          const deliver = () => browser.send(message);
          deliverTerminal.push(deliver);
          return;
        }
        browser.send(message);
      });
    });
    const agent = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Alpha",
    });
    await openWorkspaceWithAgents(page, [agent]);
    const firstUrl = page.url();
    const workspace = (workspaceId: string) => ({ page, serverId: getServerId(), workspaceId });
    await switchWorkspaceViaSidebar(workspace(empty.workspaceId));
    const emptyUrl = page.url();
    await openFilesPanel(page);
    await switchWorkspaceViaSidebar(workspace(first.workspaceId));

    const { terminal } = await empty.client.createTerminal(
      empty.repoPath,
      "Created while hidden",
      undefined,
      {
        workspaceId: empty.workspaceId,
      },
    );
    expect(terminal).not.toBeNull();
    hiddenTerminalId = terminal!.id;
    await page.keyboard.press("Alt+[");
    await expect(page).toHaveURL(emptyUrl);
    await expect.poll(() => deliverTerminal.length).toBeGreaterThan(0);
    const terminalTab = page
      .getByTestId(`workspace-tab-terminal_${terminal!.id}`)
      .filter({ visible: true });
    await expect(terminalTab).toHaveCount(0);
    hiddenTerminalId = undefined;
    for (const deliver of deliverTerminal) deliver();
    await expect(terminalTab).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Alt+]");
    await expect(page).toHaveURL(firstUrl);
  } finally {
    await empty.cleanup();
    await first.cleanup();
  }
});

test("keeps Forward when the restored active tab is archived", async ({ page }) => {
  const first = await seedWorkspace({ repoPrefix: "archived-history-first-" });
  const second = await seedWorkspace({ repoPrefix: "archived-history-second-" });
  const tab = (agent: ArchiveTabAgent) =>
    page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true });
  try {
    const alpha = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Alpha",
    });
    const beta = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Beta",
    });
    const gamma = await createMockIdleAgent(second.client, {
      cwd: second.repoPath,
      workspaceId: second.workspaceId,
      title: "Gamma",
    });
    await openWorkspaceWithAgents(page, [gamma, beta, alpha]);
    await expect(tab(alpha)).toHaveAttribute("aria-selected", "true");
    await tab(beta).click({ position: { x: 12, y: 13 } });
    await expect(tab(beta)).toHaveAttribute("aria-selected", "true");
    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: second.workspaceId,
    });
    await expect(tab(gamma)).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Alt+[");
    await expect(tab(beta)).toHaveAttribute("aria-selected", "true");
    await archiveAgentFromDaemon(first.client, beta.id);
    await expect(tab(beta)).toHaveCount(0);
    await expect(tab(alpha)).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Alt+]");
    await expect(tab(gamma)).toHaveAttribute("aria-selected", "true");
  } finally {
    await second.cleanup();
    await first.cleanup();
  }
});

test("replays tabs, workspaces and plugin screens in both directions", async ({ page }) => {
  test.setTimeout(120_000);
  const first = await seedWorkspace({ repoPrefix: "visit-history-first-" });
  const second = await seedWorkspace({ repoPrefix: "visit-history-second-" });
  const plugins = await installSidebarPlugins();
  const tab = (agent: ArchiveTabAgent) =>
    page.getByTestId(`workspace-tab-agent_${agent.id}`).filter({ visible: true });
  const expectSelected = (agent: ArchiveTabAgent) =>
    expect(tab(agent)).toHaveAttribute("aria-selected", "true");
  const selectTab = (agent: ArchiveTabAgent) => tab(agent).click({ position: { x: 12, y: 13 } });

  try {
    const alpha = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Alpha",
    });
    const beta = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Beta",
    });
    const gamma = await createMockIdleAgent(second.client, {
      cwd: second.repoPath,
      workspaceId: second.workspaceId,
      title: "Gamma",
    });
    const survivor = await createMockIdleAgent(second.client, {
      cwd: second.repoPath,
      workspaceId: second.workspaceId,
      title: "Survivor",
    });
    await openWorkspaceWithAgents(page, [survivor, gamma, alpha, beta]);
    await approveSidebarPluginsInUi(page);
    await expectSelected(beta);
    await selectTab(alpha);
    await expectSelected(alpha);
    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: second.workspaceId,
    });
    await expectSelected(gamma);

    await page.keyboard.press("Alt+[");
    await expectSelected(alpha);
    await page.keyboard.press("Alt+[");
    await expectSelected(beta);
    await page.keyboard.press("Alt+]");
    await expectSelected(alpha);
    await page.keyboard.press("Alt+]");
    await expectSelected(gamma);

    await page.keyboard.press("Alt+[");
    await expectSelected(alpha);
    await selectTab(beta);
    await expectSelected(beta);
    await page.keyboard.press("Alt+]");
    await expectSelected(beta);
    await page.keyboard.press("Alt+[");
    await expectSelected(alpha);

    await test.step("restore full-page plugin screens and their parameters", async () => {
      const openSettings = async () => {
        await page.getByTestId("sidebar-settings").filter({ visible: true }).first().click();
        await expect(page).toHaveURL(/\/settings/);
      };
      const expectBot = (id: string) =>
        expect(
          page.getByText(`Bot screen: ${id}`, { exact: true }).filter({ visible: true }),
        ).toBeVisible();
      await headerRow(page, BOTS_PLUGIN_ID, "bots-bot-1").click();
      await expectBot("bot-1");
      await headerRow(page, BOTS_PLUGIN_ID, "bots-bot-2").click();
      await expectBot("bot-2");
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: first.workspaceId,
      });
      await expectSelected(alpha);

      await page.keyboard.press("Alt+[");
      await expectBot("bot-2");
      await page.keyboard.press("Alt+[");
      await expectBot("bot-1");
      await page.keyboard.press("Alt+]");
      await expectBot("bot-2");
      await page.keyboard.press("Alt+]");
      await expectSelected(alpha);

      await openSettings();
      await page.keyboard.press("Alt+[");
      await expectSelected(alpha);
      await page.keyboard.press("Alt+]");
      await expectSelected(alpha);
      await page.keyboard.press("Alt+[");
      await expectBot("bot-2");
      await openSettings();
      await page.keyboard.press("Alt+[");
      await expectBot("bot-2");
      await page.keyboard.press("Alt+]");
      await expectSelected(alpha);
    });

    await test.step("skip an agent archived while its workspace was hidden", async () => {
      const workspace = (workspaceId: string) => ({ page, serverId: getServerId(), workspaceId });
      await switchWorkspaceViaSidebar(workspace(second.workspaceId));
      await expectSelected(gamma);
      await switchWorkspaceViaSidebar(workspace(first.workspaceId));
      await expectSelected(alpha);

      await archiveAgentFromDaemon(second.client, gamma.id);
      await expect.poll(() => fetchAgentArchivedAt(second.client, gamma.id)).not.toBeNull();
      await openGeneralSettings(page);
      await page.keyboard.press("Alt+[");
      await expectSelected(alpha);
      await page.keyboard.press("Alt+[");
      await expect(page.getByText("Bot screen: bot-2", { exact: true })).toBeVisible();
      await page.keyboard.press("Alt+]");
      await expectSelected(alpha);
    });

    await test.step("restore a chat explicitly reopened from the archived agents menu", async () => {
      await switchWorkspaceViaSidebar({
        page,
        serverId: getServerId(),
        workspaceId: second.workspaceId,
      });
      await openArchivedAgentsMenu(page);
      await openArchivedAgentFromMenu(page, gamma.title);
      await expectSelected(gamma);
      await expect(page.getByText("This agent is archived", { exact: true })).toBeVisible();
      await selectTab(survivor);
      await expectSelected(survivor);

      await page.keyboard.press("Alt+[");
      await expectSelected(gamma);
      await page.keyboard.press("Alt+]");
      await expectSelected(survivor);
    });

    await test.step("skip visits to tabs moved into Explorer in both directions", async () => {
      const explorer = await ensureExplorerSidebar(page);
      const gammaTabId = `agent_${gamma.id}`;
      await dragTabIntoExplorer(page, gammaTabId);
      await expect(explorer.getByTestId(`workspace-tab-${gammaTabId}`)).toBeVisible();
      await expectSelected(survivor);

      await page.keyboard.press("Alt+[");
      await expectSelected(alpha);
      await page.keyboard.press("Alt+]");
      await expectSelected(survivor);
    });
  } finally {
    await plugins.cleanup();
    await second.cleanup();
    await first.cleanup();
  }
});

test("skips a terminal closed from another client without losing Forward history", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const first = await seedWorkspace({ repoPrefix: "terminal-history-first-" });
  const second = await seedWorkspace({ repoPrefix: "terminal-history-second-" });
  const workspace = (workspaceId: string) => ({ page, serverId: getServerId(), workspaceId });
  const agentTab = (id: string) =>
    page.getByTestId(`workspace-tab-agent_${id}`).filter({ visible: true });
  let terminalIdToHold: string | undefined;
  let releaseTerminalResponse: ((incomplete?: boolean) => void) | undefined;
  try {
    await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
      const server = browser.connectToServer();
      server.onMessage((message) => {
        if (
          terminalIdToHold &&
          typeof message === "string" &&
          listsTerminal(message, terminalIdToHold)
        ) {
          terminalIdToHold = undefined;
          releaseTerminalResponse = (incomplete) => {
            releaseTerminalResponse = undefined;
            browser.send(incomplete ? replaceWithIncompleteTerminalList(message) : message);
          };
          return;
        }
        browser.send(message);
      });
    });

    const alpha = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Alpha",
    });
    const beta = await createMockIdleAgent(second.client, {
      cwd: second.repoPath,
      workspaceId: second.workspaceId,
      title: "Beta",
    });
    await openWorkspaceWithAgents(page, [beta, alpha]);
    await switchWorkspaceViaSidebar(workspace(second.workspaceId));
    await expect(agentTab(beta.id)).toHaveAttribute("aria-selected", "true");
    await clickNewTerminal(page);
    const terminalTab = page.locator('[data-testid^="workspace-tab-terminal_"]:visible');
    await expect(terminalTab).toHaveAttribute("aria-selected", "true");
    const terminalId = (await terminalTab.getAttribute("data-testid"))!.slice(
      "workspace-tab-terminal_".length,
    );
    await switchWorkspaceViaSidebar(workspace(first.workspaceId));
    await expect(agentTab(alpha.id)).toHaveAttribute("aria-selected", "true");

    await test.step("cancel a pending terminal replay when Settings opens", async () => {
      terminalIdToHold = terminalId;
      await page.keyboard.press("Alt+[");
      await expect.poll(() => releaseTerminalResponse !== undefined).toBe(true);
      await page.keyboard.press("Alt+]");
      await openGeneralSettings(page);
      releaseTerminalResponse?.();

      await page.keyboard.press("Alt+[");
      await expect(agentTab(alpha.id)).toHaveAttribute("aria-selected", "true");
    });

    await page.keyboard.press("Alt+[");
    await expect(terminalTab).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Alt+]");
    await expect(agentTab(alpha.id)).toHaveAttribute("aria-selected", "true");

    await test.step("preserve the terminal visit when a listing fails", async () => {
      terminalIdToHold = terminalId;
      await page.keyboard.press("Alt+[");
      await expect.poll(() => releaseTerminalResponse !== undefined).toBe(true);
      releaseTerminalResponse?.(true);
      await expect(agentTab(beta.id)).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Alt+]");
      await expect(terminalTab).toHaveAttribute("aria-selected", "true");
      await page.keyboard.press("Alt+]");
      await expect(agentTab(alpha.id)).toHaveAttribute("aria-selected", "true");
    });

    await second.client.killTerminal(terminalId);
    await expect
      .poll(async () => {
        const { terminals } = await second.client.listTerminals(second.repoPath, undefined, {
          workspaceId: second.workspaceId,
        });
        return terminals.map(({ id }) => id);
      })
      .not.toContain(terminalId);
    await page.keyboard.press("Alt+[");
    await expect(agentTab(beta.id)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Alt+]");
    await expect(agentTab(alpha.id)).toHaveAttribute("aria-selected", "true");
  } finally {
    await second.cleanup();
    await first.cleanup();
  }
});

test("replays an empty workspace with Explorer tabs", async ({ page }) => {
  const first = await seedWorkspace({ repoPrefix: "empty-history-first-" });
  const empty = await seedWorkspace({ repoPrefix: "empty-history-second-" });
  const workspace = (workspaceId: string) => ({ page, serverId: getServerId(), workspaceId });
  try {
    const agent = await createMockIdleAgent(first.client, {
      cwd: first.repoPath,
      workspaceId: first.workspaceId,
      title: "Alpha",
    });
    await openWorkspaceWithAgents(page, [agent]);
    const firstUrl = page.url();
    await switchWorkspaceViaSidebar(workspace(empty.workspaceId));
    const emptyUrl = page.url();
    await openFilesPanel(page);
    await switchWorkspaceViaSidebar(workspace(first.workspaceId));

    await page.keyboard.press("Alt+[");
    await expect(page).toHaveURL(emptyUrl);
    await page.keyboard.press("Alt+]");
    await expect(page).toHaveURL(firstUrl);

    const arrived = await createMockIdleAgent(empty.client, {
      cwd: empty.repoPath,
      workspaceId: empty.workspaceId,
      title: "Created while hidden",
    });
    await page.keyboard.press("Alt+[");
    await expect(page).toHaveURL(emptyUrl);
    await expect(
      page.getByTestId(`workspace-tab-agent_${arrived.id}`).filter({ visible: true }),
    ).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Alt+]");
    await expect(page).toHaveURL(firstUrl);
  } finally {
    await empty.cleanup();
    await first.cleanup();
  }
});
