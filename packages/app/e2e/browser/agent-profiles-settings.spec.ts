import { expect, test } from "../support/fixtures";
import { runCommandCenterItem } from "../support/helpers/command-center";
import {
  getOrInstallDaemonWebSocketGate,
  type ClientRequest,
} from "../support/helpers/daemon-websocket-gate";
import { addOfflineHostAndReload } from "../support/helpers/hosts";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { getServerId } from "../support/helpers/server-id";
import { selectSettingsHost } from "../support/helpers/settings";
import {
  agentProfileBackControl,
  agentProfileRow,
  answerDiscardQuestion,
  browserHistoryJumpWithConfirm,
  createAgentProfile,
  createAgentProfileFromEmptyState,
  duplicateOpenAgentProfileWithConfirm,
  editAgentProfile,
  expectAgentProfile,
  expectAgentProfileCount,
  expectAgentProfileForm,
  expectAgentProfileList,
  expectAgentProfileNameDraft,
  expectAgentProfileNotesDraft,
  expectAgentProfileOrder,
  expectAgentProfilePage,
  expectAgentProfileTagsGone,
  expectHostAgentProfiles,
  expectNewAgentProfilePage,
  expectNoAgentProfiles,
  fillAgentProfileName,
  fillAgentProfileNotes,
  gotoAgentProfilePage,
  leaveAgentProfilePage,
  mountedAgentProfileRows,
  moveAgentProfileUp,
  openAgentProfileEditor,
  openAgentProfileSettings,
  openCompactAgentProfileSettings,
  openCreateAgentProfileEditor,
  recordDiscardQuestions,
  refuseDiscardQuestions,
  removeAgentProfile,
  removeOpenAgentProfile,
  saveOpenAgentProfile,
  seedAgentProfiles,
  stageLegacyFavoritesForHostMigration,
  switchSettingsSectionWithConfirm,
  toggleAgentProfileCustomize,
  fillAgentProfileForm,
  writeHostAgentProfiles,
} from "../support/helpers/agent-profiles";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";

const MOCK_PROVIDER_LABEL = "Mock Load Test";

function refuseHostConfigWrites(request: ClientRequest) {
  return request.type === "set_daemon_config_request" ? "refuse" : null;
}

