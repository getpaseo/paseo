import { execFileSync } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { expect, metroTest as test } from "../support/fixtures";
import {
  addProjectFromSetup,
  continueSetup,
  defaultSystemPromptSwitch,
  expectSetupStep,
  expectSheetCoversSetupCard,
  finishSetup,
  goToSetupStep,
  hostGivesAgentsPaseoTools,
  hostSystemPrompts,
  hostToolGroups,
  openAppAsNewUser,
  openRelayPairingFromSetup,
  closeRelayPairing,
  emptyHome,
  loadingScreen,
  expectTailscaleSwitchDisabled,
  paseoToolsSwitch,
  pickTheme,
  projectSuggestion,
  projectSuggestionRow,
  readFirstLaunch,
  recordFirstLaunch,
  saveSystemPrompt,
  setupModal,
  setupPrimaryButton,
  setHostTools,
  setupSheet,
  showSetupAgainFromSettings,
  skipSetup,
  startSetupHost,
} from "../support/helpers/onboarding";
import {
  chooseCustomSkills,
  openSkillSelection,
  saveSkillSelection,
} from "../support/helpers/agent-skills";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  createCustomCommandButton,
  echoAgentCommand,
  fillCustomCommand,
  openCustomCommand,
} from "../support/helpers/custom-command";
import { openDuplicateProvider, submitDuplicate } from "../support/helpers/provider-instances";
import {
  chooseProviderAction,
  expectProviderActionEnabled,
} from "../support/helpers/provider-header";
import { enableRelayAndExpectOffer } from "../support/helpers/pair-device";
import { seedWorkspace } from "../support/helpers/seed-client";
import {
  installAcpCatalogProvider,
  closeAddProvider,
  openAddProvider,
  openProviderRegistry,
  openSettingsHostSection,
} from "../support/helpers/settings";
import { createTempDirectory, createTempGitRepo } from "../support/helpers/workspace";

// Midnight's muted foreground (#9a9db0), which the step description is drawn in.
const MIDNIGHT_MUTED_FOREGROUND = "rgb(154, 157, 176)";

