import { mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { FormPreferences } from "@/create-agent-preferences/preferences";
import { expect, type Page } from "../support/fixtures";
import { test } from "../support/creation-fixtures";
import {
  closeModelPicker,
  drillIntoProvider,
  expectComposerModel,
  openModelPicker,
  seedModelProvider,
} from "../support/helpers/agent-profiles";
import { gotoAppShell } from "../support/helpers/app";
import {
  attachComposerTestImage,
  expectAttachmentPill,
  composerLocator,
  enterComposerFullscreen,
  exitComposerFullscreen,
  expectComposerFullscreenControls,
  expectComposerText,
  resizeComposerViewport,
} from "../support/helpers/composer";
import { captureWorkspaceAgentRequest } from "../support/helpers/creation";
import { connectDaemonClient } from "../support/helpers/daemon-client-loader";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { keepStorageOnNextLoad } from "../support/helpers/hosts";
import { gotoWorkspace } from "../support/helpers/launcher";
import { openAgentRoute } from "../support/helpers/mock-agent";
import {
  chooseModel,
  expectCreatedModelAgents,
  expectRememberedModel,
  expectSavedSelection,
  reselectModel,
} from "../support/helpers/model-memory";
import {
  chooseProjectWithKeyboard,
  expectNewWorkspaceDraft,
  fillNewWorkspaceDraft,
  openGlobalNewWorkspaceComposer,
  openNewWorkspaceComposer,
  selectWorkspaceIsolation,
  selectNewWorkspaceProject,
  submitNewWorkspaceEmpty,
  submitNewWorkspacePrompt,
} from "../support/helpers/new-workspace";
import {
  attachButton,
  composerRoot,
  expectChatComposerActive,
  expectChatLaunchSelected,
  expectTerminalComposerActive,
  expectTerminalLaunchSelected,
  expectTerminalOutputContains,
  expectTerminalPreviewCommand,
  expectWorkspaceOpensWithTerminalTab,
  fillTerminalPrompt,
  launchTrigger,
  patchTerminalProfiles,
  seedTerminalProfiles,
  selectChatLaunch,
  rejectTerminalCreation,
  selectLaunchOption,
  submitTerminalLaunch,
  terminalLaunchSubmit,
  terminalPromptInput,
  type TerminalProfile,
} from "../support/helpers/new-workspace-launch";
import { escapeRegex } from "../support/helpers/regex";
import { seedWorkspace, type SeededWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";

// What the New workspace form launches (chat or a terminal profile), which provider, model and
// mode it starts from, and what the workspace looks like once the daemon answers.

test.use({
  e2eDaemonConfig: {
    version: 1,
    agents: {
      providers: {
        codex: {
          enabled: true,
          command: [process.execPath, path.resolve("e2e/fixtures/catalog-codex.mjs")],
        },
      },
    },
  },
});

const PREFERENCES_KEY = "@paseo:create-agent-preferences";

// The sentinel becomes `$0` (a positional shell parameter, not string interpolation into the
// script), so the prompt reaches a real process exactly as typed. `cat` waits until project
// cleanup kills the terminal, so attaching does not race a fixed process lifetime.
const PROMPT_PROFILE: TerminalProfile = {
  id: "e2e-echo-prompt",
  name: "Echo Prompt",
  command: "/bin/sh",
  args: ["-c", 'echo captured: "$0"; exec cat', "{{{prompt}}}"],
};

// No sentinel anywhere: takes no prompt, composer goes read-only.
const BARE_PROFILE: TerminalProfile = {
  id: "e2e-echo-bare",
  name: "Bare Echo",
  command: "/bin/sh",
  args: ["-c", "echo bare-launch-static-line; exec cat"],
};

const DESKTOP_VIEWPORT = { width: 1280, height: 720 };

const RECOVERY_PROVIDER = "remembered-model-recovery";
const RECOVERY_MODEL = "remembered-model";
const RECOVERY_LABEL = "Remembered model";

const MEMORY_PROVIDER = "model-memory-diagnostic";
const MEMORY_MODEL = "pi-profile-model";
const MEMORY_LABEL = "Pi profile model";

/** The compact launch control opens a sheet rather than the desktop menu. */
async function selectLaunchFromSheet(page: Page, profile: TerminalProfile): Promise<void> {
  await launchTrigger(page).click();
  const option = page.getByRole("menuitem").filter({ hasText: profile.name });
  await option.click();
  await expect(option).not.toBeVisible();
}

function newWorkspaceHeader(page: Page) {
  return page.getByTestId("new-workspace-header").filter({ visible: true });
}

/** Fullscreen hides the header and shows only exit and the mode's submit. */
async function expectNewWorkspaceFullscreen(page: Page, submitLabel: string): Promise<void> {
  const frame = page.getByTestId("composer-fullscreen");
  await expect(page.getByRole("button", { name: "Exit fullscreen", exact: true })).toBeVisible();
  await expect(frame.getByRole("button")).toHaveCount(2);
  await expect(frame.getByRole("button", { name: submitLabel })).toBeVisible();
  await expect(newWorkspaceHeader(page)).toHaveCount(0);
}

async function readAgentMode(seeded: SeededWorkspace, agentId: string) {
  const { entries } = await seeded.client.fetchAgents();
  return entries.find((entry) => entry.agent.id === agentId)?.agent.currentModeId;
}

async function findCreatedWorkspaceId(seeded: SeededWorkspace): Promise<string> {
  let createdId: string | undefined;
  await expect
    .poll(
      async () => {
        const { entries } = await seeded.client.fetchWorkspaces({
          filter: { projectId: seeded.projectId },
        });
        createdId = entries.find((entry) => entry.id !== seeded.workspaceId)?.id;
        return createdId;
      },
      { timeout: 30_000 },
    )
    .toBeTruthy();
  return createdId!;
}

/** Counts renders without the row under Pinned, so leaving and coming back still counts. */
async function watchPinnedRow(page: Page, rowTestId: string): Promise<() => Promise<number>> {
  const watch = await page.evaluateHandle((testId) => {
    const selector = `[data-testid="sidebar-pinned-section"] [data-testid="${testId}"]`;
    const state = { departures: 0 };
    const observer = new MutationObserver(() => {
      if (!document.querySelector(selector)) state.departures += 1;
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    return { state, observer };
  }, rowTestId);
  return () =>
    watch.evaluate(({ state, observer }) => {
      observer.disconnect();
      return state.departures;
    });
}

/** Replaces the saved form preferences the next document load starts from; null clears them. */
async function savePreferencesForNextLoad(
  page: Page,
  preferences: FormPreferences | null,
): Promise<void> {
  await page.evaluate(
    ({ key, value }) => {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    },
    { key: PREFERENCES_KEY, value: preferences && JSON.stringify(preferences) },
  );
  await keepStorageOnNextLoad(page);
}

/** Saves Codex in Default permissions with thinking on, and returns the model it picked. */
async function seedCodexDefaultPermissionPreferences(page: Page, cwd: string): Promise<string> {
  const client = await connectDaemonClient<DaemonClient>({
    clientIdPrefix: "codex-mode-preferences",
  });
  try {
    await expectProviderStatus(client, "codex", cwd, "ready");
    const snapshot = await client.getProvidersSnapshot({ cwd });
    const model = snapshot.entries
      .find((entry) => entry.provider === "codex")
      ?.models?.find((candidate) => candidate.thinkingOptions?.length);
    if (!model?.thinkingOptions?.[0])
      throw new Error("Codex catalogue must expose a model with thinking options");
    await savePreferencesForNextLoad(page, {
      provider: "codex",
      providerPreferences: {
        codex: {
          model: model.id,
          mode: "auto",
          thinkingByModel: { [model.id]: model.thinkingOptions[0].id },
        },
        mock: { model: "ten-second-stream" },
      },
    });
    return model.id;
  } finally {
    await client.close();
  }
}

async function readCodexModePreference(page: Page): Promise<unknown> {
  return page.evaluate((preferencesKey) => {
    const parsed = JSON.parse(localStorage.getItem(preferencesKey) ?? "null") as {
      providerPreferences?: Record<string, { mode?: unknown }>;
    } | null;
    return parsed?.providerPreferences?.codex?.mode ?? null;
  }, PREFERENCES_KEY);
}

function agentModeButton(page: Page, mode: string) {
  return page.getByRole("button", { name: `Select agent mode (${mode})` });
}

async function selectMode(page: Page, label: string): Promise<void> {
  await page.getByRole("button", { name: /^Select agent mode \(/ }).click();
  const popup = page.getByTestId("combobox-desktop-container").last();
  const searchInput = page.getByRole("combobox", { name: /search mode/i });
  await searchInput.fill(label);
  await popup
    .getByText(new RegExp(`^${escapeRegex(label)}$`, "i"))
    .first()
    .click({ force: true });
  await expect(searchInput).not.toBeVisible();
}

function setModeRequests(
  gate: Awaited<ReturnType<typeof installDaemonWebSocketGate>>,
  agentId: string,
) {
  return gate
    .getClientRequests("set_agent_mode_request")
    .filter((request) => request.agentId === agentId);
}

async function cycleNewWorkspaceMode(page: Page, presses: number): Promise<void> {
  await composerLocator(page).click();
  for (let i = 0; i < presses; i++) {
    await page.keyboard.press("Shift+Tab");
  }
}

async function expectProviderStatus(
  client: DaemonClient,
  provider: string,
  cwd: string | undefined,
  status: string,
): Promise<void> {
  await expect
    .poll(
      async () =>
        (await client.getProvidersSnapshot(cwd ? { cwd } : undefined)).entries.find(
          (entry) => entry.provider === provider,
        )?.status,
      { timeout: 30_000 },
    )
    .toBe(status);
}

async function setRecoveryProviderAvailability(
  client: DaemonClient,
  cwd: string,
  available: boolean,
): Promise<void> {
  await client.patchDaemonConfig({
    providers: {
      [RECOVERY_PROVIDER]: {
        command: [available ? process.execPath : "/missing-paseo-diagnostic-provider"],
      },
    },
  });
  const status = available ? "ready" : "unavailable";
  await expectProviderStatus(client, RECOVERY_PROVIDER, undefined, status);
  await expectProviderStatus(client, RECOVERY_PROVIDER, cwd, status);
}

async function expectRecoveredModelInPicker(page: Page): Promise<void> {
  await openModelPicker(page);
  await drillIntoProvider(page, RECOVERY_PROVIDER);
  await expect(
    page.getByTestId("combobox-desktop-container").getByText(RECOVERY_LABEL, { exact: true }),
  ).toBeVisible();
  await closeModelPicker(page);
}

/** Breaks the provider so the host catalogue can stay stale while the project's is ready. */
async function prepareCatalogState(
  client: DaemonClient,
  executable: string,
  cwd: string,
  hostStatus: "ready" | "unavailable",
): Promise<void> {
  const refresh = (scope?: string) =>
    client.refreshProvidersSnapshot({
      ...(scope ? { cwd: scope } : {}),
      providers: [MEMORY_PROVIDER],
    });
  await expectProviderStatus(client, MEMORY_PROVIDER, undefined, "ready");
  await expectProviderStatus(client, MEMORY_PROVIDER, cwd, "ready");
  await rename(executable, `${executable}.parked`);
  await refresh();
  await expectProviderStatus(client, MEMORY_PROVIDER, undefined, "unavailable");
  await rename(`${executable}.parked`, executable);
  if (hostStatus === "ready") await refresh();
  await refresh(cwd);
  await expectProviderStatus(client, MEMORY_PROVIDER, cwd, "ready");
  await expectProviderStatus(client, MEMORY_PROVIDER, undefined, hostStatus);
}

test.describe("New workspace launch targets", () => {
  test.describe.configure({ timeout: 120_000 });

  test("chat and terminal share one composer but keep their own drafts, focus and fullscreen", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "launch-composer-" });
    const profiles = await seedTerminalProfiles([PROMPT_PROFILE, BARE_PROFILE]);
    const fullscreen = page.getByRole("button", { name: "Fullscreen", exact: true });
    const prompt = terminalPromptInput(page);
    const projectPicker = page.getByRole("button", { name: "Workspace project" });
    const importSession = page
      .getByTestId("new-workspace-import-session")
      .filter({ visible: true });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, workspace);

      await test.step("a chat draft does not leak into the terminal prompt", async () => {
        await fillNewWorkspaceDraft(page, "a chat-only draft");
        await selectLaunchOption(page, PROMPT_PROFILE.id);
        await expectTerminalComposerActive(page);
        await expectComposerText(prompt, "");
      });

      await test.step("terminal mode drops attach and mic, and submits from the same surface", async () => {
        await expect(attachButton(page)).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Start dictation" })).toHaveCount(0);
        await expect(composerRoot(page).getByRole("button", { name: "Launch" })).toBeVisible();
      });

      await test.step("each side keeps its own draft across toggles", async () => {
        await fillTerminalPrompt(page, "a terminal-only draft");
        await selectChatLaunch(page);
        await expectChatComposerActive(page);
        await expectNewWorkspaceDraft(page, "a chat-only draft");
        await selectLaunchOption(page, PROMPT_PROFILE.id);
        await expectTerminalComposerActive(page);
        await expectComposerText(prompt, "a terminal-only draft");
      });

      await test.step("with a read-only profile, choosing a project leaves focus on Project", async () => {
        await selectLaunchOption(page, BARE_PROFILE.id);
        await expect(prompt).toHaveCount(0);
        const projectTrigger = page.getByTestId("new-workspace-project-picker-trigger");
        await projectTrigger.focus();
        await page.keyboard.press("Enter");
        await chooseProjectWithKeyboard(page, workspace.projectDisplayName);
        await expect(projectTrigger).toBeFocused();
      });

      await test.step("a multiline prompt and its Fullscreen button return after a read-only profile", async () => {
        const multiline = "First replacement line\nSecond replacement line\nThird replacement line";
        await page.setViewportSize({ width: 390, height: 844 });
        await selectLaunchFromSheet(page, PROMPT_PROFILE);
        await fillTerminalPrompt(page, multiline);
        await expect(fullscreen).toBeVisible();
        await selectLaunchFromSheet(page, BARE_PROFILE);
        await expect(prompt).toHaveCount(0);
        await selectLaunchFromSheet(page, PROMPT_PROFILE);
        await expectComposerText(prompt, multiline);
        await expect(fullscreen).toBeVisible();
      });

      await test.step("a restored short prompt grows as you type more lines", async () => {
        await fillTerminalPrompt(page, "Short draft");
        await expect(fullscreen).toHaveCount(0);
        await selectLaunchFromSheet(page, BARE_PROFILE);
        await selectLaunchFromSheet(page, PROMPT_PROFILE);
        await expectComposerText(prompt, "Short draft");
        await expect(fullscreen).toHaveCount(0);
        await prompt.press("End");
        await prompt.press("Shift+Enter");
        await prompt.pressSequentially("Second");
        await prompt.press("Shift+Enter");
        await prompt.pressSequentially("Third");
        await expectComposerText(prompt, "Short draft\nSecond\nThird");
        await expect(fullscreen).toBeVisible();
      });

      await test.step("chat fullscreen survives widening and exits back into the form", async () => {
        const draft = "Chat first line\nChat second line\nChat third line";
        await page.setViewportSize(DESKTOP_VIEWPORT);
        await selectChatLaunch(page);
        await resizeComposerViewport(page, "portrait");
        await fillNewWorkspaceDraft(page, draft);
        await enterComposerFullscreen(page);
        await expectComposerFullscreenControls(page);
        await expect(newWorkspaceHeader(page)).toHaveCount(0);
        await resizeComposerViewport(page, "landscape");
        await expectComposerFullscreenControls(page);
        await expectNewWorkspaceFullscreen(page, "Create");
        // The desktop form's own import button is dropped from the fullscreen slot.
        await expect(importSession).toHaveCount(0);
        await composerLocator(page).press("End");
        await composerLocator(page).pressSequentially(" wide");
        await exitComposerFullscreen(page);
        await expect(newWorkspaceHeader(page).first()).toBeVisible();
        await expect(projectPicker).toBeVisible();
        await expect(importSession).toBeVisible();
        await expectNewWorkspaceDraft(page, `${draft} wide`);
      });

      await test.step("the terminal prompt's phone fullscreen shows only exit and Launch", async () => {
        const multiline = "Prompt first line\nPrompt second line\nPrompt third line";
        await resizeComposerViewport(page, "portrait");
        await selectLaunchFromSheet(page, PROMPT_PROFILE);
        await expectTerminalLaunchSelected(page, PROMPT_PROFILE.name);
        await fillTerminalPrompt(page, multiline);
        await enterComposerFullscreen(page);
        await expect(prompt).toBeVisible();
        await expectNewWorkspaceFullscreen(page, "Launch");
        await exitComposerFullscreen(page);
        await expect(newWorkspaceHeader(page).first()).toBeVisible();
        await expect(projectPicker).toBeVisible();
        await expectComposerText(prompt, multiline);
      });
    } finally {
      await profiles.restore();
      await workspace.cleanup();
    }
  });

  test("a failed terminal launch can become the first chat agent after reload", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "launch-retry-" });
    try {
      await rejectTerminalCreation(page);
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, workspace);
      await selectWorkspaceIsolation(page, "local");
      await selectLaunchOption(page, "blank");
      await submitTerminalLaunch(page);
      await expect(
        page.getByText("Terminal creation failed for test").filter({ visible: true }).first(),
      ).toBeVisible();
      const created = (await workspace.client.fetchWorkspaces()).entries.filter(
        (entry) => entry.projectId === workspace.projectId && entry.id !== workspace.workspaceId,
      );
      expect(created).toHaveLength(1);
      await page.reload();
      await selectLaunchOption(page, "chat");
      await fillNewWorkspaceDraft(page, "First chat after terminal failure");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await expect(
        page
          .getByTestId("user-message")
          .filter({ visible: true, hasText: "First chat after terminal failure" }),
      ).toBeVisible();
      const agents = (await workspace.client.fetchAgents()).entries.filter(
        (entry) => entry.agent.workspaceId === created[0]!.id,
      );
      expect(agents).toHaveLength(1);
      const after = (await workspace.client.fetchWorkspaces()).entries.filter(
        (entry) => entry.projectId === workspace.projectId && entry.id !== workspace.workspaceId,
      );
      expect(after.map((entry) => entry.id)).toEqual([created[0]!.id]);
    } finally {
      await workspace.cleanup();
    }
  });

  test("terminal profiles and chat launch for real and are remembered for next time", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "launch-memory-" });
    const profiles = await seedTerminalProfiles([PROMPT_PROFILE, BARE_PROFILE]);
    const openNewWorkspace = () => openNewWorkspaceComposer(page, workspace);

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);

      await test.step("a profile that takes a prompt launches a terminal that receives it", async () => {
        await openNewWorkspace();
        await fillNewWorkspaceDraft(page, "Saved chat draft, not a terminal command");
        await attachComposerTestImage(page);
        await selectLaunchOption(page, PROMPT_PROFILE.id);
        await expectTerminalLaunchSelected(page, PROMPT_PROFILE.name);
        await fillTerminalPrompt(page, "fix the flaky test");
        await submitTerminalLaunch(page);
        await expectWorkspaceOpensWithTerminalTab(page);
        await expectTerminalOutputContains(page, "captured: fix the flaky test");
      });

      const firstWorkspaceUrl = page.url();
      await test.step("the next New workspace preselects that profile, without the launched prompt", async () => {
        await openNewWorkspace();
        await expectTerminalLaunchSelected(page, PROMPT_PROFILE.name);
        await expectComposerText(terminalPromptInput(page), "");
        await page.reload();
        await selectChatLaunch(page);
        await expectNewWorkspaceDraft(page, "Saved chat draft, not a terminal command");
        await expectAttachmentPill(page, "composer-image-attachment-pill");
      });

      await test.step("a profile without the sentinel shows its command and launches bare", async () => {
        await selectLaunchOption(page, BARE_PROFILE.id);
        await expect(terminalPromptInput(page)).toHaveCount(0);
        await expectTerminalPreviewCommand(
          page,
          "/bin/sh -c echo bare-launch-static-line; exec cat",
        );
        await expect(terminalLaunchSubmit(page)).toHaveText("Launch");
        await submitTerminalLaunch(page);
        await expectWorkspaceOpensWithTerminalTab(page);
        await expectTerminalOutputContains(page, "bare-launch-static-line");
        expect(page.url()).not.toBe(firstWorkspaceUrl);
      });

      await test.step("launching from Chat preselects Chat next time", async () => {
        await openNewWorkspace();
        await selectChatLaunch(page);
        await expectChatLaunchSelected(page);
        await submitNewWorkspacePrompt(page, "hello from chat");
        // The chat handoff redirects asynchronously; let it settle so it cannot race the next step.
        await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
        await openNewWorkspace();
        await expectChatLaunchSelected(page);
      });

      await test.step("removing the remembered profile falls back to Chat, not a dead entry", async () => {
        await selectLaunchOption(page, PROMPT_PROFILE.id);
        await expectTerminalLaunchSelected(page, PROMPT_PROFILE.name);
        await fillTerminalPrompt(page, "second run");
        await submitTerminalLaunch(page);
        await expectWorkspaceOpensWithTerminalTab(page);
        await patchTerminalProfiles([]);
        await openNewWorkspace();
        await expectChatLaunchSelected(page);
      });
    } finally {
      await profiles.restore();
      await workspace.cleanup();
    }
  });

  // The creation response carries the descriptor captured at provisioning, and with an initial
  // agent it arrives only after the agent starts. A pin made in between (plugin hook, another
  // client, the CLI) reaches the app first; the late response must not put the old row back.
  test("keeps a pin made before the creation response arrives", async ({
    page,
    delayedCreation: creation,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "new-workspace-live-pin-" });

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, seeded);
      // The composer appears before its provider catalog has hydrated.
      await expectComposerModel(page, "Ten second stream");
      await submitNewWorkspacePrompt(page, "Pin me while I start");

      await creation.waitForCreateRequest();
      // The response is held here, carrying the descriptor from before the pin.
      await creation.waitForDelayedCreatedStatus();
      const workspaceId = await findCreatedWorkspaceId(seeded);
      const rowTestId = `sidebar-workspace-row-${getServerId()}:${workspaceId}`;

      await seeded.client.setWorkspacePinned(workspaceId, true);
      const pinnedRow = page.getByTestId("sidebar-pinned-section").getByTestId(rowTestId);
      await expect(pinnedRow).toBeVisible();

      const countDepartures = await watchPinnedRow(page, rowTestId);
      creation.release();
      // The agent tab only appears once the released response has been applied.
      await expect(
        page
          .getByTestId(`workspace-deck-entry-${getServerId()}:${workspaceId}`)
          .filter({ visible: true })
          .locator('[data-testid^="workspace-tab-agent_"]'),
      ).toHaveCount(1, { timeout: 30_000 });

      expect(await countDepartures()).toBe(0);
      await expect(pinnedRow).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });
});

