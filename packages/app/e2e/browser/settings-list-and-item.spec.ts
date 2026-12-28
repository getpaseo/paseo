import type { Dialog } from "@playwright/test";
import { expect, test as base, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import {
  clickSaveProjectSettings,
  editWorktreeSetup,
  openProjectSettings,
  openProjects,
  returnToProjectsList,
} from "../support/helpers/project-settings";
import {
  agentProfileAddButton,
  agentProfilePagePath,
  agentProfileRow,
  browserBackWithConfirm,
  expectAgentProfileBesideList,
  expectAgentProfileList,
  expectAgentProfileNameDraft,
  expectAgentProfilePageAlone,
  openAgentProfileEditor,
  openAgentProfileSettings,
  openCreateAgentProfileEditor,
  pressAgentProfileBack,
  recordDiscardQuestions,
  seedAgentProfiles,
  seedModelProvider,
  selectedAgentProfileRows,
  switchSettingsSectionWithConfirm,
} from "../support/helpers/agent-profiles";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { expectAppRoute } from "../support/helpers/route-assertions";
import { runCommandCenterItem } from "../support/helpers/command-center";
import {
  installDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import { getServerId } from "../support/helpers/server-id";
import { chooseProviderAction } from "../support/helpers/provider-header";
import { chooseRowAction } from "../support/helpers/provider-row-menu";
import {
  addProviderEntry,
  gotoProviderPage,
  leaveProviderDetail,
  closeAddProvider,
  openAddProvider,
  openProviderDetail,
  openProviderRegistry,
} from "../support/helpers/settings";
import {
  PAGES_WINDOW,
  PHONE_WINDOW,
  SPLIT_WINDOW,
  backToProjectsWithConfirm,
  confirmOpenProjectRemoval,
  confirmOpenProviderRemoval,
  expectProjectBesideList,
  expectProjectPageAlone,
  expectProjectsListAlone,
  expectProviderBesideList,
  expectProviderPageAlone,
  expectProvidersListAlone,
  expectRowHeights,
  expectRowsAsTallAs,
  leaveSettings,
  openProjectSettingsFromSidebar,
  openProviders,
  projectRow,
  projectRowLines,
  projectRows,
  projectSetup,
  providerRowLines,
  providerRows,
  removeOpenProject,
  renameProjectElsewhere,
  rowHeights,
  selectSettingsSection,
  selectSettingsSectionWithConfirm,
  selectedProjectRows,
  selectedProviderRows,
  sidebarProjectRow,
  tapOwnRowThenProjectWithConfirm,
  tapProject,
  tapProjectWithConfirm,
} from "../support/helpers/settings-list-and-item";
import {
  buildProjectSettingsRoute,
  buildProviderSettingsRoute,
  buildSchedulesRoute,
} from "@/utils/host-routes";

const CLAUDE = { id: "claude", name: "Claude" };
const CODEX = { id: "codex", name: "Codex" };
const HALF_TYPED = "https://half-ty";
const HALF_TYPED_SETUP = "npm ins";
const acceptDialog = (dialog: Dialog) => void dialog.accept();
/** Short enough that the lists overflow, so a far-down row starts off screen. */
const SHORT_SPLIT_WINDOW = { width: SPLIT_WINDOW.width, height: 400 };

interface SeededProject {
  id: string;
  /** The key the project's rows are identified by. */
  key: string;
  name: string;
}

function listedProject(workspace: SeededWorkspace): SeededProject {
  return {
    id: workspace.projectId,
    key: workspace.projectKey,
    name: workspace.projectDisplayName,
  };
}

const test = base.extend<{
  twoProjects: [SeededProject, SeededProject];
  manyProjects: SeededProject[];
  longNamedProject: SeededProject;
  longNamedProvider: { id: string; name: string };
  twoAddedProviders: [{ name: string }, { name: string }];
}>({
  twoAddedProviders: async ({ page: _page }, provide) => {
    const added = [
      { id: "split-removed-first", name: "Removed first" },
      { id: "split-removed-second", name: "Removed second" },
    ] as const;
    const seeds = [];
    for (const { id, name } of added) {
      seeds.push(await seedModelProvider({ id, label: name, models: [] }));
    }
    await provide([added[0], added[1]]);
    for (const seed of seeds) await seed.restore();
  },
  twoProjects: async ({ page: _page }, provide) => {
    const first = await seedWorkspace({ repoPrefix: "split-first-" });
    const second = await seedWorkspace({ repoPrefix: "split-second-" });
    await provide([listedProject(first), listedProject(second)]);
    await first.cleanup();
    await second.cleanup();
  },
  manyProjects: async ({ page: _page }, provide) => {
    const workspaces: SeededWorkspace[] = [];
    for (let index = 10; index < 22; index += 1) {
      workspaces.push(await seedWorkspace({ repoPrefix: `split-${index}-`, git: false }));
    }
    await provide(workspaces.map(listedProject));
    for (const workspace of workspaces) await workspace.cleanup();
  },
  longNamedProject: async ({ page: _page }, provide) => {
    const workspace = await seedWorkspace({
      repoPrefix: "split-a-project-whose-name-runs-well-past-the-edge-of-the-list-column-",
      git: false,
    });
    await provide(listedProject(workspace));
    await workspace.cleanup();
  },
  longNamedProvider: async ({ page: _page }, provide) => {
    const provider = {
      id: "split-long-name",
      name: "Claude for the client work, with a name that runs well past the edge of the column",
    };
    const seeded = await seedModelProvider({
      id: provider.id,
      label: provider.name,
      models: [{ id: "split-model", label: "Split model", description: "" }],
    });
    await provide(provider);
    await seeded.restore();
  },
});

test.describe("a provider opened from the Providers list", () => {
  test("sits beside the list on a wide window and is one Back press from it", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await expectProvidersListAlone(page);

    await openProviderDetail(page, CLAUDE.name);
    await expectProviderBesideList(page, CLAUDE);
    await openProviderDetail(page, CODEX.name);
    await expectProviderBesideList(page, CODEX);

    // Switching providers replaced the history step, so Back does not revisit Claude.
    await page.goBack();
    await expectProvidersListAlone(page);
    await page.goForward();
    await expectProviderBesideList(page, CODEX);

    await leaveProviderDetail(page);
    await expectProvidersListAlone(page);
  });

  test("closes from the Providers sidebar row without leaving a dead Back press", async ({
    page,
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);

    await selectSettingsSection(page, "providers");
    await expectProvidersListAlone(page);

    await page.goBack();
    await expect(page).not.toHaveURL(/\/providers(\/|$)/);
  });

  test("shows Add provider as its icon while the list is a column", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    const addProvider = addProviderEntry(page, "header");
    await expect(addProvider).toHaveText("Add provider");

    await openProviderDetail(page, CLAUDE.name);
    await expectProviderBesideList(page, CLAUDE);
    await expect(addProvider).toHaveText("");
    await expect(addProvider).toHaveAccessibleName("Add provider");
    await addProvider.hover();
    await expect(page.getByRole("tooltip")).toHaveText("Add provider");
    await openAddProvider(page, "header");
    await closeAddProvider(page);

    await leaveProviderDetail(page);
    await expect(addProvider).toHaveText("Add provider");
  });

  test("reloads on its own URL beside the list", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await gotoProviderPage(page, getServerId(), CLAUDE.id);
    await page.reload();
    await expectProviderBesideList(page, CLAUDE);

    await openProviderDetail(page, CODEX.name);
    await expectProviderBesideList(page, CODEX);
    await leaveProviderDetail(page);
    await expectProvidersListAlone(page);
  });

  test("keeps half-typed input when the window crosses the split width", async ({ page }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);
    const baseUrl = page.getByRole("textbox", { name: "Base URL", exact: true });
    await baseUrl.fill(HALF_TYPED);

    await test.step("narrower: the page takes the window", async () => {
      await page.setViewportSize(PAGES_WINDOW);
      await expectProviderPageAlone(page, CLAUDE);
      await expect(baseUrl).toHaveValue(HALF_TYPED);
    });

    await test.step("wider again: the list comes back beside it", async () => {
      await page.setViewportSize(SPLIT_WINDOW);
      await expectProviderBesideList(page, CLAUDE);
      await expect(baseUrl).toHaveValue(HALF_TYPED);
    });

    await test.step("a sheet the page's header opened keeps its input too", async () => {
      page.once("dialog", acceptDialog);
      await chooseProviderAction(page, "Duplicate");
      const name = page
        .getByTestId("provider-instance-sheet")
        .getByRole("textbox", { name: "Name", exact: true });
      await name.fill("Wor");
      await page.setViewportSize(PAGES_WINDOW);
      await expect(name).toHaveValue("Wor");
      await page.setViewportSize(SPLIT_WINDOW);
      await expect(name).toHaveValue("Wor");
      await page.keyboard.press("Escape");
      await expect(name).toHaveCount(0);
    });

    await test.step("a sheet the list opened keeps its input too", async () => {
      await openProviderRegistry(page, "header");
      const search = page.getByRole("textbox", { name: "Search providers" });
      await search.fill("gro");
      await page.setViewportSize(PAGES_WINDOW);
      await expect(search).toHaveValue("gro");
      await page.setViewportSize(SPLIT_WINDOW);
      await expect(search).toHaveValue("gro");
      await closeAddProvider(page);
    });

    await test.step("the row under the list opens it beside an open provider", async () => {
      await openProviderRegistry(page, "list");
      await closeAddProvider(page);
    });
  });

  test("keeps input typed on a narrow window when the window widens", async ({ page }) => {
    await page.setViewportSize(PAGES_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);
    await expectProviderPageAlone(page, CLAUDE);
    const baseUrl = page.getByRole("textbox", { name: "Base URL", exact: true });
    await baseUrl.fill(HALF_TYPED);

    await page.setViewportSize(SPLIT_WINDOW);
    await expectProviderBesideList(page, CLAUDE);
    await expect(baseUrl).toHaveValue(HALF_TYPED);

    await browserBackWithConfirm(page, "accept");
    await expectProvidersListAlone(page);
  });

  test("leaves the list scrolled where it was when a row far down is opened", async ({ page }) => {
    await page.setViewportSize({ width: SPLIT_WINDOW.width, height: 500 });
    await openProviders(page);
    const rows = providerRows(page);
    await expect(rows.first()).toBeInViewport();
    await expect(rows.last()).not.toBeInViewport();

    await rows.last().scrollIntoViewIfNeeded();
    await rows.last().click();
    await expect(page).toHaveURL(/\/providers\/[^/]+$/);
    await expect(rows.last()).toBeInViewport();
    await expect(rows.first()).not.toBeInViewport();

    await test.step("and when it is closed again", async () => {
      await leaveProviderDetail(page);
      await expectProvidersListAlone(page);
      await expect(rows.last()).toBeInViewport();
      await expect(rows.first()).not.toBeInViewport();
    });

    await test.step("and across a resize to a narrow window and back", async () => {
      await page.goForward();
      await expect(page).toHaveURL(/\/providers\/[^/]+$/);
      await page.setViewportSize({ width: PAGES_WINDOW.width, height: 500 });
      await expect(rows).toHaveCount(0);
      await page.setViewportSize({ width: SPLIT_WINDOW.width, height: 500 });
      await expect(rows.last()).toBeInViewport();
      await expect(rows.first()).not.toBeInViewport();
    });
  });

  test("keeps each row one height, so nothing moves when its page opens", async ({
    page,
    longNamedProvider,
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    const rows = providerRowLines(page);
    const claude = page.getByTestId(`provider-row-${CLAUDE.id}`).filter({ visible: true });
    await expect(page.getByTestId(`provider-row-${longNamedProvider.id}`)).toBeVisible();

    await expectRowsAsTallAs(rows, claude);
    const alone = await rowHeights(rows);

    await test.step("beside a page, no row changes height", async () => {
      await openProviderDetail(page, CLAUDE.name);
      await expectProviderBesideList(page, CLAUDE);
      await expectRowHeights(rows, alone);
    });
    await test.step("on a phone", async () => {
      await leaveProviderDetail(page);
      await page.setViewportSize(PHONE_WINDOW);
      await expectRowsAsTallAs(rows, claude);
    });
  });

  test("replaces the list on a window too narrow for both", async ({ page }) => {
    await page.setViewportSize(PAGES_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, CLAUDE.name);
    await expectProviderPageAlone(page, CLAUDE);
    await expectAppRoute(page, buildProviderSettingsRoute(getServerId(), CLAUDE.id));
    await leaveProviderDetail(page);
    await expectProvidersListAlone(page);
  });
});