test("a new user is walked through setup once", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const host = await startSetupHost("fresh");
  const repo = await createTempGitRepo("onboarding-folder-");

  try {
    await openAppAsNewUser(page, host);

    await test.step("setup opens on Appearance and a theme applies at once", async () => {
      await expectSetupStep(page, "Welcome to Paseo");
      await pickTheme(page, "Midnight");
      await expect(
        setupModal(page).getByText("Let's start by picking a look", { exact: true }),
      ).toHaveCSS("color", MIDNIGHT_MUTED_FOREGROUND);
      await page.screenshot({ path: testInfo.outputPath("1-appearance.png") });
    });

    await test.step("Providers shows the same provider list as Settings", async () => {
      await continueSetup(page);
      await expectSetupStep(page, "Your providers");
      await expect(setupModal(page).getByTestId("host-page-providers-card")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("2-providers.png") });
    });

    await test.step("a provider's detail and Add provider cover the setup card and lead back to it", async () => {
      await setupModal(page)
        .getByRole("button", { name: "Claude provider details", exact: true })
        .click();
      const detail = setupSheet(page, "provider-settings-sheet");
      await expectSheetCoversSetupCard(page, detail);
      await detail.getByRole("button", { name: "Back to providers", exact: true }).click();
      await expect(detail).toHaveCount(0);

      await openAddProvider(page, "list");
      const add = setupSheet(page, "add-provider-sheet");
      await expectSheetCoversSetupCard(page, add);
      await closeAddProvider(page);
      await expectSetupStep(page, "Your providers");
    });

    await test.step("a removed provider can be added back with Remove enabled", async () => {
      const detail = setupSheet(page, "provider-settings-sheet");
      await openProviderRegistry(page, "list");
      await installAcpCatalogProvider(page, "Junie");
      page.once("dialog", (dialog) => void dialog.accept());
      await chooseProviderAction(page, "Remove");
      await expect(detail).toHaveCount(0);

      await openProviderRegistry(page, "list");
      await installAcpCatalogProvider(page, "Junie");
      await expectProviderActionEnabled(page, "Remove");
      await detail.getByRole("button", { name: "Back to providers", exact: true }).click();
      await expect(detail).toHaveCount(0);
    });

    await test.step("a provider is duplicated from setup", async () => {
      const detail = setupSheet(page, "provider-settings-sheet");
      await openDuplicateProvider(page, "list");
      await expectSheetCoversSetupCard(page, setupSheet(page, "add-provider-sheet"));
      await submitDuplicate(page, { name: "Second" });
      await expect(detail.getByText("Second", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      await detail.getByRole("button", { name: "Back to providers", exact: true }).click();
      await expect(detail).toHaveCount(0);
    });

    await test.step("a custom command provider is added from setup", async () => {
      const detail = setupSheet(page, "provider-settings-sheet");
      await openCustomCommand(page, "list");
      await expectSheetCoversSetupCard(page, setupSheet(page, "add-provider-sheet"));
      await fillCustomCommand(page, {
        name: "Setup agent",
        command: echoAgentCommand(path.join(repo.path, "runs.log")).typed,
      });
      await createCustomCommandButton(page).click();
      await expect(detail.getByText("Setup agent", { exact: true }).first()).toBeVisible({
        timeout: 30_000,
      });
      await detail.getByRole("button", { name: "Back to providers", exact: true }).click();
      await expect(detail).toHaveCount(0);
    });

    await test.step("with no agent history, Add project opens the regular flow and the folder shows as added", async () => {
      await continueSetup(page);
      await expectSetupStep(page, "Add your projects");
      await expect(
        setupModal(page).getByText("No recent projects found", { exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      await addProjectFromSetup(page, repo.path);
      await expectSetupStep(page, "Add your projects");
      await expect(setupModal(page).getByText(repo.path, { exact: true })).toBeVisible();
      await expect(setupModal(page).getByText("Added", { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("3-projects.png") });
    });

    await test.step("Orchestration starts with its switches on", async () => {
      await continueSetup(page);
      await expectSetupStep(page, "Let agents use Paseo");
      await expect(paseoToolsSwitch(setupModal(page))).toBeChecked();
      await expect(defaultSystemPromptSwitch(setupModal(page))).toBeChecked();
      await expect(
        setupModal(page).getByRole("switch", { name: "Paseo skills", exact: true }),
      ).toBeChecked();
      await page.screenshot({ path: testInfo.outputPath("4-orchestration.png") });
    });

    await test.step("Skip setup closes it for good", async () => {
      await skipSetup(page);
      await page.reload();
      await expect(
        page.locator('[data-testid^="sidebar-project-row-"]').filter({
          hasText: path.basename(repo.path),
        }),
      ).toBeVisible({ timeout: 60_000 });
      await expect(setupModal(page)).toHaveCount(0);
    });
  } finally {
    await host.close();
    await repo.cleanup();
  }
});

test("a new user follows the OS between Light and pure black", async ({ page }, testInfo) => {
  const host = await startSetupHost("system-theme");

  try {
    await page.emulateMedia({ colorScheme: "dark" });
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");
    const shell = page.getByTestId("wide-shell");
    const systemTile = setupModal(page).getByRole("radio", { name: "System", exact: true });

    await expect(systemTile).toBeChecked();
    await expect(shell).toHaveCSS("background-color", "rgb(0, 0, 0)");
    await page.screenshot({ path: testInfo.outputPath("new-user-dark-os.png") });

    await page.emulateMedia({ colorScheme: "light" });
    await expect(shell).toHaveCSS("background-color", "rgb(255, 255, 255)");
    await page.screenshot({ path: testInfo.outputPath("new-user-light-os.png") });

    await page.emulateMedia({ colorScheme: "dark" });
    await page.reload();
    await expectSetupStep(page, "Welcome to Paseo");
    await expect(systemTile).toBeChecked();
    await expect(shell).toHaveCSS("background-color", "rgb(0, 0, 0)");
  } finally {
    await host.close();
  }
});

test("a new user goes from the loading screen straight into setup", async ({ page }) => {
  const host = await startSetupHost("first-launch");

  try {
    await recordFirstLaunch(page);
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");

    const launch = await readFirstLaunch(page);
    expect(launch.appBeforeSetup).toBe(false);
    expect(launch.setupOpacityOnArrival).toBeLessThan(1);
    await expect(setupModal(page)).toHaveCSS("opacity", "1");
  } finally {
    await host.close();
  }
});

test("with reduced motion, setup appears without fading in", async ({ page }) => {
  const host = await startSetupHost("reduced-motion");

  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await recordFirstLaunch(page);
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");

    expect((await readFirstLaunch(page)).setupOpacityOnArrival).toBe(1);
  } finally {
    await host.close();
  }
});

test("changing the theme keeps the setup window in place on every step", async ({ page }) => {
  const host = await startSetupHost("theme-change");

  try {
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");
    const setupWindow = await setupModal(page).elementHandle();

    for (const title of [
      "Welcome to Paseo",
      "Your providers",
      "Add your projects",
      "Let agents use Paseo",
      "Take your agents with you",
    ]) {
      if (title !== "Welcome to Paseo") await continueSetup(page);
      await expectSetupStep(page, title);
      const heading = setupModal(page).getByRole("heading", { name: title });
      const headingNode = await heading.elementHandle();
      const lightColor = await heading.evaluate((node) => getComputedStyle(node).color);
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(heading).not.toHaveCSS("color", lightColor);
      await page.emulateMedia({ colorScheme: "light" });
      await expect(heading).toHaveCSS("color", lightColor);
      expect(await setupWindow?.evaluate((node) => node.isConnected), title).toBe(true);
      expect(await headingNode?.evaluate((node) => node.isConnected), title).toBe(true);
    }

    await goToSetupStep(page, "Appearance");
    await pickTheme(page, "Midnight");
    await pickTheme(page, "Light");
    expect(await setupWindow?.evaluate((node) => node.isConnected)).toBe(true);
  } finally {
    await host.close();
  }
});

test("the loading screen stays up while the setup host loads its workspaces", async ({ page }) => {
  const host = await startSetupHost("slow-workspaces");
  const gate = await installDaemonWebSocketGate(page, { port: host.port });

  try {
    await recordFirstLaunch(page);
    gate.holdNextClientRequest("fetch_workspaces_request");
    await openAppAsNewUser(page, host);
    await gate.waitForHeldClientRequest();
    await expect(loadingScreen(page)).toBeVisible();
    await expect(emptyHome(page)).toHaveCount(0);

    gate.releaseHeldClientRequest();
    await expectSetupStep(page, "Welcome to Paseo");
    expect((await readFirstLaunch(page)).appBeforeSetup).toBe(false);
  } finally {
    await host.close();
  }
});

test("a setup host that never loads its workspaces still lands on the home", async ({ page }) => {
  const host = await startSetupHost("stuck-workspaces");
  const gate = await installDaemonWebSocketGate(page, { port: host.port });

  try {
    gate.holdNextClientRequest("fetch_workspaces_request");
    await openAppAsNewUser(page, host);
    await gate.waitForHeldClientRequest();
    await expect(emptyHome(page)).toBeVisible({ timeout: 15_000 });
    await expect(setupModal(page)).toHaveCount(0);

    // Setup still opens once the host answers.
    gate.releaseHeldClientRequest();
    await expectSetupStep(page, "Welcome to Paseo");
  } finally {
    await host.close();
  }
});

test("a setup host that drops while loading still lands on the home", async ({ page }) => {
  const host = await startSetupHost("dropped-workspaces");
  const gate = await installDaemonWebSocketGate(page, { port: host.port });

  try {
    gate.holdNextClientRequest("fetch_workspaces_request");
    await openAppAsNewUser(page, host);
    await gate.waitForHeldClientRequest();
    await gate.drop();
    await expect(emptyHome(page)).toBeVisible({ timeout: 15_000 });
    await expect(setupModal(page)).toHaveCount(0);
  } finally {
    await host.close();
  }
});

test("an unreachable setup host lands on the home without setup", async ({ page }) => {
  const host = await startSetupHost("unreachable");
  await host.close();

  await openAppAsNewUser(page, host);
  await expect(emptyHome(page)).toBeVisible({ timeout: 15_000 });
  await expect(setupModal(page)).toHaveCount(0);
});

test("setup suggests the repos the user already ran agents in", async ({ page }, testInfo) => {
  const repo = await createTempGitRepo("onboarding-history-");
  const repoName = path.basename(repo.path);
  const subdirectory = path.join(repo.path, "packages", "web");
  await mkdir(subdirectory, { recursive: true });
  const worktree = `${repo.path}-fix`;
  execFileSync("git", ["worktree", "add", "-b", "fix", worktree], { cwd: repo.path });
  const scratch = await createTempDirectory("onboarding-scratch-");
  const scratchName = path.basename(scratch.path);
  const host = await startSetupHost("history", {
    claudeSessionsIn: [repo.path, subdirectory, worktree, scratch.path, scratch.path, scratch.path],
    withBrokenProvider: true,
  });

  try {
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");
    await goToSetupStep(page, "Projects");
    await expectSetupStep(page, "Add your projects");

    await test.step("the repo, its subfolder and its worktree become one checked row", async () => {
      await expect(projectSuggestion(page, repoName)).toBeChecked({ timeout: 60_000 });
      await expect(projectSuggestion(page, scratchName)).toBeChecked();
      await expect(setupModal(page).getByTestId("project-suggestion")).toHaveCount(2);
    });

    await test.step("a provider that cannot read its history adds nothing and shows no error", async () => {
      await expect(setupModal(page).getByTestId("project-suggestions-skeleton")).toHaveCount(0, {
        timeout: 60_000,
      });
      await expect(setupModal(page).getByText(/Broken ACP/)).toHaveCount(0);
      await expect(setupModal(page).getByTestId("project-suggestion")).toHaveCount(2);
    });

    await test.step("the footer adds what is checked; the Add project flow is separate", async () => {
      await expect(setupPrimaryButton(page, "Add 2 projects")).toBeVisible();
      await expect(setupModal(page).getByRole("button", { name: "Continue" })).toHaveCount(0);
      await expect(
        setupModal(page).getByRole("button", { name: "Add project", exact: true }),
      ).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("8-project-suggestions.png") });
      await projectSuggestion(page, repoName).click();
      await projectSuggestion(page, scratchName).click();
      await expect(setupPrimaryButton(page, "Continue")).toBeVisible();
      await projectSuggestion(page, repoName).click();
      await projectSuggestion(page, scratchName).click();
    });

    await test.step("a folder that cannot be added keeps the user on the step", async () => {
      await scratch.cleanup();
      await setupPrimaryButton(page, "Add 2 projects").click();
      await expect(setupPrimaryButton(page, "Add 1 project")).toBeVisible({ timeout: 30_000 });
      await expectSetupStep(page, "Add your projects");
      await expect(projectSuggestion(page, scratchName)).toBeChecked();
      await expect(projectSuggestionRow(page, scratchName)).toContainText("Directory not found");
      await expect(projectSuggestion(page, repoName)).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("9-project-suggestion-failed.png") });
    });

    await test.step("with nothing checked, Continue moves on without adding", async () => {
      await projectSuggestion(page, scratchName).click();
      await setupPrimaryButton(page, "Continue").click();
      await expectSetupStep(page, "Let agents use Paseo");
      await expect(
        page.locator('[data-testid^="sidebar-project-row-"]').filter({ hasText: repoName }),
      ).toBeVisible({ timeout: 60_000 });
      await expect(
        page.locator('[data-testid^="sidebar-project-row-"]').filter({ hasText: scratchName }),
      ).toHaveCount(0);
    });
  } finally {
    await host.close();
    await rm(worktree, { recursive: true, force: true });
    await repo.cleanup();
    await scratch.cleanup();
  }
});

