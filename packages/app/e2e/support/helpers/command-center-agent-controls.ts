import { expect, type Locator, type Page } from "@playwright/test";
import type { SeededWorkspace } from "./seed-client";
import {
  enterCommandCenterSublist,
  exitCommandCenterSublist,
  openCommandCenter,
} from "./command-center";
import { openAgentRoute, type MockAgentWorkspace } from "./mock-agent";

export type CommandCenterAgentSublist = "Switch model" | "Apply agent profile";

const SUBLIST_PLACEHOLDERS: Record<CommandCenterAgentSublist, string> = {
  "Switch model": "Search models...",
  "Apply agent profile": "Search profiles...",
};

export interface CommandCenterAgentControlChoice {
  sublist?: CommandCenterAgentSublist;
  query: string;
  choice: string;
}

/**
 * Focuses a seeded mock agent — which is what makes its model and mode contributions register —
 * opens the Command Center over it, and hands back the query input. Seeding stays in the test so
 * the workspace lifecycle is owned by the `try`/`finally` that cleans it up.
 */
export async function openCommandCenterForAgent(
  page: Page,
  workspace: Pick<MockAgentWorkspace, "workspaceId" | "agentId">,
): Promise<Locator> {
  await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: workspace.agentId });
  await expect(
    page.getByRole("button", { name: /^Select agent mode \(/ }).filter({ visible: true }),
  ).toBeVisible({ timeout: 30_000 });
  const panel = await openCommandCenter(page);
  return panel.getByTestId("command-center-input");
}

/**
 * Types a query that matches the agent's modes and waits until mode rows are listed.
 */
export async function searchAgentModeControls(page: Page, query: string): Promise<void> {
  const panel = page.getByTestId("command-center-panel");
  await panel.getByTestId("command-center-input").fill(query);
  await expect(panel.getByRole("button", { name: /^Mode › / }).first()).toBeVisible({
    timeout: 30_000,
  });
}

export async function chooseCommandCenterAgentControl(input: {
  page: Page;
  sublist?: CommandCenterAgentSublist;
  query: string;
  choice: string;
}): Promise<void> {
  const panel = input.page.getByTestId("command-center-panel");
  if (input.sublist) {
    await enterCommandCenterSublist(panel, input.sublist, SUBLIST_PLACEHOLDERS[input.sublist]);
  }
  await panel.getByRole("textbox").fill(input.query);
  const choice = panel.getByRole("button", { name: input.choice });
  await expect(choice).toBeVisible({ timeout: 30_000 });
  await choice.click();
}

export async function expectCommandCenterAgentControlSelected(input: {
  page: Page;
  sublist?: CommandCenterAgentSublist;
  query: string;
  choice: string;
}): Promise<void> {
  const panel = input.page.getByTestId("command-center-panel");
  if (input.sublist) {
    await enterCommandCenterSublist(panel, input.sublist, SUBLIST_PLACEHOLDERS[input.sublist]);
  }
  await panel.getByRole("textbox").fill(input.query);
  const choice = panel.getByRole("button", { name: input.choice });
  await expect(choice).toHaveRole("button");
  await expect(choice).toHaveAttribute("aria-pressed", "true");
  if (input.sublist) {
    await exitCommandCenterSublist(panel, input.sublist);
  }
}

export async function applyCommandCenterAgentControls(
  page: Page,
  choices: readonly CommandCenterAgentControlChoice[],
): Promise<void> {
  for (const choice of choices) {
    await openCommandCenter(page);
    await chooseCommandCenterAgentControl({ page, ...choice });
  }
}

export async function expectFocusedAgentControls(
  page: Page,
  choices: readonly CommandCenterAgentControlChoice[],
): Promise<void> {
  await openCommandCenter(page);
  for (const choice of choices) {
    await expectCommandCenterAgentControlSelected({ page, ...choice });
  }
}

export async function submitDraftAgent(page: Page, prompt: string): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message agent..." }).first();
  await expect(composer).toBeEditable({ timeout: 30_000 });
  await composer.fill(prompt);
  await composer.press("Enter");
  await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
}

export async function waitForDraftComposer(page: Page): Promise<void> {
  await expect(page.getByRole("textbox", { name: "Message agent..." }).first()).toBeEditable({
    timeout: 30_000,
  });
}

export async function expectWorkspaceAgentConfiguration(
  workspace: Pick<SeededWorkspace, "client" | "workspaceId">,
  expected: {
    id?: string;
    provider: string;
    model: string | null;
    modeId: string | null;
    profile?: { id: string; name: string; icon?: string; color?: string } | null;
  },
): Promise<void> {
  await expect
    .poll(
      async () => {
        const entries = (await workspace.client.fetchAgents({ scope: "active" })).entries;
        const agent = entries
          .map((entry) => entry.agent)
          .find(
            (candidate) =>
              candidate.workspaceId === workspace.workspaceId &&
              (expected.id === undefined || candidate.id === expected.id),
          );
        return agent
          ? {
              id: agent.id,
              provider: agent.provider,
              model: agent.model,
              modeId: agent.currentModeId,
              ...(expected.profile !== undefined ? { profile: agent.profile ?? null } : {}),
            }
          : null;
      },
      { timeout: 30_000 },
    )
    .toMatchObject(expected);
}