/**
 * Removes the open provider, goes to Schedules while the host holds its reply, and comes back once
 * the reply has landed.
 */
async function expectLateRemovalToLeaveSchedulesAlone({
  page,
  host,
  project,
  startRemoval,
}: {
  page: Page;
  host: DaemonWebSocketGate;
  project: SeededProject;
  startRemoval: () => Promise<void>;
}): Promise<void> {
  host.holdNextServerMessage("set_daemon_config_response");
  await startRemoval();
  await host.waitForHeldServerMessage("set_daemon_config_response");
  await runCommandCenterItem(page, "Schedules");
  await expectAppRoute(page, buildSchedulesRoute());

  host.releaseHeldServerMessage("set_daemon_config_response");
  await renameProjectElsewhere(project, "Heard on Schedules");
  await expect(sidebarProjectRow(page, project.key)).toContainText("Heard on Schedules");
  await expectAppRoute(page, buildSchedulesRoute());

  await page.goBack();
  await expectProvidersListAlone(page);
}

test.describe("removing the open provider", () => {
  test("leaves its page only while that page is the screen in front", async ({
    page,
    twoAddedProviders: [first, second],
    twoProjects: [project],
  }) => {
    const host = await installDaemonWebSocketGate(page);
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, first.name);

    await test.step("another screen over the page: nothing moves until the user is back", () =>
      expectLateRemovalToLeaveSchedulesAlone({
        page,
        host,
        project,
        startRemoval: () => confirmOpenProviderRemoval(page),
      }));

    await test.step("another section chosen: the user stays there", async () => {
      await openProviderDetail(page, second.name);
      host.holdNextServerMessage("set_daemon_config_response");
      await confirmOpenProviderRemoval(page);
      await host.waitForHeldServerMessage("set_daemon_config_response");
      await selectSettingsSection(page, "projects");
      await expectProjectsListAlone(page);

      host.releaseHeldServerMessage("set_daemon_config_response");
      await renameProjectElsewhere(project, "Heard on Projects");
      await expect(projectRow(page, project.key)).toContainText("Heard on Projects");
      await expectProjectsListAlone(page);
    });
  });

  test("leaves a screen opened over the page alone when removed from its row", async ({
    page,
    twoAddedProviders: [first],
    twoProjects: [project],
  }) => {
    const host = await installDaemonWebSocketGate(page);
    await page.setViewportSize(SPLIT_WINDOW);
    await openProviders(page);
    await openProviderDetail(page, first.name);

    await expectLateRemovalToLeaveSchedulesAlone({
      page,
      host,
      project,
      startRemoval: async () => {
        page.once("dialog", (dialog) => void dialog.accept());
        await chooseRowAction(page, first.name, "Remove");
      },
    });
  });
});