test.describe("New workspace provider defaults", () => {
  test.describe.configure({ timeout: 240_000 });

  test("keeps Full Access as the global Codex mode after the workspace draft auto-submit handoff", async ({
    page,
    startup,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "codex-mode-preferences-" });
    const createAgentRecorder = await captureWorkspaceAgentRequest(page, { block: false });
    const prompt = "Keep Codex full access selected globally.";
    try {
      await gotoAppShell(page);
      await seedCodexDefaultPermissionPreferences(page, seeded.repoPath);
      await page.reload();
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);
      await selectNewWorkspaceProject(page, seeded);

      await expect(agentModeButton(page, "Default permissions")).toBeVisible({ timeout: 30_000 });
      await selectMode(page, "Full access");
      await expect(agentModeButton(page, "Full access")).toBeVisible();

      await submitNewWorkspacePrompt(page, prompt);
      const createAgentRequest = await createAgentRecorder.waitForRequest();

      await expect(page).toHaveURL(/\/workspace\//);
      await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible();
      expect(createAgentRequest.config).toMatchObject({
        provider: "codex",
        modeId: "full-access",
      });
      await expect.poll(() => readCodexModePreference(page)).toBe("full-access");
      await startup.fail();
      await expect(page.getByText(/Creation startup failed for test/).first()).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });

  test("takes the live Codex agent's mode as the next default, and Shift+Tab never changes that agent", async ({
    page,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "codex-live-mode-preferences-" });
    const gate = await installDaemonWebSocketGate(page);
    try {
      await gotoAppShell(page);
      const model = await seedCodexDefaultPermissionPreferences(page, seeded.repoPath);
      const agent = await seeded.client.createAgent({
        provider: "codex",
        cwd: seeded.repoPath,
        workspaceId: seeded.workspaceId,
        title: "Codex live mode preference e2e",
        modeId: "auto",
        model,
      });
      await openAgentRoute(page, { workspaceId: seeded.workspaceId, agentId: agent.id });

      await test.step("a mode chosen on the live agent is the next New workspace default", async () => {
        await expect(agentModeButton(page, "Default permissions")).toBeVisible({ timeout: 30_000 });
        await selectMode(page, "Full access");
        await expect(agentModeButton(page, "Full access")).toBeVisible({ timeout: 30_000 });

        await openGlobalNewWorkspaceComposer(page);
        await selectNewWorkspaceProject(page, seeded);
        await expect(agentModeButton(page, "Full access")).toBeVisible({ timeout: 30_000 });
      });

      // The agent tab stays mounted behind New workspace with its mode-cycle handler registered.
      // Cycling here must never reach it and silently change a possibly running agent's mode.
      await test.step("Shift+Tab in New workspace leaves the backgrounded agent alone", async () => {
        await cycleNewWorkspaceMode(page, 6);

        // A real daemon round-trip: a mode change the presses caused would have landed by now.
        expect(await readAgentMode(seeded, agent.id)).toBe("full-access");
        // The draft mode control only changes form state, so requests come from the live agent.
        expect(setModeRequests(gate, agent.id)).toEqual([
          expect.objectContaining({ modeId: "full-access" }),
        ]);
      });
    } finally {
      await seeded.cleanup();
    }
  });

  test("restores the remembered model when a provider recovers after New workspace opens", async ({
    page,
  }) => {
    const workspace = await seedWorkspace({ repoPrefix: "model-recovery-" });
    const provider = await seedModelProvider({
      id: RECOVERY_PROVIDER,
      label: "Remembered provider",
      models: [
        { id: RECOVERY_MODEL, label: RECOVERY_LABEL, description: "Model restoration diagnostic" },
      ],
      command: [process.execPath],
    });
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "model-recovery" });
    try {
      await gotoAppShell(page);
      await savePreferencesForNextLoad(page, {
        provider: RECOVERY_PROVIDER,
        providerPreferences: { [RECOVERY_PROVIDER]: { model: RECOVERY_MODEL } },
      });
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForSidebarHydration(page);
      await openGlobalNewWorkspaceComposer(page);
      await expectRememberedModel(page, RECOVERY_LABEL);

      // The next load starts from what the app saved, not from re-injected preferences.
      await keepStorageOnNextLoad(page);
      await gotoWorkspace(page, workspace.workspaceId);
      await waitForSidebarHydration(page);
      await setRecoveryProviderAvailability(client, workspace.repoPath, false);
      await openGlobalNewWorkspaceComposer(page);
      await expect(
        page.getByTestId("combined-model-selector").filter({ visible: true }),
      ).not.toContainText("Loading...");

      await setRecoveryProviderAvailability(client, workspace.repoPath, true);
      await expectSavedSelection(page, RECOVERY_PROVIDER, RECOVERY_MODEL);
      await expectRecoveredModelInPicker(page);
      await expectRememberedModel(page, RECOVERY_LABEL);
    } finally {
      await client.close();
      await provider.restore();
      await workspace.cleanup();
    }
  });

  for (const hostStatus of ["ready", "unavailable"] as const) {
    test(`remembers the manually selected model after two creations with a ${hostStatus} host catalog and ready project catalog`, async ({
      page,
    }) => {
      const workspace = await seedWorkspace({ repoPrefix: "model-memory-scope-" });
      const binDir = await mkdtemp(path.join(tmpdir(), "paseo-model-memory-bin-"));
      const executable = path.join(binDir, "provider-node");
      await symlink(process.execPath, executable);
      const provider = await seedModelProvider({
        id: MEMORY_PROVIDER,
        label: "Model memory diagnostic",
        extends: "pi",
        command: [executable, path.resolve("e2e/fixtures/fake-pi-rpc.mjs")],
        models: [
          { id: MEMORY_MODEL, label: MEMORY_LABEL, description: "Remembered selection diagnostic" },
        ],
      });
      const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "model-memory" });
      try {
        await prepareCatalogState(client, executable, workspace.repoPath, hostStatus);

        await gotoAppShell(page);
        await savePreferencesForNextLoad(page, null);
        await gotoWorkspace(page, workspace.workspaceId);
        await waitForSidebarHydration(page);
        await openGlobalNewWorkspaceComposer(page);
        for (const [index, select] of [chooseModel, reselectModel].entries()) {
          const count = index + 1;
          await test.step(`create workspace ${count} and return`, async () => {
            await select(page, MEMORY_PROVIDER, MEMORY_LABEL);
            await expectSavedSelection(page, MEMORY_PROVIDER, MEMORY_MODEL);
            await submitNewWorkspacePrompt(page, "Remember this model on the next workspace");
            await expect(page).toHaveURL(/\/workspace\//);
            await expectCreatedModelAgents(page, client, MEMORY_PROVIDER, MEMORY_MODEL, count);
            await openGlobalNewWorkspaceComposer(page);
            await expectSavedSelection(page, MEMORY_PROVIDER, MEMORY_MODEL);
            await expectRememberedModel(page, MEMORY_LABEL);
          });
        }
        await submitNewWorkspaceEmpty(page);
        await expect(page).toHaveURL(/\/workspace\//);
        await openGlobalNewWorkspaceComposer(page);
        await expectSavedSelection(page, MEMORY_PROVIDER, MEMORY_MODEL);
        await expectRememberedModel(page, MEMORY_LABEL);
      } finally {
        await client.close();
        await provider.restore();
        await workspace.cleanup();
        await rm(binDir, { recursive: true, force: true });
      }
    });
  }
});
