import { expect, test } from "../support/fixtures";
import {
  applyProfileFromPicker,
  closeModelPicker,
  expectAgentProfileNameDraft,
  expectComposerDoesNotName,
  expectAgentProfilesEmptyPrompt,
  expectHostAgentProfiles,
  expectComposerMode,
  expectCreateProfileFromModelRow,
  expectComposerModel,
  expectModelRowProfileActionBesideRow,
  expectModalWritesLocked,
  expectModelRowSelected,
  expectOpenAgentProfileError,
  expectProfileReachableByScrolling,
  expectProfileSearchResult,
  expectPickerProfile,
  expectProfilesEditLink,
  fillAgentProfileName,
  holdHostConfigWrites,
  openEditProfileFromModelRow,
  openModelPicker,
  openAgentProfilesFromEmptyPrompt,
  pressSaveAgentProfile,
  removeAgentProfileElsewhere,
  removeOpenModalAgentProfileWithConfirm,
  searchModelPicker,
  seedAgentProfiles,
  selectModelRow,
} from "../support/helpers/agent-profiles";
import {
  chooseCommandCenterAgentControl,
  expectWorkspaceAgentConfiguration,
  openCommandCenterForAgent,
} from "../support/helpers/command-center-agent-controls";
import { openSettingsWithShortcut } from "../support/helpers/app";
import { clickSettingsBackToWorkspace } from "../support/helpers/settings";
import { expectComposerVisible } from "../support/helpers/composer";
import { getOrInstallDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

const PROFILE = {
  id: "agent_profile_e2e_ui_work",
  name: "UI work",
  icon: "🎨",
  provider: "mock",
  model: "one-minute-stream",
  modeId: "approval-test",
  notes: "Use for UI work.",
};

const PROFILE_SUMMARY = "Mock Load Test · One minute stream · Approval test";

// Isolate this suite to the sole mock provider so it tests single-provider picker
// behavior deterministically regardless of which CLIs are installed on the host.
test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      providers: {
        claude: { enabled: false },
        codex: { enabled: false },
        copilot: { enabled: false },
        opencode: { enabled: false },
        pi: { enabled: false },
        omp: { enabled: false },
        antigravity: { enabled: false },
        hoplite: { enabled: false },
      },
    },
  },
});

