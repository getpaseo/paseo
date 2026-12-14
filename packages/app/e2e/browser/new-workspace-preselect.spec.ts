import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { getE2EDaemonPort } from "../support/helpers/daemon-port";
import {
  connectNewWorkspaceDaemonClient,
  expectNewWorkspaceHostSelected,
  expectNewWorkspaceProjectSelected,
  expectWorkspaceIsolationSelected,
  openGlobalNewWorkspaceComposer,
  selectNewWorkspaceProject,
} from "../support/helpers/new-workspace";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { seedSavedSettingsHosts } from "../support/helpers/settings";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { LAST_WORKSPACE_SELECTION_STORAGE_KEY } from "@/stores/last-workspace-selection";
import {
  expectComposerModel,
  expectComposerMode,
  openModelPicker,
  selectModelRow,
  seedAgentProfiles,
} from "../support/helpers/agent-profiles";
import { buildHostWorkspaceRoute, buildNewWorkspaceRoute } from "@/utils/host-routes";
import {
  switchWorkspaceViaSidebar,
  waitForSidebarHydration,
} from "../support/helpers/workspace-ui";

const OFFLINE_SERVER_IDS = [
  "srv_e2e_preselect_offline_1",
  "srv_e2e_preselect_offline_2",
  "srv_e2e_preselect_offline_3",
];

function hasVerticalOverflow(element: HTMLElement): boolean {
  return element.scrollHeight > element.clientHeight;
}

async function trackAnchoredLayout(page: import("@playwright/test").Page) {
  return page.evaluateHandle(() => {
    const ids = ["new-workspace-title-row", "new-workspace-host-shortcuts", "message-input-root"];
    const frames = new Set<string>();
    let frame: number;
    function sample() {
      frames.add(
        JSON.stringify(
          ids.map((id) => {
            const element = document.querySelector(`[data-testid="${id}"]`);
            const rect = element?.getBoundingClientRect();
            return { id, x: rect?.x, y: rect?.y, width: rect?.width, height: rect?.height };
          }),
        ),
      );
      frame = requestAnimationFrame(sample);
    }
    sample();
    return {
      stop() {
        cancelAnimationFrame(frame);
        return Array.from(frames, (value) => JSON.parse(value));
      },
    };
  });
}

// New Workspace preselection is a form-context decision, not startup routing.
// Entry points from a workspace should carry the current project context, and a
// plain /new must not let a stale remembered offline host steal the initial host
// when there is exactly one online saved host.

async function pressNewWorkspaceShortcut(page: import("@playwright/test").Page): Promise<void> {
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.press(`${modifier}+n`);
  await expect(page).toHaveURL(/\/new(?:\?.*)?$/, { timeout: 30_000 });
}

async function expectProjectPreselectedWithin(
  page: import("@playwright/test").Page,
  projectDisplayName: string,
  timeout: number,
): Promise<void> {
  await expectNewWorkspaceProjectSelected(page, projectDisplayName, timeout);
}

async function expectAnyProjectPreselectedWithin(
  page: import("@playwright/test").Page,
  timeout: number,
): Promise<void> {
  const selectedProject = page
    .getByTestId("new-workspace-project-shortcuts")
    .locator('[role="option"][aria-selected="true"]');
  await expect(selectedProject).toBeVisible({ timeout });
}

async function openColdRestoredWorkspaceWithOfflineHostFirst(
  page: import("@playwright/test").Page,
  workspace: SeededWorkspace,
): Promise<void> {
  const connectedServerId = getServerId();
  await seedSavedSettingsHosts(page, [
    ...OFFLINE_SERVER_IDS.map((serverId, index) => ({
      serverId,
      label: `Offline host ${index + 1}`,
      endpoint: `127.0.0.1:${index + 1}`,
    })),
    {
      serverId: connectedServerId,
      label: "Connected host",
      endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
    },
  ]);
  await page.evaluate(
    ({ storageKey, serverId, workspaceId }) => {
      localStorage.setItem(storageKey, JSON.stringify({ serverId, workspaceId }));
    },
    {
      storageKey: LAST_WORKSPACE_SELECTION_STORAGE_KEY,
      serverId: connectedServerId,
      workspaceId: workspace.workspaceId,
    },
  );

  await page.goto("/");
  await expect(page).toHaveURL(buildHostWorkspaceRoute(connectedServerId, workspace.workspaceId), {
    timeout: 60_000,
  });
  await waitForSidebarHydration(page);
}

