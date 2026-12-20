import path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { openAgentRoute } from "../support/helpers/mock-agent";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";

// This fixture catalog advertises Ultrafast on Sol; another model offers Fast only.
// The real daemon discovers both through the same Codex model/list boundary.
test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      providers: {
        codex: {
          enabled: true,
          command: [process.execPath, path.resolve("e2e/fixtures/catalog-codex.mjs")],
        },
        claude: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
        omp: { enabled: false },
      },
    },
  },
});

const ALL_SPEEDS = ["Normal", "Flex", "Fast", "Ultrafast"];
const VIEWPORTS = {
  desktop: { width: 1280, height: 850 },
  compact: { width: 390, height: 844 },
};

function speedTrigger(page: Page, label: string) {
  return page.getByRole("button", { name: `Speed: ${label}`, exact: true });
}

async function openSpeedMenu(page: Page) {
  await page.getByRole("button", { name: /^Speed: / }).click();
  return page.getByTestId("combobox-desktop-container");
}

/** Desktop picks a speed from a menu anchored to the toolbar trigger. */
async function selectDesktopSpeed(page: Page, label: string): Promise<void> {
  const menu = await openSpeedMenu(page);
  await menu.getByRole("option", { name: label, exact: true }).click();
  await expect(speedTrigger(page, label)).toHaveText("");
}

async function expectDesktopSpeedChoices(page: Page, choices: string[]): Promise<void> {
  const menu = await openSpeedMenu(page);
  await expect(menu.getByRole("option")).toHaveText(choices);
  await expect(menu).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
}

/** Compact folds Speed into the model sheet, which stays open between picks. */
async function selectCompactSpeed(section: Locator, label: string): Promise<void> {
  const pill = section.getByRole("button", { name: label, exact: true });
  await pill.click();
  await expect(pill).toHaveAttribute("aria-selected", "true");
}

async function openCodexAgent(page: Page, workspace: SeededWorkspace) {
  const agent = await workspace.client.createAgent({
    provider: "codex",
    cwd: workspace.repoPath,
    workspaceId: workspace.workspaceId,
    title: "Speed settings",
    model: "gpt-6.1-sol",
    modeId: "full-access",
    initialPrompt: "Get ready to work on this project.",
  });
  await openAgentRoute(page, { workspaceId: workspace.workspaceId, agentId: agent.id });
  return agent;
}

async function switchAgentModel(agentId: string, modelId: string): Promise<void> {
  const client = await connectDaemonClient<
    Pick<DaemonClient, "setAgentModel" | "close" | "connect">
  >({
    clientIdPrefix: "codex-speed-model",
  });
  try {
    await client.setAgentModel(agentId, modelId);
  } finally {
    await client.close();
  }
}

test("Codex catalog drives speed choices on desktop", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize(VIEWPORTS.desktop);
  const workspace = await seedWorkspace({ repoPrefix: "codex-speed-" });
  try {
    const agent = await openCodexAgent(page, workspace);
    await expect(speedTrigger(page, "Normal")).toHaveText("", { timeout: 30_000 });

    await selectDesktopSpeed(page, "Fast");
    await expectDesktopSpeedChoices(page, ALL_SPEEDS);
    await selectDesktopSpeed(page, "Ultrafast");
    await expectDesktopSpeedChoices(page, ALL_SPEEDS);
    await selectDesktopSpeed(page, "Flex");
    await selectDesktopSpeed(page, "Normal");

    await switchAgentModel(agent.id, "gpt-6-sol");
    await expectDesktopSpeedChoices(page, ["Normal", "Flex", "Fast"]);
  } finally {
    await workspace.cleanup();
  }
});

test("Codex catalog drives speed choices on compact", async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize(VIEWPORTS.compact);
  const workspace = await seedWorkspace({ repoPrefix: "codex-speed-" });
  try {
    await openCodexAgent(page, workspace);
    await page.getByRole("button", { name: /^Select model \(/ }).click({ timeout: 30_000 });
    const section = page.getByTestId("agent-feature-service_tier-section");
    await expect(section.getByRole("button")).toHaveText(ALL_SPEEDS, { timeout: 30_000 });

    for (const label of ["Fast", "Ultrafast", "Flex", "Normal"]) {
      await selectCompactSpeed(section, label);
    }
  } finally {
    await workspace.cleanup();
  }
});