test.describe("Agent profiles in the model picker", () => {
  test("an empty host still exposes agent profile settings from the picker", async ({ page }) => {
    const seed = await seedAgentProfiles([]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-empty-",
      title: "Agent profiles empty",
    });

    try {
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await expectAgentProfilesEmptyPrompt(page);
      await openAgentProfilesFromEmptyPrompt(page);
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("applying a pinned profile materializes it into the composer and is then forgotten", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([PROFILE]);
    // With only the mock provider enabled on this host, the picker opens
    // directly into its models and shows its pinned profile.
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-picker-",
      title: "Agent profiles picker",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      await test.step("the agent starts on its seeded model and mode", async () => {
        await openAgentRoute(page, workspace);
        await expectComposerVisible(page);
        await expectComposerModel(page, "Ten second stream");
        await expectComposerMode(page, "Load test");
      });

      await test.step("the single-provider picker lists Profiles above the agent's models without a rail", async () => {
        await openModelPicker(page);
        await expect(page.getByTestId("model-search-input").first()).toBeFocused();
        await expect(page.getByTestId("model-picker-rail")).toHaveCount(0);
        await expectModelRowSelected(page, { provider: "mock", modelId: "ten-second-stream" });
        await expectPickerProfile(page, {
          name: PROFILE.name,
          summary: PROFILE_SUMMARY,
        });
        await expectProfilesEditLink(page);
      });

      await test.step("applying it writes its model and mode into the composer", async () => {
        await applyProfileFromPicker(page, PROFILE.name);
        await expectComposerModel(page, "One minute stream");
        await expectComposerMode(page, "Approval test");
        await expectWorkspaceAgentConfiguration(workspace, {
          id: workspace.agentId,
          provider: "mock",
          model: "one-minute-stream",
          modeId: "approval-test",
        });
      });

      await test.step("the composer names the model, never the profile", async () => {
        await expectComposerDoesNotName(page, PROFILE.name);
      });

      await test.step("reopening returns to the provider models with the new model checked", async () => {
        await openModelPicker(page);
        await expectModelRowSelected(page, { provider: "mock", modelId: "one-minute-stream" });
        await expectPickerProfile(page, {
          name: PROFILE.name,
          summary: PROFILE_SUMMARY,
        });
        await closeModelPicker(page);
      });
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("the compact drawer keeps a running agent's Profiles collapsed and its rows one height", async ({
    page,
  }, testInfo) => {
    const seed = await seedAgentProfiles([PROFILE]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-compact-running-",
      title: "Agent profiles compact running",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      await page.setViewportSize({ width: 390, height: 800 });
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await page.getByTestId("combined-model-selector").filter({ visible: true }).first().click();
      await expect(page.getByTestId("agent-controls-profiles")).toBeVisible();
      await expect(page.getByTestId("agent-controls-profiles-list")).toHaveCount(0);

      // Settings rows (Model, switches) sit in the same list as the Profiles header and mode rows.
      const sheet = page.getByTestId("agent-controls-settings-list");
      const rows = [
        sheet.getByTestId("agent-controls-profiles"),
        sheet.getByTestId("agent-controls-model"),
        sheet.locator('[data-testid^="mode-option-"]').first(),
      ];
      const heights = [];
      for (const row of rows) {
        await expect(row).toBeVisible();
        heights.push(Math.round((await row.boundingBox())!.height));
      }
      await page.screenshot({ path: testInfo.outputPath("compact-agent-settings.png") });
      expect(new Set(heights).size, `row heights ${heights.join(", ")}`).toBe(1);
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("a model row and its create-profile action are separate buttons", async ({ page }) => {
    const seed = await seedAgentProfiles([]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-row-action-",
      title: "Agent profiles row action",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      const oneMinute = {
        provider: "mock",
        modelId: "one-minute-stream",
        modelLabel: "One minute stream",
      };
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await expectModelRowProfileActionBesideRow(page, oneMinute);
      await expectCreateProfileFromModelRow(page, oneMinute);
      await expectComposerModel(page, oneMinute.modelLabel);
      await openModelPicker(page);
      await selectModelRow(page, { provider: "mock", modelId: "ten-second-stream" });
      await expectComposerModel(page, "Ten second stream");
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("a profile is found by searching the model picker or the command center", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([PROFILE]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-search-",
      title: "Agent profiles search",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      await test.step("searching its name in the model picker lists only the profile", async () => {
        await openAgentRoute(page, workspace);
        await expectComposerVisible(page);
        await openModelPicker(page);
        await searchModelPicker(page, "ui work");
        await expectProfileSearchResult(page, { name: PROFILE.name });
      });

      await test.step("searching its model lists the profile above the model", async () => {
        await searchModelPicker(page, "one minute");
        await expectProfileSearchResult(page, {
          name: PROFILE.name,
          model: { provider: "mock", modelId: "one-minute-stream" },
        });
        await closeModelPicker(page);
      });

      await test.step("choosing it from the command center applies it", async () => {
        await openCommandCenterForAgent(page, workspace);
        await chooseCommandCenterAgentControl({
          page,
          sublist: "Apply agent profile",
          query: "ui work",
          choice: PROFILE.name,
        });
        await expectComposerModel(page, "One minute stream");
        await expectComposerMode(page, "Approval test");
        await expectWorkspaceAgentConfiguration(workspace, {
          id: workspace.agentId,
          provider: "mock",
          model: "one-minute-stream",
          modeId: "approval-test",
        });
      });
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("profile-only search results scroll inside the picker", async ({ page }) => {
    const profiles = Array.from({ length: 12 }, (_, index) => ({
      id: `agent_profile_e2e_release_${index + 1}`,
      name: `Release review ${String(index + 1).padStart(2, "0")}`,
      provider: "mock",
      model: "one-minute-stream",
    }));
    const seed = await seedAgentProfiles(profiles);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-search-scroll-",
      title: "Agent profiles search scroll",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await searchModelPicker(page, "release review");
      await expectProfileSearchResult(page, { name: "Release review 01" });
      await expectProfileReachableByScrolling(page, "Release review 12");
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("the composer profile editor reopens after visiting Settings", async ({ page }) => {
    const seed = await seedAgentProfiles([PROFILE]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-settings-return-",
      title: "Agent profiles Settings return",
      model: "ten-second-stream",
      modeId: "load-test",
    });
    const model = { provider: PROFILE.provider, modelId: PROFILE.model };

    try {
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await openEditProfileFromModelRow(page, model);

      await openSettingsWithShortcut(page);
      await clickSettingsBackToWorkspace(page);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await openEditProfileFromModelRow(page, model);
      await expectAgentProfileNameDraft(page, PROFILE.name);
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("the composer profile editor keeps a draft whose profile was removed elsewhere", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([PROFILE]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-removed-elsewhere-",
      title: "Agent profiles removed elsewhere",
      model: "ten-second-stream",
      modeId: "load-test",
    });
    const modal = page.getByTestId("agent-profile-edit-modal");

    try {
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await openEditProfileFromModelRow(page, { provider: "mock", modelId: PROFILE.model });
      await fillAgentProfileName(page, "Draft name");
      await removeAgentProfileElsewhere(PROFILE.id);
      // The title arrives on the same connection after the profiles, so both are on screen.
      await workspace.client.setWorkspaceTitle(workspace.workspaceId, "Profile removed");
      await expect(page.getByTestId("workspace-header-title").filter({ visible: true })).toHaveText(
        "Profile removed",
      );

      await test.step("Save says the profile is gone and writes nothing", async () => {
        await pressSaveAgentProfile(page);
        await expectOpenAgentProfileError(page, "This profile no longer exists");
        await expectAgentProfileNameDraft(page, "Draft name");
        await expectHostAgentProfiles([]);
      });

      await test.step("Remove closes the editor with nothing to report", async () => {
        await removeOpenModalAgentProfileWithConfirm(page, "accept");
        await expect(modal).toHaveCount(0);
        await expect(page.getByTestId("app-toast-message")).toHaveCount(0);
      });
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("the composer profile editor offers no second write while Remove is running", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([PROFILE]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-remove-lock-",
      title: "Agent profiles remove lock",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      const gate = await getOrInstallDaemonWebSocketGate(page);
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await openEditProfileFromModelRow(page, { provider: "mock", modelId: PROFILE.model });

      const held = holdHostConfigWrites(gate);
      await removeOpenModalAgentProfileWithConfirm(page, "accept");
      await held.waitForHeldRequest();
      await expectModalWritesLocked(page);
      held.remove();
      held.release();
      await expect(page.getByTestId("agent-profile-edit-modal")).toHaveCount(0);
      await expectHostAgentProfiles([]);
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("canceling Remove in the composer profile editor keeps the editor and draft open", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([PROFILE]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-remove-cancel-",
      title: "Agent profiles remove cancel",
      model: "ten-second-stream",
      modeId: "load-test",
    });

    try {
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openModelPicker(page);
      await openEditProfileFromModelRow(page, {
        provider: "mock",
        modelId: "one-minute-stream",
      });
      await fillAgentProfileName(page, "Draft name");

      await test.step("canceling Remove keeps the modal and draft intact", async () => {
        await removeOpenModalAgentProfileWithConfirm(page, "dismiss");
        await expect(page.getByTestId("agent-profile-edit-modal")).toBeVisible();
        await expectAgentProfileNameDraft(page, "Draft name");
      });

      await test.step("confirming Remove deletes the profile and closes the modal", async () => {
        await removeOpenModalAgentProfileWithConfirm(page, "accept");
        await expect(page.getByTestId("agent-profile-edit-modal")).toHaveCount(0, {
          timeout: 30_000,
        });
        await expectHostAgentProfiles([]);
      });
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });
});