async function openNewWorkspaceWithStaleOfflineSelection(
  page: import("@playwright/test").Page,
): Promise<void> {
  const connectedServerId = getServerId();
  await seedSavedSettingsHosts(page, [
    ...OFFLINE_SERVER_IDS.map((serverId, index) => ({
      serverId,
      label: `Offline host ${index + 1}`,
      endpoint: `127.0.0.1:${index + 1}`,
    })),
    {
      serverId: connectedServerId,
      label: "Connected host",
      endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
    },
  ]);
  await page.evaluate(
    ({ storageKey, serverId }) => {
      localStorage.setItem(
        storageKey,
        JSON.stringify({ serverId, workspaceId: "wks_stale_offline" }),
      );
    },
    {
      storageKey: LAST_WORKSPACE_SELECTION_STORAGE_KEY,
      serverId: OFFLINE_SERVER_IDS[0]!,
    },
  );

  await page.goto(buildNewWorkspaceRoute());
  await expect(page.getByTestId("new-workspace-host-shortcuts")).toBeVisible({ timeout: 60_000 });
}

async function seedOfflineHostsWithStaleSelection(
  page: import("@playwright/test").Page,
): Promise<void> {
  const connectedServerId = getServerId();
  await seedSavedSettingsHosts(page, [
    ...OFFLINE_SERVER_IDS.map((serverId, index) => ({
      serverId,
      label: `Offline host ${index + 1}`,
      endpoint: `127.0.0.1:${index + 1}`,
    })),
    {
      serverId: connectedServerId,
      label: "Connected host",
      endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
    },
  ]);
  await page.evaluate(
    ({ storageKey, serverId }) => {
      localStorage.setItem(
        storageKey,
        JSON.stringify({ serverId, workspaceId: "wks_stale_offline" }),
      );
    },
    {
      storageKey: LAST_WORKSPACE_SELECTION_STORAGE_KEY,
      serverId: OFFLINE_SERVER_IDS[0]!,
    },
  );
}

