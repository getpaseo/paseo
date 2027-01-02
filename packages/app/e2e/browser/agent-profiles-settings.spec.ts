import { buildAgentProfileSettingsRoute, buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { expect, test } from "../support/fixtures";
import {
  getOrInstallDaemonWebSocketGate,
  type ClientRequest,
} from "../support/helpers/daemon-websocket-gate";
import {
  agentProfileAddButton,
  agentProfileDragHandle,
  agentProfileList,
  agentProfilePage,
  agentProfilePagePath,
  agentProfileRow,
  agentProfileSearchInput,
  backToWorkspaceWithConfirm,
  browserBackWithConfirm,
  browserHistoryJumpWithConfirm,
  closeModelPicker,
  createAgentProfile,
  createAgentProfileFromEmptyState,
  dragAgentProfileAbove,
  duplicateAgentProfileFromRow,
  duplicateAgentProfileFromRowWithConfirm,
  duplicateOpenAgentProfile,
  duplicateOpenAgentProfileWithConfirm,
  editAgentProfile,
  expectAgentProfile,
  expectAgentProfileBesideList,
  expectAgentProfileForm,
  expectAgentProfileList,
  expectAgentProfileListHeader,
  expectAgentProfileListStrip,
  expectAgentProfileNameDraft,
  expectAgentProfileNotesDraft,
  expectAgentProfileOrder,
  expectAgentProfilePageAlone,
  expectAgentProfileTagsGone,
  expectHostAgentProfiles,
  expectNoAgentProfiles,
  expectOpenAgentProfileError,
  expectPageWritesLocked,
  expectPageWritesOpen,
  expectPickerProfile,
  expectRemoveToAskAbout,
  fillAgentProfileName,
  fillAgentProfileNotes,
  holdHostConfigWrites,
  leaveSettingsForWorkspace,
  moveAgentProfileUp,
  openAgentProfileEditor,
  openAgentProfileRowWithConfirm,
  openAgentProfileSettings,
  openAgentProfileSettingsFromWorkspace,
  openCompactAgentProfileSettings,
  openCreateAgentProfileEditor,
  openModelPicker,
  openNewAgentProfileWithConfirm,
  pressAgentProfileBack,
  pressAgentProfileBackWithConfirm,
  pressSaveAgentProfile,
  recordDiscardQuestions,
  removeAgentProfile,
  removeAgentProfileElsewhere,
  removeOpenAgentProfileWithConfirm,
  renameAgentProfileElsewhere,
  saveOpenAgentProfile,
  seedAgentProfiles,
  selectedAgentProfileRows,
  stageLegacyFavoritesForHostMigration,
  switchSettingsHostWithConfirm,
  switchSettingsSectionWithConfirm,
  toggleAgentProfileCustomize,
} from "../support/helpers/agent-profiles";
import { expectComposerVisible } from "../support/helpers/composer";
import { addOfflineHostAndReload } from "../support/helpers/hosts";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { expectAppRoute } from "../support/helpers/route-assertions";

const MOCK_PROVIDER_LABEL = "Mock Load Test";
const PROFILE_GONE = "This profile no longer exists";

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
        await expect(
          page.getByTestId("agent-profiles-description").filter({ visible: true }),
        ).toHaveText(
          "Save agent settings that you can pick quickly and that agents can use to delegate work",
        );
        await expectNoAgentProfiles(page);
      });

      await test.step("create a profile from the empty state", async () => {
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

      await test.step("Escape cancels keyboard reorder while keeping desktop Settings open, and keyboard and drag reorder update the list", async () => {
        const handle = agentProfileDragHandle(page, "Deep review");
        await handle.focus();
        await expect(handle).toBeFocused();
        await page.keyboard.press("Space");
        await expect(handle).toHaveAttribute("aria-pressed", "true");
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Escape");
        await expect(handle).not.toHaveAttribute("aria-pressed", "true");
        await expect(agentProfileList(page).getByTestId("agent-profiles-card")).toBeVisible();
        await expectAgentProfileOrder(page, ["UI work", "Deep review"]);

        await page.keyboard.press("Space");
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Enter");
        await expectAgentProfileOrder(page, ["Deep review", "UI work"]);

        await dragAgentProfileAbove(page, "UI work", "Deep review");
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

  test("a profile opens on its own page by click, reload, typed URL, Back and Forward", async ({
    page,
  }) => {
    test.slow();
    // Favourites migration stores ids like this one: the `%2F` is part of the id.
    const profile = {
      id: "legacy_favorite:pi:anthropic%2Fopus-5.5",
      name: "Opus through Pi",
      provider: "mock",
      model: "one-minute-stream",
    };
    const seed = await seedAgentProfiles([profile]);

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);

      await test.step("a row click opens the page, and reload keeps it", async () => {
        await openAgentProfileEditor(page, profile.name);
        await expectAgentProfileNameDraft(page, profile.name);
        await expect(page).toHaveURL(/\/agent-profiles\/[^/]*anthropic%252Fopus-5\.5$/);
        await page.reload();
        await expectAgentProfileNameDraft(page, profile.name);
      });

      await test.step("browser Back and Forward move between the list and the page", async () => {
        await openAgentProfileSettings(page);
        await openAgentProfileEditor(page, profile.name);
        await page.goBack();
        await expectAgentProfileList(page);
        await page.goForward();
        await expectAgentProfileNameDraft(page, profile.name);
      });

      await test.step("a typed URL opens the page, and its header goes to the list", async () => {
        await page.goto(agentProfilePagePath(profile.id));
        await expectAgentProfileNameDraft(page, profile.name);
        await pressAgentProfileBack(page);
        await expectAgentProfileList(page);
      });

      await test.step("New profile has a URL that survives a reload", async () => {
        await openCreateAgentProfileEditor(page);
        await expectAppRoute(page, agentProfilePagePath(null));
        await page.reload();
        await expect(agentProfilePage(page).getByTestId("agent-profile-title")).toHaveText(
          "Add agent profile",
          { timeout: 30_000 },
        );
      });

      await test.step("a profile that does not exist says so under a way back", async () => {
        await page.goto(agentProfilePagePath("no_such_profile"));
        await expect(agentProfilePage(page)).toContainText(PROFILE_GONE, { timeout: 30_000 });
        await pressAgentProfileBack(page);
        await expectAgentProfileList(page);
      });

      await test.step("a host that is not found has a header and a way back", async () => {
        await page.goto(buildAgentProfileSettingsRoute("no_such_host", profile.id));
        await expect(agentProfilePage(page)).toContainText("Host not found", { timeout: 30_000 });
        await pressAgentProfileBack(page);
        await expect(agentProfilePage(page)).toHaveCount(0);
      });
    } finally {
      await seed.restore();
    }
  });

  test("a stored profile whose ID is new opens its own page, not the create page", async ({
    page,
  }) => {
    test.slow();
    // Config can be written by hand, so a stored ID can spell anything.
    const profile = { id: "new", name: "Named new", provider: "mock", model: "one-minute-stream" };
    const seed = await seedAgentProfiles([profile]);

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);

      await test.step("a row click opens the stored profile", async () => {
        await openAgentProfileEditor(page, profile.name);
        await expectAgentProfileNameDraft(page, profile.name);
      });

      await test.step("reload keeps it", async () => {
        await page.reload();
        await expectAgentProfileNameDraft(page, profile.name);
      });

      await test.step("its typed URL opens it", async () => {
        await page.goto(agentProfilePagePath(profile.id));
        await expectAgentProfileNameDraft(page, profile.name);
      });

      await test.step("New profile is still a page of its own", async () => {
        await pressAgentProfileBack(page);
        await expectAgentProfileList(page);
        await openCreateAgentProfileEditor(page);
        await expectAgentProfileNameDraft(page, "");
        await expectAppRoute(page, agentProfilePagePath(null));
      });
    } finally {
      await seed.restore();
    }
  });

  test("clicking a listed profile with a blank ID throws nothing", async ({ page }) => {
    // The app never writes a blank ID, but the config accepts one and the list shows it.
    const base = { provider: "mock", model: "one-minute-stream" };
    const seed = await seedAgentProfiles([
      { ...base, id: "", name: "Empty ID" },
      { ...base, id: "   ", name: "Spaces ID" },
    ]);
    const uncaught: string[] = [];
    page.on("pageerror", (error) => uncaught.push(error.message));

    try {
      await openAgentProfileSettings(page);

      await test.step("an empty ID has no URL of its own, so the list stays", async () => {
        await agentProfileRow(page, "Empty ID").click();
        await expectAgentProfileList(page);
        expect(uncaught).toEqual([]);
      });

      await test.step("a whitespace-only ID opens its own page", async () => {
        await openAgentProfileEditor(page, "Spaces ID");
        await expectAgentProfileNameDraft(page, "Spaces ID");
        expect(uncaught).toEqual([]);
      });
    } finally {
      await seed.restore();
    }
  });

  test("the profile form keeps its draft across window widths and collapsed settings", async ({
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

      await test.step("narrower and wider windows keep the edited name and save it", async () => {
        await expectAgentProfileListHeader(page);
        await openAgentProfileEditor(page, "Original profile");
        await expectAgentProfileListStrip(page);
        await fillAgentProfileName(page, "Draft rename");

        await page.setViewportSize({ width: 1000, height: 900 });
        await expectAgentProfilePageAlone(page, {
          id: "agent_profile_e2e_remount",
          name: "Original profile",
        });
        await expectAgentProfileNameDraft(page, "Draft rename");

        await page.setViewportSize({ width: 1440, height: 900 });
        await expectAgentProfileBesideList(page, {
          id: "agent_profile_e2e_remount",
          name: "Original profile",
        });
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

  test("duplicating asks before discarding edits and pushes the copy's page", async ({ page }) => {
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
        await expectOpenAgentProfileError(page, "Config is read-only");
        refused.remove();
        await expectAgentProfileNameDraft(page, "Draft name");

        await switchSettingsSectionWithConfirm(page, "Tools & prompts", "dismiss");
        await expectAgentProfileNameDraft(page, "Draft name");
        expect(asked()).toHaveLength(2);
      });

      await test.step("dismissing the question keeps the draft and creates nothing", async () => {
        await duplicateOpenAgentProfileWithConfirm(page, "dismiss");
        await expectAgentProfileNameDraft(page, "Draft name");
      });

      await test.step("accepting it opens the copy beside the list and replaces the history step", async () => {
        await duplicateOpenAgentProfileWithConfirm(page, "accept");
        await expectAgentProfileNameDraft(page, "UI work (copy)");
        await expectAgentProfileOrder(page, ["UI work", "UI work (copy)"]);
        await expect(selectedAgentProfileRows(page)).toHaveAccessibleName(/^UI work \(copy\),/);
        // Switching beside the list replaces the history step, so Back closes back to the list.
        await page.goBack();
        await expectAgentProfileList(page);
        // Reopening the original confirms the discarded draft did not survive.
        await openAgentProfileEditor(page, "UI work");
        await expectAgentProfileNameDraft(page, "UI work");
        await pressAgentProfileBack(page);
        await expectAgentProfileList(page);
      });

      await test.step("a narrow window pushes the copy too", async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await openAgentProfileEditor(page, "UI work (copy)");
        const originalUrl = page.url();
        await duplicateOpenAgentProfile(page);
        await expectAgentProfileNameDraft(page, "UI work (copy) (copy)");
        await page.goBack();
        await expect(page).toHaveURL(originalUrl);
        await expectAgentProfileNameDraft(page, "UI work (copy)");
      });
    } finally {
      await seed.restore();
    }
  });

  test("every way of leaving a profile page with edits asks first", async ({ page }) => {
    test.slow();
    const seed = await seedAgentProfiles([
      {
        id: "agent_profile_e2e_leave",
        name: "UI work",
        provider: "mock",
        model: "one-minute-stream",
      },
      {
        id: "agent_profile_e2e_leave_other",
        name: "Deep review",
        provider: "mock",
        model: "five-minute-stream",
      },
    ]);
    const otherHost = { serverId: "agent-profiles-other-host", label: "Other host" };

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);
      await addOfflineHostAndReload(page, otherHost);
      await openAgentProfileEditor(page, "UI work");
      const pageUrl = page.url();

      const expectDraftKept = async (draft: string) => {
        await expect(page).toHaveURL(pageUrl);
        await expectAgentProfileNameDraft(page, draft);
      };

      await test.step("the open row asks nothing, while another profile and New profile ask once", async () => {
        await fillAgentProfileName(page, "Split draft");
        const asked = recordDiscardQuestions(page);
        await agentProfileRow(page, "UI work").click();
        expect(asked()).toEqual([]);

        await openAgentProfileRowWithConfirm(page, "Deep review", "dismiss");
        await expectDraftKept("Split draft");

        await openNewAgentProfileWithConfirm(page, "dismiss");
        await expectDraftKept("Split draft");

        await backToWorkspaceWithConfirm(page, "dismiss");
        await expectDraftKept("Split draft");

        await openAgentProfileRowWithConfirm(page, "Deep review", "accept");
        await expectAgentProfileNameDraft(page, "Deep review");

        await fillAgentProfileName(page, "Before new profile");
        await openNewAgentProfileWithConfirm(page, "accept");
        await expectAppRoute(page, agentProfilePagePath(null));
        await expectAgentProfileNameDraft(page, "");

        await fillAgentProfileName(page, "Unsaved new profile");
        const askedNew = recordDiscardQuestions(page);
        await agentProfileAddButton(page).click();
        expect(askedNew()).toEqual([]);

        await openAgentProfileRowWithConfirm(page, "UI work", "dismiss");
        await expectAgentProfileNameDraft(page, "Unsaved new profile");
        await openAgentProfileRowWithConfirm(page, "UI work", "accept");
        await expectAgentProfileNameDraft(page, "UI work");
      });

      await test.step("the header's close button", async () => {
        await fillAgentProfileName(page, "Header draft");
        await pressAgentProfileBackWithConfirm(page, "dismiss");
        await expectDraftKept("Header draft");
        await pressAgentProfileBackWithConfirm(page, "accept");
        await expectAgentProfileList(page);
      });

      await test.step("browser Back", async () => {
        await openAgentProfileEditor(page, "UI work");
        await expectAgentProfileNameDraft(page, "UI work");
        await fillAgentProfileName(page, "Browser draft");
        await browserBackWithConfirm(page, "dismiss");
        await expectDraftKept("Browser draft");
        await browserBackWithConfirm(page, "accept");
        await expectAgentProfileList(page);
      });

      await test.step("its own section in the sidebar", async () => {
        await openAgentProfileEditor(page, "UI work");
        await fillAgentProfileName(page, "Section draft");
        await switchSettingsSectionWithConfirm(page, "Agent profiles", "dismiss");
        await expectDraftKept("Section draft");
        await switchSettingsSectionWithConfirm(page, "Agent profiles", "accept");
        await expectAgentProfileList(page);
      });

      await test.step("another Settings section", async () => {
        await openAgentProfileEditor(page, "UI work");
        await fillAgentProfileName(page, "Sidebar draft");
        await switchSettingsSectionWithConfirm(page, "Tools & prompts", "dismiss");
        await expectDraftKept("Sidebar draft");
        await switchSettingsSectionWithConfirm(page, "Tools & prompts", "accept");
        await expect(agentProfilePage(page)).toHaveCount(0);
        await expect(
          page.getByTestId("settings-detail-header-title").filter({ visible: true }),
        ).toHaveText("Tools & prompts");
      });

      await test.step("another profile's page, reached through history on a narrow window", async () => {
        await page.setViewportSize({ width: 1024, height: 900 });
        await page.getByRole("button", { name: "Agent profiles", exact: true }).click();
        await expectAgentProfileList(page);
        await openAgentProfileEditor(page, "UI work");
        const originalUrl = page.url();
        await duplicateOpenAgentProfile(page);
        await expectAgentProfileNameDraft(page, "UI work (copy)");
        const copyUrl = page.url();

        await fillAgentProfileName(page, "Copy draft");
        await browserBackWithConfirm(page, "dismiss");
        await expect(page).toHaveURL(copyUrl);
        await expectAgentProfileNameDraft(page, "Copy draft");
        await browserBackWithConfirm(page, "accept");
        await expect(page).toHaveURL(originalUrl);
        await expectAgentProfileNameDraft(page, "UI work");
      });

      await test.step("another host", async () => {
        await page.setViewportSize({ width: 1680, height: 900 });
        const originalUrl = page.url();
        await fillAgentProfileName(page, "Host draft");
        await switchSettingsHostWithConfirm(page, otherHost.serverId, "dismiss");
        await expect(page).toHaveURL(originalUrl);
        await expectAgentProfileNameDraft(page, "Host draft");
        await switchSettingsHostWithConfirm(page, otherHost.serverId, "accept");
        await expectAppRoute(page, buildSettingsHostSectionRoute(otherHost.serverId, "connection"));
        await expect(agentProfilePage(page)).toHaveCount(0);
      });
    } finally {
      await seed.restore();
    }
  });

  test("split list search and row actions work beside an open profile", async ({ page }) => {
    const first = {
      id: "agent_profile_e2e_split_1",
      name: "UI work",
      provider: "mock",
      model: "one-minute-stream",
    };
    const second = {
      id: "agent_profile_e2e_split_2",
      name: "Deep review",
      provider: "mock",
      model: "five-minute-stream",
    };
    const seed = await seedAgentProfiles([first, second]);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "agent-profiles-split-",
      title: "Agent profiles split",
    });

    try {
      const gate = await getOrInstallDaemonWebSocketGate(page);
      await page.setViewportSize({ width: 1440, height: 900 });
      await openAgentRoute(page, workspace);
      await expectComposerVisible(page);
      await openAgentProfileSettingsFromWorkspace(page);

      await test.step("Escape cancels keyboard reorder while keeping desktop Settings open, and a second Escape returns to the workspace", async () => {
        const handle = agentProfileDragHandle(page, "Deep review");
        await handle.focus();
        await expect(handle).toBeFocused();
        await page.keyboard.press("Space");
        await expect(handle).toHaveAttribute("aria-pressed", "true");
        await page.keyboard.press("ArrowUp");
        await page.keyboard.press("Escape");
        await expect(handle).not.toHaveAttribute("aria-pressed", "true");
        await expectAgentProfileList(page);
        await expectAgentProfileOrder(page, ["UI work", "Deep review"]);

        await page.keyboard.press("Escape");
        await expectComposerVisible(page);
        await expect(page).not.toHaveURL(/\/settings(\/|$)/);
        await openAgentProfileSettingsFromWorkspace(page);
      });

      await test.step("search query persists when opening, switching, and closing a profile", async () => {
        const search = agentProfileSearchInput(page);
        await search.fill("Deep");
        await expectAgentProfileOrder(page, ["Deep review"]);

        await openAgentProfileEditor(page, "Deep review");
        await expectAgentProfileBesideList(page, second);
        await expect(agentProfileSearchInput(page)).toHaveValue("Deep");
        await expectAgentProfileOrder(page, ["Deep review"]);

        await agentProfileList(page).getByTestId("agent-profiles-search-clear").click();
        await expect(agentProfileSearchInput(page)).toHaveValue("");
        await expectAgentProfileOrder(page, ["UI work", "Deep review"]);
        await expectAgentProfileBesideList(page, second);

        await agentProfileSearchInput(page).fill("UI");
        await expectAgentProfileOrder(page, ["UI work"]);
        await openAgentProfileEditor(page, "UI work");
        await expectAgentProfileBesideList(page, first);
        await expect(agentProfileSearchInput(page)).toHaveValue("UI");

        await pressAgentProfileBack(page);
        await expectAgentProfileList(page);
        await expect(agentProfileSearchInput(page)).toHaveValue("UI");
        await agentProfileList(page).getByTestId("agent-profiles-search-clear").click();
      });

      await test.step("duplicating another row asks before replacing an edited open profile", async () => {
        await openAgentProfileEditor(page, "UI work");
        await fillAgentProfileName(page, "Unsaved UI draft");
        await duplicateAgentProfileFromRowWithConfirm(page, "Deep review", "dismiss");
        await expectAgentProfileBesideList(page, first);
        await expectAgentProfileNameDraft(page, "Unsaved UI draft");
        await expectAgentProfileOrder(page, ["UI work", "Deep review", "Deep review (copy)"]);
      });

      await test.step("removing another row keeps the open profile and its draft", async () => {
        await removeAgentProfile(page, "Deep review (copy)");
        await expectAgentProfileBesideList(page, first);
        await expectAgentProfileNameDraft(page, "Unsaved UI draft");
      });

      await test.step("removing the open row asks only about removal and closes back to the list", async () => {
        const asked = recordDiscardQuestions(page);
        await removeAgentProfile(page, "UI work");
        await expectAgentProfileList(page);
        await expectAgentProfileOrder(page, ["Deep review"]);
        expect(asked()).toEqual([expect.stringMatching(/remove/i)]);
      });

      await test.step("a delayed row Duplicate does not reopen Settings after leaving", async () => {
        const held = holdHostConfigWrites(gate);
        await duplicateAgentProfileFromRow(page, "Deep review");
        await held.waitForHeldRequest({ requireRequestId: true });

        await leaveSettingsForWorkspace(page);
        await expectComposerVisible(page);

        held.remove();
        const [requestId] = held.release();
        expect(requestId).toBeTruthy();
        await held.waitForResponse(requestId);

        // Opening the workspace's model picker and seeing the saved copy confirms this browser
        // tab processed the write response (and any follow-up navigation would have run) without
        // reopening Settings.
        await openModelPicker(page);
        await expectPickerProfile(page, {
          name: "Deep review (copy)",
          summary: `${MOCK_PROVIDER_LABEL} · Five minute stream`,
        });
        await closeModelPicker(page);
        await expect(page).not.toHaveURL(/\/settings(\/|$)/);
      });
    } finally {
      await workspace.cleanup();
      await seed.restore();
    }
  });

  test("an editor whose profile was removed elsewhere keeps the draft and says so", async ({
    page,
  }) => {
    const removed = {
      id: "agent_profile_e2e_gone",
      name: "UI work",
      provider: "mock",
      model: "one-minute-stream",
    };
    const kept = {
      id: "agent_profile_e2e_kept",
      name: "Deep review",
      provider: "mock",
      model: "five-minute-stream",
    };
    const seed = await seedAgentProfiles([removed, kept]);

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);
      await openAgentProfileEditor(page, "UI work");
      await fillAgentProfileName(page, "Draft name");

      await test.step("Remove asks with the name the profile has now", async () => {
        await renameAgentProfileElsewhere(removed.id, "UI polish");
        await expectRemoveToAskAbout(page, "UI polish");
      });

      // A removed profile has no name on the host, so Remove asks by the one the page opened with.
      await test.step("removing it elsewhere leaves the editor and its draft", async () => {
        await removeAgentProfileElsewhere(removed.id);
        await expectRemoveToAskAbout(page, "UI work");
        await expectAgentProfileNameDraft(page, "Draft name");
      });

      await test.step("Save says the profile is gone and writes nothing", async () => {
        await pressSaveAgentProfile(page);
        await expectOpenAgentProfileError(page, PROFILE_GONE);
        await expectAgentProfileNameDraft(page, "Draft name");
        await expectPageWritesOpen(page);
        await expectHostAgentProfiles([kept]);
      });

      await test.step("Remove leaves for the list with nothing to report", async () => {
        await removeOpenAgentProfileWithConfirm(page, "accept");
        await expectAgentProfileList(page);
        await expect(page.getByTestId("app-toast-message")).toHaveCount(0);
        await expectHostAgentProfiles([kept]);
      });

      await test.step("Duplicate says the profile is gone and creates nothing", async () => {
        await openAgentProfileEditor(page, "Deep review");
        await renameAgentProfileElsewhere(kept.id, "Deeper review");
        await expectRemoveToAskAbout(page, "Deeper review");
        await removeAgentProfileElsewhere(kept.id);
        await expectRemoveToAskAbout(page, "Deep review");
        await duplicateOpenAgentProfile(page);
        await expectOpenAgentProfileError(page, PROFILE_GONE);
        await expectAgentProfileNameDraft(page, "Deep review");
        await expectPageWritesOpen(page);
        await expectHostAgentProfiles([]);
      });
    } finally {
      await seed.restore();
    }
  });

  test("the page offers no second write while Duplicate or Remove is running", async ({ page }) => {
    const profile = {
      id: "agent_profile_e2e_lock",
      name: "UI work",
      provider: "mock",
      model: "one-minute-stream",
    };
    const seed = await seedAgentProfiles([profile]);

    try {
      const gate = await getOrInstallDaemonWebSocketGate(page);
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);
      await openAgentProfileEditor(page, "UI work");

      await test.step("Duplicate locks the page until the copy opens", async () => {
        const held = holdHostConfigWrites(gate);
        await duplicateOpenAgentProfile(page);
        await held.waitForHeldRequest();
        await expectPageWritesLocked(page);
        held.remove();
        held.release();
        await expectAgentProfileNameDraft(page, "UI work (copy)");
      });

      await test.step("Remove locks the page until it leaves for the list", async () => {
        const held = holdHostConfigWrites(gate);
        await removeOpenAgentProfileWithConfirm(page, "accept");
        await held.waitForHeldRequest();
        await expectPageWritesLocked(page);
        held.remove();
        held.release();
        await expectAgentProfileList(page);
        await expectAgentProfileOrder(page, ["UI work"]);
      });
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
      // Narrow viewport pushes Open project -> Settings -> host -> Agent profiles -> profile onto history.
      await page.setViewportSize({ width: 390, height: 844 });
      await openCompactAgentProfileSettings(page);

      await openAgentProfileEditor(page, "UI work");
      const profileUrl = page.url();
      await fillAgentProfileName(page, "Unsaved multi-step edit");

      await test.step("canceling a four-step Back jump keeps the page and its draft", async () => {
        await browserHistoryJumpWithConfirm(page, -4, "dismiss");
        await expect(page).toHaveURL(profileUrl, { timeout: 15_000 });
        await expectAgentProfileNameDraft(page, "Unsaved multi-step edit");
      });

      await test.step("canceling the same jump after a reload still restores the page's URL", async () => {
        await page.reload();
        await expectAgentProfileNameDraft(page, "UI work");
        await fillAgentProfileName(page, "Post-reload draft");

        await browserHistoryJumpWithConfirm(page, -4, "dismiss");
        await expect(page).toHaveURL(profileUrl, { timeout: 15_000 });
        await expectAgentProfileNameDraft(page, "Post-reload draft");
      });

      await test.step("confirming the jump lands directly on the selected destination", async () => {
        await browserHistoryJumpWithConfirm(page, -4, "accept");
        await expect(page).toHaveURL(/\/new(?:\?|$)/, { timeout: 15_000 });
        await expect(agentProfilePage(page)).toHaveCount(0, { timeout: 30_000 });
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

    try {
      await page.setViewportSize({ width: 1680, height: 900 });
      await openAgentProfileSettings(page);
      await openAgentProfileEditor(page, "One minute stream");
      const asked = recordDiscardQuestions(page);
      await pressAgentProfileBack(page);
      await expectAgentProfileList(page);
      expect(asked()).toEqual([]);
    } finally {
      await seed.restore();
    }
  });
});