test.describe("a project opened from the Projects list", () => {
  test("sits beside the list on a wide window and is one Back press from it", async ({
    page,
    twoProjects: [first, second],
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    await expectProjectsListAlone(page);

    await openProjectSettings(page, first.name);
    await expectProjectBesideList(page, first);
    await openProjectSettings(page, second.name);
    await expectProjectBesideList(page, second);

    // Switching projects replaced the history step, so Back does not revisit the first one.
    await page.goBack();
    await expectProjectsListAlone(page);
    await page.goForward();
    await expectProjectBesideList(page, second);

    await page.reload();
    await expectProjectBesideList(page, second);

    await returnToProjectsList(page);
    await expectProjectsListAlone(page);
  });

  test("closes from the Projects sidebar row without leaving a dead Back press", async ({
    page,
    twoProjects: [first],
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    await openProjectSettings(page, first.name);
    await expectProjectBesideList(page, first);

    await selectSettingsSection(page, "projects");
    await expectProjectsListAlone(page);

    await page.goBack();
    await expect(page).not.toHaveURL(/\/projects(\/|$)/);
  });

  test("keeps unsaved input when the window crosses the split width", async ({
    page,
    twoProjects: [first],
  }) => {
    await page.setViewportSize(PAGES_WINDOW);
    await openProjects(page);
    await openProjectSettings(page, first.name);
    await expectProjectPageAlone(page, first);
    await editWorktreeSetup(page, [HALF_TYPED_SETUP]);
    const setup = page.getByRole("textbox", { name: "Worktree setup commands" });

    await test.step("wider: the list comes beside it", async () => {
      await page.setViewportSize(SPLIT_WINDOW);
      await expectProjectBesideList(page, first);
      await expect(setup).toHaveValue(HALF_TYPED_SETUP);
    });

    await test.step("narrower again: the page takes the window", async () => {
      await page.setViewportSize(PAGES_WINDOW);
      await expectProjectPageAlone(page, first);
      await expect(setup).toHaveValue(HALF_TYPED_SETUP);
    });
  });

  test("asks before another project replaces unsaved edits", async ({
    page,
    twoProjects: [first, second],
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    await openProjectSettings(page, first.name);
    await editWorktreeSetup(page, [HALF_TYPED_SETUP]);
    const setup = projectSetup(page);

    await test.step("its own row asks nothing; another project asks once and Cancel stays", async () => {
      await tapOwnRowThenProjectWithConfirm(page, first.name, second.name);
      await expectProjectBesideList(page, first);
      await expect(setup).toHaveValue(HALF_TYPED_SETUP);
    });

    await test.step("Discard opens the other project", async () => {
      await tapProjectWithConfirm(page, second.name, "accept");
      await expectProjectBesideList(page, second);
      await expect(setup).toHaveValue("");
    });

    await test.step("saved edits are not asked about", async () => {
      await editWorktreeSetup(page, [HALF_TYPED_SETUP]);
      await clickSaveProjectSettings(page);
      await expect(page.getByTestId("app-toast-message")).toHaveText("Project saved");
      const asked = recordDiscardQuestions(page);
      await tapProject(page, first.name);
      await expectProjectBesideList(page, first);
      expect(asked()).toEqual([]);
    });
  });

  test("asks once for each way of leaving a project with unsaved edits", async ({
    page,
    twoProjects: [first],
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    await openProjectSettings(page, first.name);
    await editWorktreeSetup(page, [HALF_TYPED_SETUP]);
    const expectEditsKept = async () => {
      await expectProjectBesideList(page, first);
      await expect(projectSetup(page)).toHaveValue(HALF_TYPED_SETUP);
    };

    await test.step("the page's back control", async () => {
      await backToProjectsWithConfirm(page, "dismiss");
      await expectEditsKept();
    });
    await test.step("the Projects sidebar row", async () => {
      await selectSettingsSectionWithConfirm(page, "projects", "dismiss");
      await expectEditsKept();
    });
    await test.step("another section", async () => {
      await switchSettingsSectionWithConfirm(page, "General", "dismiss");
      await expectEditsKept();
    });
    await test.step("browser Back", async () => {
      await browserBackWithConfirm(page, "dismiss");
      await expectEditsKept();
    });
    await test.step("and Discard leaves", async () => {
      await browserBackWithConfirm(page, "accept");
      await expectProjectsListAlone(page);
    });
  });

  test("removes a project with unsaved edits asking only about the removal", async ({
    page,
    twoProjects: [first, second],
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    await openProjectSettings(page, first.name);
    await editWorktreeSetup(page, [HALF_TYPED_SETUP]);

    const asked = await removeOpenProject(page);

    expect(asked).toEqual([expect.stringMatching(/remove/i)]);
    await expect(projectRows(page)).toHaveCount(1);
    await expect(projectRow(page, second.key)).toBeVisible();
  });

  test("leaves a removed project's page only while it is the screen in front", async ({
    page,
    twoProjects: [first, second],
  }) => {
    const host = await installDaemonWebSocketGate(page);
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    await openProjectSettings(page, first.name);

    await test.step("Remove, then another screen before the host answers", async () => {
      host.holdNextServerMessage("project.remove.response");
      await confirmOpenProjectRemoval(page);
      await host.waitForHeldServerMessage("project.remove.response");
      await runCommandCenterItem(page, "Schedules");
      await expectAppRoute(page, buildSchedulesRoute());
    });

    await test.step("the answer moves nothing under the user", async () => {
      host.releaseHeldServerMessage("project.remove.response");
      await renameProjectElsewhere(second, "Renamed while away");
      await expect(sidebarProjectRow(page, second.key)).toContainText("Renamed while away");
      await expectAppRoute(page, buildSchedulesRoute());
    });

    await test.step("coming back, the page leaves for Projects", async () => {
      await page.goBack();
      await expectProjectsListAlone(page);
      await expect(projectRows(page)).toHaveCount(1);
    });
  });

  test("keeps each row one height, so nothing moves when its page opens", async ({
    page,
    twoProjects: [short],
    longNamedProject,
  }) => {
    await page.setViewportSize(SPLIT_WINDOW);
    await openProjects(page);
    const rows = projectRowLines(page);
    const shortRow = projectRow(page, short.key);
    await expect(projectRow(page, longNamedProject.key)).toBeVisible();
    await expectRowsAsTallAs(rows, shortRow);
    const alone = await rowHeights(rows);

    await test.step("beside a page, no row changes height", async () => {
      await openProjectSettings(page, short.name);
      await expectProjectBesideList(page, short);
      await expectRowHeights(rows, alone);
    });
    await test.step("on a phone", async () => {
      await returnToProjectsList(page);
      await page.setViewportSize(PHONE_WINDOW);
      await expectRowsAsTallAs(rows, shortRow);
    });
  });

  test("is on screen in the list when the page is opened directly", async ({
    page,
    manyProjects,
  }) => {
    await page.setViewportSize(SHORT_SPLIT_WINDOW);
    await openProjects(page);
    const rows = projectRows(page);
    await expect(rows).toHaveCount(manyProjects.length);
    // The list is in name order, so the last one seeded is the last row.
    const last = manyProjects[manyProjects.length - 1];
    const lastRow = projectRow(page, last.key);
    await expect(lastRow).not.toBeInViewport();

    await test.step("selecting it by hand leaves the list where it was", async () => {
      await lastRow.scrollIntoViewIfNeeded();
      await lastRow.click();
      await expectProjectBesideList(page, last);
      await expect(rows.first()).not.toBeInViewport();
    });

    await test.step("a reload brings the marked row on screen", async () => {
      await page.reload();
      await expectProjectBesideList(page, last);
      await expect(selectedProjectRows(page)).toBeInViewport({ ratio: 1 });
    });

    await test.step("closing keeps the list there", async () => {
      await returnToProjectsList(page);
      await expectProjectsListAlone(page);
      await expect(lastRow).toBeInViewport();
      await expect(rows.first()).not.toBeInViewport();
    });

    await test.step("opening its settings from the sidebar does too", async () => {
      await leaveSettings(page);
      await gotoAppShell(page);
      await openProjectSettingsFromSidebar(page, last.key);
      await expectAppRoute(page, buildProjectSettingsRoute(getServerId(), last.id));
      await expect(selectedProjectRows(page)).toBeInViewport({ ratio: 1 });
    });
  });
});

test("a far-down provider is on screen in the list after its page is reloaded", async ({
  page,
}) => {
  await page.setViewportSize(SHORT_SPLIT_WINDOW);
  await openProviders(page);
  const rows = providerRows(page);
  await expect(rows.first()).toBeInViewport();
  await expect(rows.last()).not.toBeInViewport();
  await rows.last().scrollIntoViewIfNeeded();
  await rows.last().click();
  await expect(page).toHaveURL(/\/providers\/[^/]+$/);

  await page.reload();
  await expect(selectedProviderRows(page)).toBeInViewport({ ratio: 1 });
  await expect(rows.first()).not.toBeInViewport();
});

test.describe("an agent profile opened from the Agent profiles list", () => {
  test("sits beside the list on a wide window, shows icon-only New profile, and is one Back press from the list", async ({
    page,
  }) => {
    test.slow();
    const first = {
      id: "split_profile_first",
      name: "UI work",
      provider: "mock",
      model: "one-minute-stream",
    };
    const second = {
      id: "legacy_favorite:pi:anthropic%2Fopus-5.5",
      name: "Opus review",
      provider: "mock",
      model: "five-minute-stream",
    };
    const seed = await seedAgentProfiles([first, second]);

    try {
      await page.setViewportSize(SPLIT_WINDOW);
      await openAgentProfileSettings(page);
      await expectAgentProfileList(page);

      const addProfile = agentProfileAddButton(page);
      await expect(addProfile).toHaveText("New agent profile");

      await openAgentProfileEditor(page, first.name);
      await expectAgentProfileBesideList(page, first);
      await expect(addProfile).toHaveText("");
      await expect(addProfile).toHaveAccessibleName("New agent profile");
      await addProfile.hover();
      await expect(page.getByRole("tooltip")).toHaveText("New agent profile");

      // Switching profiles (including an ID holding `%2F`) replaces the history step and reloads cleanly.
      await openAgentProfileEditor(page, second.name);
      await expectAgentProfileBesideList(page, second);
      await expectAgentProfileNameDraft(page, second.name);
      await page.reload();
      await expectAgentProfileBesideList(page, second);
      await expectAgentProfileNameDraft(page, second.name);

      await page.goBack();
      await expectAgentProfileList(page);
      await expect(addProfile).toHaveText("New agent profile");
      await page.goForward();
      await expectAgentProfileBesideList(page, second);

      // New profile replaces the open profile in the split view too.
      await openCreateAgentProfileEditor(page);
      await expectAppRoute(page, agentProfilePagePath(null));
      await expect(selectedAgentProfileRows(page)).toHaveCount(0);
      await page.goBack();
      await expectAgentProfileList(page);

      // A window too narrow for both replaces the list as a pushed page.
      await page.setViewportSize(PAGES_WINDOW);
      await openAgentProfileEditor(page, first.name);
      await expectAgentProfilePageAlone(page, first);
      await pressAgentProfileBack(page);
      await expectAgentProfileList(page);
    } finally {
      await seed.restore();
    }
  });

  test("keeps list scroll position when opening and brings a direct-URL profile into view", async ({
    page,
  }) => {
    const profiles = Array.from({ length: 14 }, (_, index) => ({
      id: `split_profile_${index + 1}`,
      name: `Profile ${String(index + 1).padStart(2, "0")}`,
      provider: "mock",
      model: "one-minute-stream",
      notes: `Routing notes for profile ${index + 1} that stay off the compact column row.`,
    }));
    const first = profiles[0];
    const last = profiles[profiles.length - 1];
    const seed = await seedAgentProfiles(profiles);

    try {
      await page.setViewportSize(SHORT_SPLIT_WINDOW);
      await openAgentProfileSettings(page);
      const firstRow = agentProfileRow(page, first.name);
      const lastRow = agentProfileRow(page, last.name);
      await expect(firstRow).toBeInViewport();
      await expect(lastRow).not.toBeInViewport();

      await test.step("opening a scrolled-to profile keeps the list scroll position", async () => {
        await lastRow.scrollIntoViewIfNeeded();
        await lastRow.click();
        await expectAgentProfileBesideList(page, last);
        await expect(lastRow).toBeInViewport();
        await expect(firstRow).not.toBeInViewport();
      });

      await test.step("closing and resizing to and from one column keep the list scroll position", async () => {
        await pressAgentProfileBack(page);
        await expectAgentProfileList(page);
        await expect(lastRow).toBeInViewport();
        await expect(firstRow).not.toBeInViewport();

        await page.goForward();
        await expectAgentProfileBesideList(page, last);
        await page.setViewportSize({
          width: PAGES_WINDOW.width,
          height: SHORT_SPLIT_WINDOW.height,
        });
        await expectAgentProfilePageAlone(page, last);
        await page.setViewportSize(SHORT_SPLIT_WINDOW);
        await expectAgentProfileBesideList(page, last);
        await expect(lastRow).toBeInViewport();
        await expect(firstRow).not.toBeInViewport();
      });

      await test.step("reloading directly on the far-down profile scrolls its row into view", async () => {
        await page.goto(agentProfilePagePath(last.id));
        await expectAgentProfileBesideList(page, last);
        await expect(selectedAgentProfileRows(page)).toBeInViewport({ ratio: 1 });
        await expect(firstRow).not.toBeInViewport();
      });
    } finally {
      await seed.restore();
    }
  });
});