test.describe("New workspace preselects the open workspace's project", () => {
  test.describe.configure({ timeout: 240_000 });

  let projectA: SeededWorkspace;
  let projectB: SeededWorkspace;

  test.beforeEach(async () => {
    projectA = await seedWorkspace({ repoPrefix: "preselect-a-" });
    projectB = await seedWorkspace({ repoPrefix: "preselect-b-" });
  });

  test.afterEach(async () => {
    await projectA?.cleanup();
    await projectB?.cleanup();
  });

  test("Cmd+N preselects the project you are looking at", async ({ page }) => {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: projectB.workspaceId,
    });
    await pressNewWorkspaceShortcut(page);
    await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: projectA.workspaceId,
    });
    await pressNewWorkspaceShortcut(page);
    await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
  });

  test("New workspace button preselects the project you are looking at", async ({ page }) => {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: projectB.workspaceId,
    });
    await openGlobalNewWorkspaceComposer(page);
    await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);

    await switchWorkspaceViaSidebar({
      page,
      serverId: getServerId(),
      workspaceId: projectA.workspaceId,
    });
    await openGlobalNewWorkspaceComposer(page);
    await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
  });

  test("Cmd+N preselects the connected host project when an offline saved host is first", async ({
    page,
  }) => {
    await openColdRestoredWorkspaceWithOfflineHostFirst(page, projectB);

    await pressNewWorkspaceShortcut(page);

    await expectNewWorkspaceHostSelected(page, "Connected host", 8_000);
    await expectProjectPreselectedWithin(page, projectB.projectDisplayName, 8_000);
  });

  test("New workspace button preselects the connected host project when an offline saved host is first", async ({
    page,
  }) => {
    await openColdRestoredWorkspaceWithOfflineHostFirst(page, projectB);

    await openGlobalNewWorkspaceComposer(page);

    await expectNewWorkspaceHostSelected(page, "Connected host", 8_000);
    await expectProjectPreselectedWithin(page, projectB.projectDisplayName, 8_000);
  });

  test("plain /new ignores stale remembered offline hosts when only one saved host is connected", async ({
    page,
  }) => {
    await openNewWorkspaceWithStaleOfflineSelection(page);

    await expectNewWorkspaceHostSelected(page, "Connected host", 8_000);
    await expectAnyProjectPreselectedWithin(page, 8_000);
  });

  test("stale remembered offline host heals after visiting the connected workspace", async ({
    page,
  }) => {
    const connectedServerId = getServerId();
    await seedOfflineHostsWithStaleSelection(page);

    await page.goto(buildHostWorkspaceRoute(connectedServerId, projectB.workspaceId));
    await expect(page).toHaveURL(buildHostWorkspaceRoute(connectedServerId, projectB.workspaceId), {
      timeout: 60_000,
    });
    await waitForSidebarHydration(page);

    await openGlobalNewWorkspaceComposer(page);

    await expectNewWorkspaceHostSelected(page, "Connected host", 8_000);
    await expectProjectPreselectedWithin(page, projectB.projectDisplayName, 8_000);
  });

  test("setup shortcuts update the existing pickers and composer", async ({ page }, testInfo) => {
    const profiles = await seedAgentProfiles([
      {
        id: "shortcut-fast",
        name: "Fast",
        provider: "mock",
        model: "ten-second-stream",
        modeId: "load-test",
      },
      {
        id: "shortcut-review",
        name: "Review",
        provider: "mock",
        model: "one-minute-stream",
        modeId: "approval-test",
      },
      ...["Gemini Neon", "GPT Sol", "GPT Astra", "GPT Terra", "DeepSeek V4.1 Flash"].map(
        (name, index) => ({
          id: `shortcut-extra-${index}`,
          name,
          provider: "mock" as const,
          model: "one-minute-stream",
        }),
      ),
    ]);
    try {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await seedSavedSettingsHosts(page, [
        {
          serverId: getServerId(),
          label: "Connected host",
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        { serverId: OFFLINE_SERVER_IDS[0], label: "Offline host", endpoint: "127.0.0.1:9" },
      ]);
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);

      const projects = page.getByTestId("new-workspace-project-shortcuts");
      await projects
        .getByRole("option", { name: projectA.projectDisplayName, exact: true })
        .click();
      await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
      await expect(
        projects.getByRole("option", { name: projectA.projectDisplayName, exact: true }),
      ).toHaveAttribute("aria-selected", "true");

      const header = page.getByTestId("new-workspace-title-row");
      const headerBox = await header.boundingBox();
      const hostBox = await page.getByTestId("new-workspace-host-shortcuts").boundingBox();
      const projectBox = await projects.boundingBox();
      const composerBox = await page.getByTestId("message-input-root").boundingBox();
      expect(headerBox!.y + headerBox!.height).toBeLessThan(hostBox!.y);
      expect(hostBox!.y + hostBox!.height).toBeLessThanOrEqual(projectBox!.y);
      expect(composerBox!.y + composerBox!.height).toBeGreaterThan(900);

      const importBox = await header.getByTestId("new-workspace-import-session").boundingBox();
      const launchBox = await header.getByTestId("new-workspace-launch-trigger").boundingBox();
      expect(importBox!.x).toBeGreaterThan(headerBox!.x + 120);
      expect(launchBox!.x).toBeGreaterThan(importBox!.x);

      const addHostBox = await page.getByTestId("new-workspace-add-host").boundingBox();
      expect(addHostBox!.x).toBeGreaterThan(hostBox!.x + 120);

      const filterBox = await page.getByTestId("new-workspace-project-filter-input").boundingBox();
      const addProjectBox = await page.getByTestId("new-workspace-add-project").boundingBox();
      expect(addProjectBox!.x).toBeGreaterThan(filterBox!.x + filterBox!.width - 1);

      await expect(page.getByTestId("new-workspace-shortcut-profile:shortcut-fast")).toBeVisible();
      const layout = await trackAnchoredLayout(page);

      await selectNewWorkspaceProject(page, {
        projectKey: projectB.projectKey,
        projectDisplayName: projectB.projectDisplayName,
      });
      await expect(
        projects.getByRole("option", { name: projectB.projectDisplayName, exact: true }),
      ).toHaveAttribute("aria-selected", "true");

      await page.getByTestId("new-workspace-shortcut-isolation:worktree").click();
      await expectWorkspaceIsolationSelected(page, "worktree");
      await expect(
        page
          .getByTestId("new-workspace-isolation-shortcuts")
          .getByTestId("new-workspace-ref-picker-trigger"),
      ).toBeVisible();
      await page.getByTestId("new-workspace-shortcut-isolation:local").click();
      await expectWorkspaceIsolationSelected(page, "local");
      await expect(page.getByTestId("new-workspace-ref-picker-trigger")).toHaveCount(0);

      const reviewProfile = page.getByTestId("new-workspace-shortcut-profile:shortcut-review");
      const fastProfile = page.getByTestId("new-workspace-shortcut-profile:shortcut-fast");
      await reviewProfile.click();
      await expectComposerModel(page, "One minute stream");
      await expectComposerMode(page, "Approval test");
      await expect(reviewProfile).toHaveAttribute("aria-selected", "true");
      await expect(fastProfile).toHaveAttribute("aria-selected", "false");
      await fastProfile.click();
      await expectComposerModel(page, "Ten second stream");
      await expectComposerMode(page, "Load test");
      await expect(fastProfile).toHaveAttribute("aria-selected", "true");
      await expect(reviewProfile).toHaveAttribute("aria-selected", "false");

      await openModelPicker(page);
      await selectModelRow(page, { provider: "mock", modelId: "one-minute-stream" });
      await expectComposerModel(page, "One minute stream");
      await expect(fastProfile).toHaveAttribute("aria-selected", "false");
      await expect(reviewProfile).toHaveAttribute("aria-selected", "false");
      await openModelPicker(page);
      await selectModelRow(page, { provider: "mock", modelId: "ten-second-stream" });
      await expect(fastProfile).toHaveAttribute("aria-selected", "true");

      await page
        .getByRole("button", { name: "Select agent mode (Load test)", exact: true })
        .click();
      await page
        .getByTestId("combobox-desktop-container")
        .last()
        .getByText("Approval test", { exact: true })
        .click();
      await expect(fastProfile).toHaveAttribute("aria-selected", "false");
      await page
        .getByRole("button", { name: "Select agent mode (Approval test)", exact: true })
        .click();
      await page
        .getByTestId("combobox-desktop-container")
        .last()
        .getByText("Load test", { exact: true })
        .click();
      await expect(fastProfile).toHaveAttribute("aria-selected", "true");

      // Swapping hosts with arrow keys must keep keyboard focus on the Host listbox,
      // even when falling back from a host-specific terminal profile to Chat remounts the composer.
      const daemonClient = await connectNewWorkspaceDaemonClient({ ownProjects: false });
      const previousDaemonConfig = await daemonClient.getDaemonConfig();
      const hostOnlyProfileId = "e2e-host-only-shell";
      try {
        await daemonClient.patchDaemonConfig({
          terminalProfiles: [
            ...(previousDaemonConfig.config.terminalProfiles ?? []),
            {
              id: hostOnlyProfileId,
              name: "Host Only Shell",
              command: "/bin/sh",
              args: ["-c", 'echo "$0"; exec cat', "{{{prompt}}}"],
            },
          ],
        });
        await page.getByTestId("new-workspace-launch-trigger").click();
        await page.getByTestId(`new-workspace-launch-option-${hostOnlyProfileId}`).click();
        await expect(page.getByTestId("new-workspace-launch-trigger")).toContainText(
          "Host Only Shell",
        );

        const connectedHostOption = page.getByTestId(
          `new-workspace-shortcut-host:${getServerId()}`,
        );
        const offlineHostOption = page.getByTestId(
          `new-workspace-shortcut-host:${OFFLINE_SERVER_IDS[0]}`,
        );
        await connectedHostOption.focus();
        await expect(connectedHostOption).toBeFocused();
        await page.keyboard.press("ArrowRight");
        await expectNewWorkspaceHostSelected(page, "Offline host");
        await expect(page.getByTestId("new-workspace-launch-trigger")).toContainText("Chat");
        await page.waitForTimeout(150);
        await expect(offlineHostOption).toBeFocused();

        await page.keyboard.press("ArrowLeft");
        await expectNewWorkspaceHostSelected(page, "Connected host");
        await expect(page.getByTestId("new-workspace-launch-trigger")).toContainText(
          "Host Only Shell",
        );
        await page.waitForTimeout(150);
        await expect(connectedHostOption).toBeFocused();

        await page.getByTestId("new-workspace-launch-trigger").click();
        await page.getByTestId("new-workspace-launch-option-chat").click();
      } finally {
        await daemonClient.patchDaemonConfig({
          terminalProfiles: previousDaemonConfig.config.terminalProfiles ?? [],
        });
        await daemonClient.close();
      }

      await projects
        .getByRole("option", { name: projectB.projectDisplayName, exact: true })
        .click();
      await expectNewWorkspaceProjectSelected(page, projectB.projectDisplayName);
      await expect(
        page.getByTestId("new-workspace-shortcut-profile:shortcut-review"),
      ).toBeVisible();
      await reviewProfile.click();
      await expect(reviewProfile).toHaveAttribute("aria-selected", "true");
      await page.getByTestId("new-workspace-launch-trigger").click();
      await page.getByTestId("new-workspace-launch-option-blank").click();
      await expect(reviewProfile).toBeDisabled();
      await page.getByTestId("new-workspace-launch-trigger").click();
      await page.getByTestId("new-workspace-launch-option-chat").click();
      await expect(reviewProfile).toBeEnabled();
      const frames = await layout.evaluate((tracking) => tracking.stop());
      await testInfo.attach("shortcut-layout-frames", {
        body: JSON.stringify(frames, null, 2),
        contentType: "application/json",
      });
      expect(
        frames,
        "Every animation frame must preserve the top header, host rail, and bottom composer",
      ).toHaveLength(1);
      await layout.dispose();
      await page.screenshot({ path: testInfo.outputPath("shortcuts-desktop.png") });

      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId("message-input-root").filter({ visible: true })).toBeVisible();
      const compactLayout = await trackAnchoredLayout(page);
      await page.getByTestId("new-workspace-shortcut-isolation:worktree").click();
      await expectWorkspaceIsolationSelected(page, "worktree");
      await page.getByTestId(`new-workspace-shortcut-host:${OFFLINE_SERVER_IDS[0]}`).click();
      await expectNewWorkspaceHostSelected(page, "Offline host");
      await page.getByTestId(`new-workspace-shortcut-host:${getServerId()}`).click();
      await expectNewWorkspaceHostSelected(page, "Connected host");
      await reviewProfile.click();
      await expect(reviewProfile).toHaveAttribute("aria-selected", "true");
      await expect(page.getByTestId("message-input-root").filter({ visible: true })).toBeVisible();
      const compactFrames = await compactLayout.evaluate((tracking) => tracking.stop());
      await testInfo.attach("compact-layout-frames", {
        body: JSON.stringify(compactFrames, null, 2),
        contentType: "application/json",
      });
      expect(
        compactFrames,
        "Compact toggles must keep header, host rail, and bottom composer pinned",
      ).toHaveLength(1);
      await compactLayout.dispose();
      await page.screenshot({ path: testInfo.outputPath("shortcuts-compact.png") });
    } finally {
      await profiles.restore();
    }
  });

  test("project shortcuts show icons and details and scroll beyond eight projects", async ({
    page,
  }, testInfo) => {
    const moreProjects: SeededWorkspace[] = [];
    const secondary = await startIsolatedHostDaemon("shortcut-layout-secondary");
    const secondaryProject = await seedWorkspace({
      repoPrefix: "shortcut-secondary-",
      port: secondary.port,
      git: false,
    });
    try {
      for (let index = 0; index < 18; index++) {
        moreProjects.push(
          await seedWorkspace({
            repoPrefix: `shortcut-project-${String(index).padStart(2, "0")}-`,
            git: false,
          }),
        );
      }
      const newest = moreProjects[17]!;
      await page.setViewportSize({ width: 1440, height: 1000 });
      await seedSavedSettingsHosts(page, [
        {
          serverId: getServerId(),
          label: "Project machine",
          endpoint: `127.0.0.1:${getE2EDaemonPort()}`,
        },
        {
          serverId: secondary.serverId,
          label: "Other machine",
          endpoint: `127.0.0.1:${secondary.port}`,
        },
      ]);
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);

      const projects = page.getByTestId("new-workspace-project-shortcuts");
      const scroll = page.getByTestId("new-workspace-project-shortcuts-scroll");
      const fade = page.getByTestId("new-workspace-project-shortcuts-fade");
      const filterInput = page.getByTestId("new-workspace-project-filter-input");
      const primaryHostOption = page.getByTestId(`new-workspace-shortcut-host:${getServerId()}`);
      const secondaryHostOption = page.getByTestId(
        `new-workspace-shortcut-host:${secondary.serverId}`,
      );
      await primaryHostOption.click();
      await expect(projects.getByRole("option")).toHaveCount(20);
      await expect(projects.getByTestId(/^new-workspace-shortcut-project-icon:/)).toHaveCount(20);
      const stretchedProjectsHeight = (await scroll.boundingBox())!.height;

      const layout = await trackAnchoredLayout(page);
      await primaryHostOption.focus();
      await page.keyboard.press("ArrowRight");
      await expect(projects.getByRole("option")).toHaveCount(1);
      await expect(secondaryHostOption).toBeFocused();
      const singleProjectHeight = (await scroll.boundingBox())!.height;
      expect(stretchedProjectsHeight).toBeGreaterThan(singleProjectHeight + 60);
      await expect(page.getByTestId("new-workspace-profile-shortcuts")).toBeVisible();
      await expect(
        page.getByTestId("new-workspace-profile-shortcuts").getByRole("option"),
      ).toHaveCount(0);
      await page.keyboard.press("ArrowLeft");
      await expect(projects.getByRole("option")).toHaveCount(20);
      await expect(primaryHostOption).toBeFocused();

      // Verify Host -> Add host -> Filter projects Tab order.
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("new-workspace-add-host")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(filterInput).toBeFocused();

      // Keyboard filter flow: Ctrl/Cmd+F -> type -> Tab -> select with keys -> Tab -> Add project -> Tab -> Isolation.
      const findModifier = process.platform === "darwin" ? "Meta" : "Control";
      await page.keyboard.press(`${findModifier}+f`);
      await expect(filterInput).toBeFocused();
      await page.keyboard.type("preselect-");
      await expect(projects.getByRole("option")).toHaveCount(2);
      await expect(fade).toHaveCSS("opacity", "0");

      await page.keyboard.press("Tab");
      const focusedProjectName = await page.evaluate(
        () => document.activeElement?.getAttribute("aria-label") ?? "",
      );
      expect([projectA.projectDisplayName, projectB.projectDisplayName]).toContain(
        focusedProjectName,
      );
      const otherProjectName =
        focusedProjectName === projectA.projectDisplayName
          ? projectB.projectDisplayName
          : projectA.projectDisplayName;
      await page.keyboard.press("ArrowRight");
      await expectNewWorkspaceProjectSelected(page, otherProjectName);
      await expect(
        projects.getByRole("option", { name: otherProjectName, exact: true }),
      ).toBeFocused();

      // Next Tab reaches Add project, then Isolation.
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("new-workspace-add-project")).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(page.getByTestId("new-workspace-shortcut-isolation:local")).toBeFocused();

      // Clear with Escape from the filter input, then verify X clears as well.
      await page.keyboard.press(`${findModifier}+f`);
      await expect(filterInput).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(filterInput).toHaveValue("");
      await expect(projects.getByRole("option")).toHaveCount(20);

      await page.keyboard.type("preselect-a-");
      await expect(projects.getByRole("option")).toHaveCount(1);
      await page.getByTestId("new-workspace-project-filter-clear").click();
      await expect(filterInput).toHaveValue("");
      await expect(projects.getByRole("option")).toHaveCount(20);

      const frames = await layout.evaluate((tracking) => tracking.stop());
      await testInfo.attach("connected-host-layout-frames", {
        body: JSON.stringify(frames, null, 2),
        contentType: "application/json",
      });
      expect(
        frames,
        "Switching hosts and filtering projects must keep header, host rail, and bottom composer pinned",
      ).toHaveLength(1);
      await layout.dispose();

      await projects.getByRole("option", { name: newest.projectDisplayName, exact: true }).hover();
      const details = page.getByTestId("new-workspace-project-shortcut-details");
      await expect(details).toContainText(newest.projectDisplayName);
      await expect(details).toContainText(newest.repoPath);
      await expect(details).toContainText("Project machine");
      await page.screenshot({ path: testInfo.outputPath("projects-hover-desktop.png") });
      await page.mouse.move(0, 0);
      await expect(details).toHaveCount(0);

      // Constrain viewport height so Projects hits its limit and scrolls while composer stays visible.
      await page.setViewportSize({ width: 1440, height: 620 });
      await expect.poll(() => scroll.evaluate(hasVerticalOverflow)).toBe(true);
      await expect(fade).toHaveCSS("opacity", "1");
      const constrainedComposerBox = await page.getByTestId("message-input-root").boundingBox();
      expect(constrainedComposerBox!.y + constrainedComposerBox!.height).toBeLessThanOrEqual(620);

      // Shrink further below the 1-row Projects floor: Projects keeps 1 full row without overlapping
      // Isolation, and the outer setup ScrollView scrolls above the pinned composer.
      await page.setViewportSize({ width: 1440, height: 480 });
      const setupScroll = page.getByTestId("new-workspace-setup-scroll");
      await expect.poll(() => setupScroll.evaluate(hasVerticalOverflow)).toBe(true);
      const shortProjectBox = await projects.boundingBox();
      const shortIsolationBox = await page
        .getByTestId("new-workspace-isolation-shortcuts")
        .boundingBox();
      const shortProjectScrollBox = await scroll.boundingBox();
      expect(shortProjectScrollBox!.height).toBeGreaterThanOrEqual(30);
      expect(shortProjectBox!.y + shortProjectBox!.height).toBeLessThanOrEqual(
        shortIsolationBox!.y + 1,
      );
      const shortComposerBox = await page.getByTestId("message-input-root").boundingBox();
      expect(shortComposerBox!.y + shortComposerBox!.height).toBeLessThanOrEqual(480);

      // Tabbing from Add project to Isolation at short heights must scroll Isolation into view.
      await setupScroll.evaluate((element) => {
        element.scrollTop = 0;
      });
      await page.getByTestId("new-workspace-add-project").focus();
      await page.keyboard.press("Tab");
      const isolationLocalOption = page.getByTestId("new-workspace-shortcut-isolation:local");
      await expect(isolationLocalOption).toBeFocused();
      const [setupScrollBox, focusedIsolationBox] = await Promise.all([
        setupScroll.boundingBox(),
        isolationLocalOption.boundingBox(),
      ]);
      expect(focusedIsolationBox!.y).toBeGreaterThanOrEqual(setupScrollBox!.y - 1);
      expect(focusedIsolationBox!.y + focusedIsolationBox!.height).toBeLessThanOrEqual(
        setupScrollBox!.y + setupScrollBox!.height + 1,
      );
      await page.screenshot({ path: testInfo.outputPath("projects-short-desktop.png") });

      await page.setViewportSize({ width: 1440, height: 620 });
      const oldest = projects.getByRole("option", {
        name: projectA.projectDisplayName,
        exact: true,
      });
      await oldest.scrollIntoViewIfNeeded();
      await oldest.click();
      await expectNewWorkspaceProjectSelected(page, projectA.projectDisplayName);
      await expect(fade).toHaveCSS("opacity", "0");

      await page.setViewportSize({ width: 390, height: 844 });
      const newestButton = projects.getByRole("option", {
        name: newest.projectDisplayName,
        exact: true,
      });
      await newestButton.scrollIntoViewIfNeeded();
      await newestButton.click();
      await expectNewWorkspaceProjectSelected(page, newest.projectDisplayName);
      await expect(fade).toHaveCSS("opacity", "1");
      await expect(page.getByTestId("message-input-root").filter({ visible: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("projects-compact.png") });
    } finally {
      for (const project of moreProjects) await project.cleanup();
      await secondaryProject.cleanup();
      await secondary.close();
    }
  });
});