test.describe("Agent profiles settings", () => {
  test("legacy model favourites migrate into provider-and-model-only host profiles", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([]);
    const migratedProfile = {
      id: "legacy_favorite:mock:one-minute-stream",
      name: "One minute stream",
      provider: "mock",
      model: "one-minute-stream",
    };

    try {
      await stageLegacyFavoritesForHostMigration(page, [
        { provider: "mock", modelId: "one-minute-stream" },
      ]);

      await expectHostAgentProfiles([migratedProfile]);
      await openAgentProfileSettings(page);
      await expectAgentProfile(page, {
        name: migratedProfile.name,
        tags: [MOCK_PROVIDER_LABEL, "One minute stream"],
      });
    } finally {
      await seed.restore();
    }
  });

  test("host owner creates, edits, reorders and removes agent profiles", async ({ page }) => {
    // The journey owns the list, so it starts from an empty one whatever the
    // worker ran before, and hands it back untouched.
    const seed = await seedAgentProfiles([]);

    try {
      await test.step("the section starts empty", async () => {
        await openAgentProfileSettings(page);
        await expect(page.getByTestId("agent-profiles-description")).toHaveText(
          "Save agent settings that you can pick quickly and that agents can use to delegate work",
        );
        await expectNoAgentProfiles(page);
      });

      await test.step("create a profile on its page", async () => {
        await createAgentProfileFromEmptyState(page, {
          name: "UI work",
          provider: MOCK_PROVIDER_LABEL,
          model: "Ten second stream",
          thinking: "High",
          mode: "Approval test",
          systemPrompt: "Focus on layout, accessibility, and design tokens.",
          notes: "Use for UI work — components, layout and design tokens.",
        });
        await expectAgentProfile(page, {
          name: "UI work",
          tags: [
            MOCK_PROVIDER_LABEL,
            "Ten second stream",
            "Approval test",
            "High",
            "System prompt",
          ],
          notes: "Use for UI work — components, layout and design tokens.",
        });
      });

      await test.step("editing to a model without thinking levels drops the level", async () => {
        await editAgentProfile(page, "UI work", {
          model: "One minute stream",
          systemPrompt: "Keep replies concise.",
          notes: "Now for quick checks.",
        });
        await expectAgentProfile(page, {
          name: "UI work",
          tags: [MOCK_PROVIDER_LABEL, "One minute stream", "Approval test", "System prompt"],
          notes: "Now for quick checks.",
        });
        await expectAgentProfileTagsGone(page, {
          name: "UI work",
          tags: ["Ten second stream", "High"],
        });
      });

      await test.step("the edit form reopens on what was stored", async () => {
        await expectAgentProfileForm(page, "UI work", {
          provider: MOCK_PROVIDER_LABEL,
          model: "One minute stream",
          mode: "Approval test",
          systemPrompt: "Keep replies concise.",
          notes: "Now for quick checks.",
        });
      });

      await test.step("a second profile lands below the first", async () => {
        await createAgentProfile(page, {
          name: "Deep review",
          provider: MOCK_PROVIDER_LABEL,
          model: "Five minute stream",
        });
        await expectAgentProfileOrder(page, ["UI work", "Deep review"]);
      });

      await test.step("reorder puts the second profile on top", async () => {
        await moveAgentProfileUp(page, "Deep review");
        await expectAgentProfileOrder(page, ["Deep review", "UI work"]);
      });

      await test.step("removing a profile confirms by name", async () => {
        await removeAgentProfile(page, "UI work");
        await expectAgentProfileOrder(page, ["Deep review"]);
      });

      await test.step("removing the last profile returns the empty state", async () => {
        await removeAgentProfile(page, "Deep review");
        await expectNoAgentProfiles(page);
      });
    } finally {
      await seed.restore();
    }
  });

  test("each agent profile opens on its own page, with its own URL", async ({ page }) => {
    const legacy = {
      id: "legacy_favorite:mock:one-minute-stream",
      name: "One minute stream",
      provider: "mock",
      model: "one-minute-stream",
    };
    const review = {
      id: "agent_profile_e2e_page",
      name: "Deep review",
      provider: "mock",
      model: "five-minute-stream",
    };
    const seed = await seedAgentProfiles([legacy, review]);

    try {
      const gate = await getOrInstallDaemonWebSocketGate(page);
      await openAgentProfileSettings(page);

      await test.step("a row opens the profile's page", async () => {
        await openAgentProfileEditor(page, "Deep review");
        await expectAgentProfilePage(page, review);
      });

      await test.step("reload, Back and Forward land on the same profile", async () => {
        await page.reload();
        await expectAgentProfilePage(page, review);
        await page.goBack();
        await expectAgentProfileList(page);
        await page.goForward();
        await expectAgentProfilePage(page, review);
        await leaveAgentProfilePage(page);
        await expectAgentProfileList(page);
      });

      await test.step("a profile's URL opens its page", async () => {
        await gotoAgentProfilePage(page, legacy.id);
        await expectAgentProfilePage(page, legacy);
        await leaveAgentProfilePage(page);
        await expectAgentProfileList(page);
      });

      await test.step("a new profile has a page too, and saving it asks nothing", async () => {
        await openCreateAgentProfileEditor(page);
        await expectNewAgentProfilePage(page);
        await page.reload();
        await expectNewAgentProfilePage(page);
        const asked = refuseDiscardQuestions(page);
        await fillAgentProfileForm(page, {
          name: "UI work",
          provider: MOCK_PROVIDER_LABEL,
          model: "Ten second stream",
        });
        await saveOpenAgentProfile(page);
        await expectAgentProfileList(page);
        await expectAgentProfileOrder(page, ["One minute stream", "Deep review", "UI work"]);
        expect(asked()).toEqual([]);
      });

      await test.step("saving an edit returns to the list and asks nothing", async () => {
        const asked = refuseDiscardQuestions(page);
        await editAgentProfile(page, "Deep review", { name: "Deeper review" });
        await expectAgentProfileList(page);
        await expectAgentProfileOrder(page, ["One minute stream", "Deeper review", "UI work"]);
        expect(asked()).toEqual([]);
      });

      await test.step("removing from the page asks only about the removal", async () => {
        await openAgentProfileEditor(page, "UI work");
        await fillAgentProfileName(page, "Unsaved before removing");
        await removeOpenAgentProfile(page, "UI work");
        await expectAgentProfileList(page);
        await expect(agentProfileRow(page, "UI work")).toHaveCount(0);
      });

      await test.step("a save that lands behind Schedules leaves Schedules open", async () => {
        await openAgentProfileEditor(page, "Deeper review");
        await fillAgentProfileName(page, "Saved late");
        gate.holdNextClientRequest("set_daemon_config_request");
        await page.getByTestId("agent-profile-save-button").click();
        await gate.waitForHeldClientRequest();
        await runCommandCenterItem(page, "Schedules");
        await expect(page).toHaveURL(/\/schedules/, { timeout: 30_000 });
        gate.releaseHeldClientRequest();
        await expect(mountedAgentProfileRows(page, "Saved late")).not.toHaveCount(0);
        await expect(page).toHaveURL(/\/schedules/);
        await page.goBack();
        await expectAgentProfileList(page);
      });

      await test.step("saving a profile that was removed elsewhere keeps the draft", async () => {
        await openAgentProfileEditor(page, "Saved late");
        await fillAgentProfileName(page, "Draft of a removed profile");
        await expect(mountedAgentProfileRows(page, "Saved late")).not.toHaveCount(0);
        await writeHostAgentProfiles([legacy]);
        await expect(mountedAgentProfileRows(page, "Saved late")).toHaveCount(0);
        await page.getByTestId("agent-profile-save-button").click();
        await expect(page.getByTestId("agent-profile-submit-error")).toHaveText(
          "This profile no longer exists",
        );
        await expectAgentProfileNameDraft(page, "Draft of a removed profile");
        const leave = () => agentProfileBackControl(page).click();
        await answerDiscardQuestion(page, "accept", leave);
        await expectAgentProfileList(page);
      });

      await test.step("the URL of a profile that is gone says so and leads to the list", async () => {
        await gotoAgentProfilePage(page, "agent_profile_e2e_gone");
        await expect(page.getByText("This profile no longer exists")).toBeVisible({
          timeout: 30_000,
        });
        await agentProfileBackControl(page).click();
        await expectAgentProfileList(page);
      });
    } finally {
      await seed.restore();
    }
  });

  test("the profile page keeps draft text across resizes and collapsible toggles", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([
      {
        id: "agent_profile_e2e_remount",
        name: "Original profile",
        provider: "mock",
        model: "one-minute-stream",
        notes: "Original note",
      },
    ]);

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);

      await test.step("narrower and compact windows keep the edited name and save it", async () => {
        await openAgentProfileEditor(page, "Original profile");
        await fillAgentProfileName(page, "Draft rename");

        await page.setViewportSize({ width: 1000, height: 900 });
        await expectAgentProfileNameDraft(page, "Draft rename");

        await page.setViewportSize({ width: 390, height: 844 });
        await expectAgentProfileNameDraft(page, "Draft rename");

        await saveOpenAgentProfile(page);
        await expectAgentProfile(page, {
          name: "Draft rename",
          tags: [MOCK_PROVIDER_LABEL, "One minute stream"],
          notes: "Original note",
        });
      });

      await test.step("collapsing and reopening advanced settings keeps the draft note", async () => {
        await openCreateAgentProfileEditor(page);
        await toggleAgentProfileCustomize(page);
        await fillAgentProfileNotes(page, "Draft routing note");
        await toggleAgentProfileCustomize(page);
        await toggleAgentProfileCustomize(page);
        await expectAgentProfileNotesDraft(page, "Draft routing note");
      });
    } finally {
      await seed.restore();
    }
  });

  test("duplicating while editing asks before discarding unsaved changes", async ({ page }) => {
    const seed = await seedAgentProfiles([
      {
        id: "agent_profile_e2e_duplicate",
        name: "UI work",
        provider: "mock",
        model: "one-minute-stream",
      },
    ]);

    try {
      const gate = await getOrInstallDaemonWebSocketGate(page);
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);
      await openAgentProfileEditor(page, "UI work");
      await fillAgentProfileName(page, "Draft name");

      await test.step("a copy the host refuses leaves the draft, and leaving still asks", async () => {
        const asked = recordDiscardQuestions(page);
        const refused = gate.routeClientRequests(refuseHostConfigWrites, "Config is read-only");
        await duplicateOpenAgentProfileWithConfirm(page, "accept");
        await expect(page.getByText("Config is read-only")).toBeVisible({ timeout: 30_000 });
        refused.remove();
        await expectAgentProfileNameDraft(page, "Draft name");

        await switchSettingsSectionWithConfirm(page, "Tools & prompts", "dismiss");
        await expectAgentProfileNameDraft(page, "Draft name");
        expect(asked()).toHaveLength(2);
      });

      await test.step("dismissing the prompt keeps the draft", async () => {
        await duplicateOpenAgentProfileWithConfirm(page, "dismiss");
        await expectAgentProfileNameDraft(page, "Draft name");
      });

      await test.step("accepting the prompt creates and opens the copy, one Back from the list", async () => {
        await duplicateOpenAgentProfileWithConfirm(page, "accept");
        await expectAgentProfileNameDraft(page, "UI work (copy)");
        await page.goBack();
        await expectAgentProfileList(page);
        // Neither the refused nor the dismissed attempt left a copy behind.
        await expectAgentProfileOrder(page, ["UI work", "UI work (copy)"]);
        await expectAgentProfileCount(page, 2);
      });
    } finally {
      await seed.restore();
    }
  });

  test("leaving a profile page with edits asks once, whichever way you leave", async ({ page }) => {
    const profile = {
      id: "agent_profile_e2e_leave",
      name: "UI work",
      provider: "mock",
      model: "one-minute-stream",
    };
    const otherHost = "srv_e2e_agent_profiles_other";
    const seed = await seedAgentProfiles([profile]);

    try {
      await openAgentProfileSettings(page);
      // Added after the last full load: the next one would reseed the registry without it.
      await addOfflineHostAndReload(page, { serverId: otherHost, label: "Other host" });
      await openAgentProfileEditor(page, "UI work");
      const asked = recordDiscardQuestions(page);

      const keepsDraft = async (leave: () => Promise<unknown>) => {
        await fillAgentProfileName(page, "Unsaved edit");
        await answerDiscardQuestion(page, "dismiss", leave);
        await expectAgentProfilePage(page, { id: profile.id, name: "Unsaved edit" });
        await expectAgentProfileNameDraft(page, "Unsaved edit");
      };

      await test.step("the page's back control", async () => {
        const leave = () => agentProfileBackControl(page).click();
        await keepsDraft(leave);
        await answerDiscardQuestion(page, "accept", leave);
        await expectAgentProfileList(page);
        await openAgentProfileEditor(page, "UI work");
        await expectAgentProfileNameDraft(page, "UI work");
      });

      await test.step("another Settings section in the sidebar", async () => {
        const leave = () =>
          page.getByRole("button", { name: "Tools & prompts", exact: true }).click();
        await keepsDraft(leave);
        await answerDiscardQuestion(page, "accept", leave);
        await expect(
          page.getByTestId("settings-detail-header-title").filter({ visible: true }),
        ).toHaveText("Tools & prompts");
        await page.getByRole("button", { name: "Agent profiles", exact: true }).click();
        await openAgentProfileEditor(page, "UI work");
      });

      await test.step("browser Back", async () => {
        const leave = () => page.goBack();
        await keepsDraft(leave);
        await answerDiscardQuestion(page, "accept", leave);
        await expectAgentProfileList(page);
        await openAgentProfileEditor(page, "UI work");
      });

      await test.step("another host", async () => {
        const leave = () => selectSettingsHost(page, otherHost);
        await keepsDraft(leave);
        await answerDiscardQuestion(page, "accept", leave);
        await expectAppRoute(page, buildSettingsHostSectionRoute(otherHost, "agent-profiles"));
        await expect(page.getByTestId("agent-profile-page").filter({ visible: true })).toHaveCount(
          0,
        );
        await selectSettingsHost(page, getServerId());
        await expectAgentProfileList(page);
        await openAgentProfileEditor(page, "UI work");
      });

      // The Command Center opens a screen over Settings, so nothing is lost and nothing asks.
      await test.step("Command Center to Schedules and browser Back keeps the draft", async () => {
        await fillAgentProfileName(page, "Unsaved edit");
        const unexpected = refuseDiscardQuestions(page);
        await runCommandCenterItem(page, "Schedules");
        await expect(page).toHaveURL(/\/schedules/, { timeout: 30_000 });
        await page.goBack();
        await expectAgentProfilePage(page, { id: profile.id, name: "Unsaved edit" });
        await expectAgentProfileNameDraft(page, "Unsaved edit");
        expect(unexpected()).toEqual([]);
      });

      await test.step("back to the workspace", async () => {
        const leave = () =>
          page.getByTestId("settings-back-to-workspace").filter({ visible: true }).click();
        await keepsDraft(leave);
        await answerDiscardQuestion(page, "accept", leave);
        await expect(page).not.toHaveURL(/\/settings/, { timeout: 30_000 });
      });

      expect(asked()).toHaveLength(10);
    } finally {
      await seed.restore();
    }
  });

  test("canceling a multi-step Back jump keeps intervening browser history and confirming reaches the destination", async ({
    page,
  }) => {
    const seed = await seedAgentProfiles([
      {
        id: "agent_profile_e2e_multistep",
        name: "UI work",
        provider: "mock",
        model: "one-minute-stream",
      },
    ]);

    try {
      // Narrow viewport pushes Open project -> Settings -> Agent profiles -> profile onto history.
      await page.setViewportSize({ width: 390, height: 844 });
      await openCompactAgentProfileSettings(page);

      await openAgentProfileEditor(page, "UI work");
      await fillAgentProfileName(page, "Unsaved multi-step edit");
      const profileUrl = page.url();

      await test.step("canceling a three-step Back jump keeps the page, draft, and history", async () => {
        await browserHistoryJumpWithConfirm(page, -3, "dismiss");
        await expect(page).toHaveURL(profileUrl, { timeout: 15_000 });
        await expectAgentProfileNameDraft(page, "Unsaved multi-step edit");
      });

      await test.step("canceling a three-step Back jump after reload still restores the profile URL", async () => {
        await page.reload();
        await expectAgentProfileNameDraft(page, "UI work");
        await fillAgentProfileName(page, "Post-reload draft");

        await browserHistoryJumpWithConfirm(page, -3, "dismiss");
        await expect(page).toHaveURL(profileUrl, { timeout: 15_000 });
        await expectAgentProfileNameDraft(page, "Post-reload draft");
      });

      await test.step("confirming a three-step Back jump lands directly on the selected destination", async () => {
        await browserHistoryJumpWithConfirm(page, -3, "accept");
        await expect(page).toHaveURL(/\/new(?:\?|$)/, { timeout: 15_000 });
        await expect(page.getByTestId("agent-profile-page")).toHaveCount(0, { timeout: 30_000 });
      });

      await test.step("forward navigation confirms the intervening Settings entry survived", async () => {
        await page.goForward();
        await expect(page).toHaveURL(/\/settings(?:\?|$)/, { timeout: 15_000 });
      });
    } finally {
      await seed.restore();
    }
  });

  test("leaving an untouched provider-and-model-only profile asks nothing", async ({ page }) => {
    const seed = await seedAgentProfiles([
      {
        id: "legacy_favorite:mock:one-minute-stream",
        name: "One minute stream",
        provider: "mock",
        model: "one-minute-stream",
      },
    ]);

    let dialogTriggered = false;
    const onDialog = async (dialog: { dismiss: () => Promise<void> }) => {
      dialogTriggered = true;
      await dialog.dismiss();
    };
    page.on("dialog", onDialog);

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);
      await openAgentProfileEditor(page, "One minute stream");
      await leaveAgentProfilePage(page);
      await expectAgentProfileList(page);
      expect(dialogTriggered).toBe(false);
    } finally {
      page.off("dialog", onDialog);
      await seed.restore();
    }
  });
});