test("an existing user only sees setup when they ask for it", async ({ page }) => {
  const host = await startSetupHost("existing");
  const workspace = await seedWorkspace({ repoPrefix: "onboarding-existing-", port: host.port });

  try {
    await openAppAsNewUser(page, host);
    await expect(
      page.getByTestId(`sidebar-workspace-row-${host.serverId}:${workspace.workspaceId}`),
    ).toBeVisible({ timeout: 60_000 });
    await expect(setupModal(page)).toHaveCount(0);

    await showSetupAgainFromSettings(page);
    await expectSetupStep(page, "Welcome to Paseo");
    await expect(setupModal(page).getByRole("tab", { name: "Appearance" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  } finally {
    await workspace.cleanup();
    await host.close();
  }
});

test("setup choices carry over to Settings and the phone step pairs over relay", async ({
  page,
}, testInfo) => {
  const host = await startSetupHost("phone", { mutableRelay: { enabled: false } });

  try {
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");

    await test.step("Paseo tools and the default system prompt start on, and Continue turns them on", async () => {
      await goToSetupStep(page, "Orchestration");
      await expectSetupStep(page, "Let agents use Paseo");
      await expect(paseoToolsSwitch(setupModal(page))).toBeChecked();
      await expect(defaultSystemPromptSwitch(setupModal(page))).toBeChecked();
      // The switch is only a choice until Continue.
      expect(await hostSystemPrompts(host)).toEqual({
        defaultSystemPrompt: false,
        appendSystemPrompt: "",
      });
      await continueSetup(page);
      await expect
        .poll(() => hostSystemPrompts(host))
        .toEqual({ defaultSystemPrompt: true, appendSystemPrompt: "" });
    });

    await test.step("Phone shows a disabled Tailscale switch and pairs over relay", async () => {
      await expectSetupStep(page, "Take your agents with you");
      await page.screenshot({ path: testInfo.outputPath("5-phone.png") });
      await expectTailscaleSwitchDisabled(page);
      const pairing = await openRelayPairingFromSetup(page);
      await expect(pairing.getByText("Enable relay?", { exact: true })).toBeVisible();
      await enableRelayAndExpectOffer(page);
      await page.screenshot({ path: testInfo.outputPath("6-phone-qr.png") });
      await closeRelayPairing(pairing);
    });

    await test.step("Finish closes setup and Settings shows the same Paseo tools value", async () => {
      await finishSetup(page);
      await page.locator('[data-testid="sidebar-settings"]:visible').first().click();
      await openSettingsHostSection(page, host.serverId, "tools");
      await expect(paseoToolsSwitch(page)).toBeChecked();
      await expect(defaultSystemPromptSwitch(page)).toBeChecked();
      await page.screenshot({ path: testInfo.outputPath("7-settings-agents.png") });
    });

    await test.step("the default system prompt switches off and on beside the user's own", async () => {
      await saveSystemPrompt(page, "Keep replies short.");

      await defaultSystemPromptSwitch(page).click();
      await expect(defaultSystemPromptSwitch(page)).not.toBeChecked();
      expect(await hostSystemPrompts(host)).toEqual({
        defaultSystemPrompt: false,
        appendSystemPrompt: "Keep replies short.",
      });

      await defaultSystemPromptSwitch(page).click();
      await expect(defaultSystemPromptSwitch(page)).toBeChecked();
      expect(await hostSystemPrompts(host)).toEqual({
        defaultSystemPrompt: true,
        appendSystemPrompt: "Keep replies short.",
      });
    });
  } finally {
    await host.close();
  }
});

test("setup offers only Enable tools and keeps the host's tool groups", async ({ page }) => {
  const host = await startSetupHost("tool-groups");

  try {
    await setHostTools(host, { groups: { schedules: false, browser: true } });
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");
    await goToSetupStep(page, "Orchestration");
    await expectSetupStep(page, "Let agents use Paseo");
    await expect(paseoToolsSwitch(setupModal(page))).toBeChecked();
    // Setup offers only the main switch; tool groups live in Settings.
    await expect(
      setupModal(page).getByRole("switch", { name: "Browser", exact: true }),
    ).toHaveCount(0);
    await continueSetup(page);
    await expectSetupStep(page, "Take your agents with you");

    await expect.poll(() => hostGivesAgentsPaseoTools(host), { timeout: 30_000 }).toBe(true);
    expect(await hostToolGroups(host)).toMatchObject({ schedules: false, browser: true });
  } finally {
    await host.close();
  }
});

test("with no skills picked, skills read as off and Continue moves on", async ({ page }) => {
  const host = await startSetupHost("no-skills");

  try {
    await openAppAsNewUser(page, host);
    await expectSetupStep(page, "Welcome to Paseo");
    await goToSetupStep(page, "Orchestration");
    await expectSetupStep(page, "Let agents use Paseo");

    await openSkillSelection(page);
    await chooseCustomSkills(page, []);
    await saveSkillSelection(page);
    const skillsSwitch = setupModal(page).getByRole("switch", {
      name: "Paseo skills",
      exact: true,
    });
    await expect(skillsSwitch).not.toBeChecked();

    await continueSetup(page);
    await expectSetupStep(page, "Take your agents with you");
  } finally {
    await host.close();
  }
});

test("in the compact layout, Finish on Orchestration applies its switches", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const host = await startSetupHost("compact");
  const gate = await installDaemonWebSocketGate(page, { port: host.port });
  // The compact sheet is the only surface on screen, and Orchestration is its last step.
  const step = (title: string) =>
    expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible({
      timeout: 60_000,
    });
  const primary = (label: string) => page.getByRole("button", { name: label, exact: true });

  try {
    await setHostTools(host, { enabled: false });
    await openAppAsNewUser(page, host);
    await step("Welcome to Paseo");
    await primary("Continue").click();
    await step("Your providers");
    await primary("Continue").click();
    await step("Add your projects");
    await primary("Continue").click();

    // The host has tools off; the setup switch still starts on.
    expect(await hostGivesAgentsPaseoTools(host)).toBe(false);
    await step("Let agents use Paseo");
    await expect(paseoToolsSwitch(page)).toBeChecked();
    // Skills are not installed, so leaving them off has nothing to apply.
    const skillsSwitch = page.getByRole("switch", { name: "Paseo skills", exact: true });
    await skillsSwitch.click();
    await expect(skillsSwitch).not.toBeChecked();
    gate.holdNextClientRequest("set_daemon_config_request");
    await primary("Finish").click();

    // While the choices apply, none of them can change.
    await gate.waitForHeldClientRequest();
    await expect(paseoToolsSwitch(page)).toBeDisabled();
    await expect(skillsSwitch).toBeDisabled();
    gate.releaseHeldClientRequest();

    await expect.poll(() => hostGivesAgentsPaseoTools(host), { timeout: 30_000 }).toBe(true);
    await expect(page.getByRole("heading", { name: "Let agents use Paseo" })).toHaveCount(0);
  } finally {
    await host.close();
  }
});