test.describe("New workspace setup card on a wide touch viewport", () => {
  test.use({ viewport: { width: 1024, height: 480 }, hasTouch: true, isMobile: true });

  test("keeps a 36px single-row touch floor without clipping or overlapping Isolation", async ({
    page,
  }) => {
    const projects: SeededWorkspace[] = [];
    try {
      for (let index = 0; index < 14; index++) {
        projects.push(
          await seedWorkspace({
            repoPrefix: `wide-touch-${String(index).padStart(2, "0")}-`,
            git: false,
          }),
        );
      }
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);

      const projectBand = page.getByTestId("new-workspace-project-shortcuts");
      const projectScroll = page.getByTestId("new-workspace-project-shortcuts-scroll");
      const isolationBand = page.getByTestId("new-workspace-isolation-shortcuts");
      await expect(projectScroll).toBeVisible({ timeout: 30_000 });

      const [projectBox, scrollBox, isolationBox] = await Promise.all([
        projectBand.boundingBox(),
        projectScroll.boundingBox(),
        isolationBand.boundingBox(),
      ]);
      expect(scrollBox!.height).toBeGreaterThanOrEqual(36);
      expect(projectBox!.y + projectBox!.height).toBeLessThanOrEqual(isolationBox!.y + 1);
    } finally {
      for (const project of projects) await project.cleanup();
    }
  });
});
