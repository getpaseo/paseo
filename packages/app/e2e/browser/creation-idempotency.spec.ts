import { gotoWorkspace } from "../support/helpers/launcher";
import { createAgentTabFromMenu, openChangesPanel } from "../support/helpers/workspace-tabs";
import { seedWorkspace } from "../support/helpers/seed-client";
import { seedMockAgentWorkspace, openAgentRoute } from "../support/helpers/mock-agent";
import { awaitAssistantMessage } from "../support/helpers/agent-stream";
import {
  forkMostRecentAssistantTurnToNewWorkspace,
  expectChatHistoryAttachment,
} from "../support/helpers/assistant-fork";
import { draftCreationKey } from "../../src/composer/draft/creation-key";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import {
  applyProfileFromPicker,
  openModelPicker,
  seedAgentProfiles,
} from "../support/helpers/agent-profiles";
import { chooseModel, reselectModel } from "../support/helpers/model-memory";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gotoAppShell } from "../support/helpers/app";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import {
  attachComposerTestImage,
  composerLocator,
  expectAttachmentPill,
  fillComposerDraft,
} from "../support/helpers/composer";
import { getServerId } from "../support/helpers/server-id";
import {
  expectOneWorkspaceWithOneAgentCreated,
  useCreationProtocol,
  type createCreationScenario,
} from "../support/helpers/creation";
import { expect, type Page } from "../support/fixtures";
import { test } from "../support/creation-fixtures";
import {
  composerError,
  dismissComposerError,
  expectComposerText,
} from "../support/helpers/composer";
import {
  delayBrowserWorkspaceCreatedResponse,
  openStartingRefPicker,
  selectBranchInPicker,
  expectPickerSelected,
  selectWorkspaceIsolation,
  connectNewWorkspaceDaemonClient,
  loadSessionMessageReaders,
  openNewWorkspaceComposer,
  selectNewWorkspaceProject,
  expectNewWorkspaceProjectSelected,
} from "../support/helpers/new-workspace";
import {
  selectLaunchOption,
  submitTerminalLaunch,
  terminalLaunchSubmit,
  expectWorkspaceOpensWithTerminalTab,
  expectTerminalOutputContains,
  seedTerminalProfiles,
  holdTerminalCreationResponse,
  pauseNextImageRead,
} from "../support/helpers/new-workspace-launch";

async function failLaunchCleanupCheckpoint(input: {
  page: Page;
  ownerKey: string;
  destinationText?: string;
  warning: string;
}): Promise<void> {
  const { page, ...options } = input;
  await page.evaluate(({ ownerKey, destinationText, warning }) => {
    const write = Storage.prototype.setItem;
    const warn = console.warn;
    console.warn = function (...args: unknown[]) {
      if (args[0] === warning) {
        write.call(localStorage, "test-launch-checkpoint-failed", "true");
        Storage.prototype.setItem = write;
        console.warn = warn;
      }
      warn.apply(this, args);
    };
    Storage.prototype.setItem = function (key, value) {
      if (key === "paseo-drafts") {
        const state = JSON.parse(value).state;
        const failedCheckpoint = destinationText
          ? Object.entries<{ input?: { text?: string } }>(state.drafts ?? {}).some(
              ([draftKey, record]) =>
                draftKey.startsWith("draft:") && record.input?.text === destinationText,
            )
          : state.creationIdByDraftKey?.[ownerKey] === null;
        if (failedCheckpoint) throw new Error("Test: launch draft checkpoint failed");
      }
      return write.call(this, key, value);
    };
  }, options);
}

test("a completed Chat opens its agent after the foreground draft handoff fails", async ({
  creation,
  page,
}, testInfo) => {
  await creation.openWorkspaceForm("local");
  const prompt = "Open the completed agent after a handoff error";
  await failLaunchCleanupCheckpoint({
    page,
    ownerKey: JSON.stringify([getServerId(), creation.workspaceDraftKey]),
    destinationText: prompt,
    warning: "[NewWorkspace] Could not hand off the completed creation",
  });
  await creation.submitPrompt(prompt, "Create");
  await creation.expectOneCreatedWorkspace();
  await creation.expectPromptVisible(prompt);
  await expect(
    page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
  ).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("test-launch-checkpoint-failed"))).toBe(
    "true",
  );
  await expect(page.getByText("Test: launch draft checkpoint failed", { exact: true })).toHaveCount(
    0,
  );
  await creation.expectAgentCount(1);
  await page.screenshot({ path: testInfo.outputPath("agent-after-handoff-failure.png") });
});

test("a completed terminal launches once when owner retirement fails", async ({
  creation,
  page,
}, testInfo) => {
  const profiles = await seedTerminalProfiles([
    {
      id: "retirement-test",
      name: "Retirement test",
      command: "/bin/sh",
      args: ["-c", "echo launch-confirmed; exec cat"],
    },
  ]);
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openWorkspaceForm("local");
    await selectLaunchOption(page, "retirement-test");
    await failLaunchCleanupCheckpoint({
      page,
      ownerKey: JSON.stringify([getServerId(), creation.workspaceDraftKey]),
      warning: "[NewWorkspace] Could not retire the completed terminal draft",
    });
    await submitTerminalLaunch(page);
    await expectWorkspaceOpensWithTerminalTab(page);
    await expectTerminalOutputContains(page, "launch-confirmed");
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("test-launch-checkpoint-failed")))
      .toBe("true");
    await expect(
      page.getByText("Test: launch draft checkpoint failed", { exact: true }),
    ).toHaveCount(0);
    const [workspace] = await creation.expectCreatedWorkspaceCount(1);
    expect(
      (
        await client.listTerminals(workspace!.workspaceDirectory, undefined, {
          workspaceId: workspace!.id,
        })
      ).terminals,
    ).toHaveLength(1);
    await page.screenshot({ path: testInfo.outputPath("terminal-after-retirement-failure.png") });
  } finally {
    await profiles.restore();
    await client.close();
  }
});

test("an uncertain background agent cannot lose its identity through a terminal launch after reload", async ({
  creation,
  startup,
  page,
}) => {
  test.setTimeout(90_000);
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openWorkspaceForm("local");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await creation.submitPrompt("Reconcile the original uncertain start", "Create");
    await delay.waitForCreateRequest();
    await creation.leaveWorkspaceForm();
    delay.release();
    // Wait for the real checkpoint before discarding the original app instance.
    await page.waitForFunction(() =>
      Object.keys(localStorage).some((key) => {
        if (!key.startsWith("draft-creation:")) return false;
        const record = JSON.parse(localStorage.getItem(key)!);
        return (
          record.workspace &&
          record.attempt?.agentRequested === true &&
          record.attempt.outcome === "pending"
        );
      }),
    );
    await creation.returnToWorkspaceForm();
    await page.reload();
    await selectLaunchOption(page, "blank");
    await submitTerminalLaunch(page);
    await expect(terminalLaunchSubmit(page)).toBeDisabled();
    const created = (await client.fetchWorkspaces()).entries.filter(
      (entry) => !before.has(entry.id),
    );
    expect(created).toHaveLength(1);
    expect(
      (
        await client.listTerminals(created[0]!.workspaceDirectory, undefined, {
          workspaceId: created[0]!.id,
        })
      ).terminals,
    ).toHaveLength(0);
    await startup.release();
    await expectWorkspaceOpensWithTerminalTab(page);
    const workspace = created[0]!;
    await expect(page).toHaveURL(new RegExp(workspace.id));
    expect(
      (
        await client.listTerminals(workspace.workspaceDirectory, undefined, {
          workspaceId: workspace.id,
        })
      ).terminals,
    ).toHaveLength(1);
    const originalAgents = async () =>
      (await client.fetchAgents()).entries.filter(
        (entry) => entry.agent.workspaceId === workspace.id,
      );
    await expect.poll(originalAgents).toHaveLength(1);
    const [original] = await originalAgents();
    await openAgentRoute(page, { workspaceId: workspace.id, agentId: original!.agent.id });
    await creation.expectPromptVisible("Reconcile the original uncertain start");
    expect(
      (await client.fetchWorkspaces()).entries
        .filter((entry) => !before.has(entry.id))
        .map((entry) => entry.id),
    ).toEqual([workspace.id]);
  } finally {
    delay.release();
    await startup.release();
    await client.close();
  }
});

const backgroundRecoveryScenarios: Array<{
  name: string;
  legacy: boolean;
  metadata: Record<string, string>;
}> = [
  { name: "modern metadata", legacy: false, metadata: { "composer-metadata.tag": "restored" } },
  { name: "legacy", legacy: true, metadata: {} },
];
for (const scenario of backgroundRecoveryScenarios) {
  test(`an edited background failure reuses its ready workspace after reload (${scenario.name})`, async ({
    creation,
    startup,
    composerMetadata,
    page,
  }) => {
    const delay = await delayBrowserWorkspaceCreatedResponse(page);
    try {
      await creation.openWorkspaceForm("local", { approvePlugins: ["composer-metadata"] });
      await composerMetadata.set(scenario.metadata);
      await creation.submitPrompt("Original background task", "Create");
      await delay.waitForCreateRequest();
      await creation.leaveWorkspaceForm();
      await startup.fail();
      delay.release();
      await expect(
        page
          .getByText(/Creation startup failed for test/)
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      await creation.expectOneCreatedWorkspace();
      const protocol = await useCreationProtocol(page, scenario.legacy);
      await creation.returnToWorkspaceForm();
      await page.reload();
      await selectWorkspaceIsolation(page, "worktree");
      await creation.submitPrompt("Edited background task", "Create");
      await expect(
        page
          .getByText(/Workspace placement has changed/)
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      await creation.expectAgentCount(0);
      await creation.expectCreatedWorkspaceCount(1);
      await selectWorkspaceIsolation(page, "local");
      await creation.submitPrompt("Edited background task", "Create");
      await creation.expectPromptVisible("Edited background task");
      await creation.expectOneCreatedWorkspace();
      await creation.expectAgentCount(1);
      await creation.expectAgentMetadata(scenario.metadata);
      protocol.expectAgentRequest();
    } finally {
      delay.release();
    }
  });
}

test("successful empty workspace creation retires its draft identity after a retirement write fails", async ({
  creation,
  page,
}, testInfo) => {
  await creation.openWorkspaceForm("local");
  const sourceOwnerKey = JSON.stringify([getServerId(), creation.workspaceDraftKey]);
  await page.evaluate((ownerKey) => {
    const write = Storage.prototype.setItem;
    const warn = console.warn;
    console.warn = function (...args: unknown[]) {
      if (args[0] === "[NewWorkspace] Could not retire the completed empty workspace draft") {
        write.call(localStorage, "test-empty-retirement-failed", "true");
        Storage.prototype.setItem = write;
        console.warn = warn;
      }
      warn.apply(this, args);
    };
    Storage.prototype.setItem = function (key, value) {
      if (
        key === "paseo-drafts" &&
        JSON.parse(value).state?.creationIdByDraftKey?.[ownerKey] === null
      )
        throw new Error("Test: empty workspace owner retirement failed");
      return write.call(this, key, value);
    };
  }, sourceOwnerKey);
  await creation.submitRepeatedly("Create");
  await expect(page).toHaveURL(/\/workspace\//);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("test-empty-retirement-failed")))
    .toBe("true");
  await expect(page.getByText(/Test: empty workspace owner retirement failed/)).toHaveCount(0);
  await page.waitForFunction(
    (ownerKey) =>
      JSON.parse(localStorage.getItem("paseo-drafts") ?? "{}").state?.creationIdByDraftKey?.[
        ownerKey
      ] === null,
    sourceOwnerKey,
  );
  await waitForSidebarHydration(page);
  await page.screenshot({
    path: testInfo.outputPath("empty-workspace-after-retirement-failure.png"),
  });
  const firstWorkspaceUrl = page.url();
  await creation.returnToWorkspaceForm();
  await page.reload();
  await creation.submitRepeatedly("Create");
  await expect(page).toHaveURL(/\/workspace\//);
  expect(page.url()).not.toBe(firstWorkspaceUrl);
  await creation.returnToWorkspaceForm();
  await page.reload();
  await creation.submitPrompt("Chat after two empty workspaces", "Create");
  await creation.expectPromptVisible("Chat after two empty workspaces");
});

for (const isolation of ["local", "worktree"] as const) {
  test(`repeated Create clicks before a render create only one ${isolation} workspace`, async ({
    creation,
  }) => {
    await creation.openWorkspaceForm(isolation);
    await creation.submitRepeatedly("Create");
    await creation.expectOneCreatedWorkspace();
  });
}

test("repeated Send clicks before a render create only one agent", async ({ creation }) => {
  await creation.openAgentDraft();
  await creation.submitRepeatedly("Send message", "Start exactly one agent for this prompt.");
  await creation.expectPromptVisible();
  await creation.expectAgentCount(1);
});

test("retrying the app's agent creation returns the same agent for every attempt", async ({
  creation,
  agentRetries,
}) => {
  await creation.openAgentDraft();
  await creation.submitPrompt("Start exactly one agent for this prompt.");
  expect(new Set(await agentRetries.completedAgentIds()).size).toBe(1);
  await creation.expectAgentCount(1);
});

test("the first prompt still names an agent created with a receipt", async ({ creation }) => {
  await creation.openAgentDraft();
  await creation.submitPrompt("Name this new agent from its first prompt.");
  await creation.expectPromptVisible();
  await creation.expectAgentTitle("Name this new agent from its first prompt.");
});

test("reconnecting after a lost creation response recovers the agent and initial message", async ({
  creation,
  promptRetry,
}) => {
  await creation.openAgentDraft();
  promptRetry.holdAcknowledgement();
  await creation.submitPrompt("Deliver this initial prompt once.");
  await promptRetry.waitForDeliveredPrompt();
  await promptRetry.disconnectAndReconnect();
  await promptRetry.expectSameAgentAndMessage();
  await creation.expectAgentCount(1);
});

test("a remounted draft reconciles its original creation after reconnect", async ({
  creation,
  promptRetry,
}) => {
  await creation.openAgentDraft();
  promptRetry.holdAcknowledgement();
  await creation.submitPrompt("Deliver this initial prompt once.");
  await promptRetry.waitForDeliveredPrompt();
  await creation.evictAndReturnToDraft();
  await creation.expectPromptVisible("Deliver this initial prompt once.");
  await promptRetry.disconnectAndReconnect();
  await promptRetry.expectSameAgentAndMessage();
  await creation.expectAgentCount(1);
});

test("repeated new-workspace prompt submissions create one workspace and one agent", async ({
  creation,
}) => {
  await creation.openWorkspaceForm("local");
  await creation.submitRepeatedly("Create", "Start one agent in one new workspace.");
  await creation.expectPromptVisible();
  await creation.expectOneCreatedWorkspace();
  await creation.expectAgentCount(1);
});

test("reopening a pending new-workspace draft creates one workspace and one agent", async ({
  page,
  workspaceProvision,
}, testInfo) => {
  test.setTimeout(120_000);
  const project = await seedWorkspace({ repoPrefix: "creation-remount-" });
  const gate = await installDaemonWebSocketGate(page);
  const prompt = "Start one agent in one new workspace after reopening the draft.";
  try {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, project);
    await selectWorkspaceIsolation(page, "local");
    const draftUrl = page.url();
    await workspaceProvision.hold();
    await fillComposerDraft(page, prompt);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect
      .poll(() => gate.getClientRequestCount("workspace.create.request"), { timeout: 30_000 })
      .toBe(1);

    await page.locator('[data-testid^="sidebar-workspace-row-"]').first().click();
    await expect(page).toHaveURL(/\/workspace\//, { timeout: 30_000 });
    await openNewWorkspaceComposer(page, project);
    expect(page.url()).toBe(draftUrl);
    await expectComposerText(page.getByRole("textbox", { name: "Message agent..." }), prompt, {
      timeout: 30_000,
    });
    await expect(page.getByRole("button", { name: "Create", exact: true })).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath("pending-workspace-create.png") });
    await workspaceProvision.release();
    await gate.waitForServerMessage("workspace.create.response", 1);

    await expectOneWorkspaceWithOneAgentCreated(project);
    expect(gate.getClientRequestCount("workspace.create.request")).toBe(1);
  } finally {
    await workspaceProvision.release();
    gate.restore();
    await project.cleanup();
  }
});

test("separate drafts can intentionally create two agents in the same workspace", async ({
  creation,
  delayedCreation,
}) => {
  await creation.openAgentDraft();
  await creation.submitPrompt("Start the first agent.");
  await creation.expectPromptVisible("Start the first agent.");
  await delayedCreation.waitForDelayedCreatedStatus();
  await creation.startAnotherDraft();
  await creation.submitPrompt("Start the second agent.");
  await creation.expectPromptVisible("Start the second agent.");
  await delayedCreation.waitForDelayedCreatedStatus();
  delayedCreation.release();
  await creation.expectAgentCount(2);
});

test("new workspace navigation and optimistic prompt precede agent initialization", async ({
  creation,
  startup,
  delayedCreation,
}) => {
  await creation.openWorkspaceForm("worktree");
  await creation.submitPrompt("Show this prompt while the agent is starting.", "Create");
  await creation.expectAgentStillStarting();
  delayedCreation.expectSingleWorkspaceIntent();
  delayedCreation.release();
  await startup.release();
  await creation.expectOneCreatedWorkspace();
  await creation.expectAgentCount(1);
});

for (const scenario of [
  { suffix: "", prepare: async () => {} },
  {
    suffix: " after remount",
    prepare: async (creation: Awaited<ReturnType<typeof createCreationScenario>>) =>
      creation.evictAndReturnToDraft(),
  },
]) {
  test(`retrying failed agent initialization preserves its workspace${scenario.suffix}`, async ({
    creation,
    startup,
    page,
  }) => {
    await creation.openWorkspaceForm("local");
    await creation.submitPrompt("Retry this workspace and agent together.", "Create");
    await creation.expectAgentStillStarting();
    await startup.fail();
    await creation.expectStartupFailure();
    await expect(page.getByTestId("app-toast")).toHaveCount(0);
    await creation.expectOneCreatedWorkspace();
    await scenario.prepare(creation);
    await creation.submitPrompt("Retry this workspace and agent together.");
    await creation.expectAgentCount(1);
  });

  test(`an edited prompt after failed agent initialization starts the agent in its workspace${scenario.suffix}`, async ({
    creation,
    startup,
    page,
  }) => {
    await creation.openWorkspaceForm("local");
    await creation.submitPrompt("Start the original task.", "Create");
    await creation.expectAgentStillStarting();
    await startup.fail();
    await creation.expectStartupFailure();
    await creation.expectOneCreatedWorkspace();
    await scenario.prepare(creation);
    await creation.submitPrompt("Start the edited task.");
    await creation.expectPromptVisible("Start the edited task.");
    await creation.expectOneCreatedWorkspace();
    await creation.expectAgentCount(1);
    await expect(page.getByText(/request_key_conflict/)).toHaveCount(0);
  });
}

test("retrying failed agent initialization keeps the plugin metadata set on New workspace", async ({
  creation,
  startup,
  composerMetadata,
}) => {
  await creation.openWorkspaceForm("local", { approvePlugins: ["composer-metadata"] });
  await composerMetadata.set({ "composer-metadata.tag": "kept" });
  await creation.submitPrompt("Start the tagged task.", "Create");
  await creation.expectAgentStillStarting();
  await startup.fail();
  await creation.expectStartupFailure();
  await creation.expectOneCreatedWorkspace();
  await creation.submitPrompt("Start the tagged task.");
  await creation.expectAgentCount(1);
  await creation.expectAgentMetadata({ "composer-metadata.tag": "kept" });
});

test("an edited agent draft starts after its first start failed", async ({
  creation,
  startup,
  page,
}) => {
  await creation.openAgentDraft();
  await startup.fail();
  await creation.submitPrompt("Start the original task.");
  await creation.expectStartupFailure();
  await creation.submitPrompt("Start the edited task.");
  await creation.expectPromptVisible("Start the edited task.");
  await creation.expectAgentCount(1);
  await expect(page.getByText(/request_key_conflict/)).toHaveCount(0);
});

test("a dismissed agent draft error stays gone and the next failure shows", async ({
  creation,
  startup,
  page,
}) => {
  await creation.openAgentDraft();

  await startup.fail();
  await creation.submitPrompt("Start the original task.");
  await expect(composerError(page)).toContainText("Creation startup failed for test");
  await dismissComposerError(page);

  await startup.fail();
  await creation.submitPrompt("Start the edited task.");
  await expect(composerError(page)).toContainText("Creation startup failed for test");
});

test("a dismissed New workspace error stays gone and the next failure shows", async ({
  creation,
  workspaceProvision,
  page,
}) => {
  await creation.openWorkspaceForm("local");

  await workspaceProvision.fail();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(composerError(page)).toContainText("Workspace provisioning failed for test");
  await dismissComposerError(page);

  await workspaceProvision.fail();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(composerError(page)).toContainText("Workspace provisioning failed for test");
});

test("editing a New workspace with an uncertain provisioning failure cannot create a duplicate", async ({
  page,
}) => {
  // An empty git repository naturally rejects worktree creation before workspace_ready.
  const repoDir = mkdtempSync(path.join(tmpdir(), "paseo-empty-git-ws-"));
  execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  const client = await connectNewWorkspaceDaemonClient();
  let projectId: string | null = null;
  try {
    const seeded = await client.createWorkspace({
      source: { kind: "directory", path: repoDir },
    });
    if (!seeded.workspace) throw new Error(seeded.error ?? "Failed to seed empty git project");
    projectId = seeded.workspace.projectId;
    const listed = await client.listProjects();
    const project = listed.projects.find((entry) => entry.projectId === projectId);
    if (!project?.projectKey) throw new Error("Seeded project has no projectKey");

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, {
      projectKey: project.projectKey,
      projectDisplayName: seeded.workspace.projectDisplayName ?? project.projectDisplayName,
    });
    await selectWorkspaceIsolation(page, "worktree");
    await fillComposerDraft(page, "Start original worktree task.");
    await page.getByRole("button", { name: "Create", exact: true }).click();

    await expect(composerError(page)).toContainText("Unable to resolve repository default branch");
    // The failure renders once in the composer alert, not duplicated in a top toast.
    await expect(page.getByText("Unable to resolve repository default branch")).toHaveCount(1);

    await selectWorkspaceIsolation(page, "local");
    await fillComposerDraft(page, "hi");
    await page.getByRole("button", { name: "Create", exact: true }).click();

    await expect(composerError(page)).toContainText("The previous start may still be running.");
    await expect(page.getByText(/request_key_conflict/)).toHaveCount(0);
    expect(
      (await client.fetchWorkspaces()).entries
        .filter((entry) => entry.projectId === projectId)
        .map((entry) => entry.id),
    ).toEqual([seeded.workspace.id]);
  } finally {
    if (projectId) await client.removeProject(projectId).catch(() => undefined);
    await client.close();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("switching only the launch target after a failed New workspace creation starts a new workspace", async ({
  creation,
  page,
}) => {
  const profiles = await seedTerminalProfiles([
    {
      id: "promptless-shell",
      name: "Promptless Shell",
      command: "sh",
      args: ["-c", "echo ready; sleep 5"],
      promptArg: "none",
    },
  ]);
  let restoreDirectory: (() => void) | undefined;
  try {
    await creation.openWorkspaceForm("local");
    const directory = new URL(page.url()).searchParams.get("dir");
    if (!directory) throw new Error("Workspace form has no project directory");
    const displaced = `${directory}-temporarily-missing`;
    // Missing source is a conclusive rejection; a generic provisioning error can be uncertain.
    renameSync(directory, displaced);
    restoreDirectory = () => renameSync(displaced, directory);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(
      page.getByTestId("composer-error").filter({ visible: true }).first(),
    ).toContainText("Directory not found");
    restoreDirectory();
    restoreDirectory = undefined;

    await selectLaunchOption(page, "promptless-shell");
    await submitTerminalLaunch(page);
    await creation.expectOneCreatedWorkspace();
    await expect(
      page.locator('[data-testid^="workspace-tab-terminal_"]').filter({ visible: true }).first(),
    ).toBeVisible();
  } finally {
    restoreDirectory?.();
    await profiles.restore();
  }
});

test("failing New workspace creation after switching workspaces shows an error toast", async ({
  creation,
  workspaceProvision,
  page,
}) => {
  await creation.openWorkspaceForm("local");
  await workspaceProvision.hold();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.locator('[data-testid^="sidebar-workspace-row-"]').first().click();
  await expect(page).toHaveURL(/\/workspace\//);

  await workspaceProvision.fail();
  await expect(page.getByTestId("app-toast")).toContainText(
    "Workspace provisioning failed for test",
  );
});

for (const entry of [
  {
    name: "agent draft",
    open: (creation: Awaited<ReturnType<typeof createCreationScenario>>) =>
      creation.openAgentDraft(),
    button: "Send message",
    settled: async (_creation: Awaited<ReturnType<typeof createCreationScenario>>) => {},
  },
  {
    name: "new workspace",
    open: (creation: Awaited<ReturnType<typeof createCreationScenario>>) =>
      creation.openWorkspaceForm("local"),
    button: "Create",
    settled: (creation: Awaited<ReturnType<typeof createCreationScenario>>) =>
      creation.expectOneCreatedWorkspace(),
  },
]) {
  test(`${entry.name} becomes an agent tab when the first prompt is rejected`, async ({
    creation,
    promptRejection,
    page,
  }, testInfo) => {
    void promptRejection;
    const prompt =
      "Continue the attached conversation.\n" + "Earlier conversation context.\n".repeat(100);
    await entry.open(creation);
    await creation.submitPrompt(prompt, entry.button);
    await entry.settled(creation);
    await creation.expectCreatedAgentError();
    await creation.expectPromptBeforeError(prompt);
    await page.screenshot({
      path: testInfo.outputPath("created-agent-prompt-error.png"),
    });
    await creation.reloadAgent();
    await creation.expectPromptBeforeError(prompt);
    await creation.submitPrompt("emit 1 coalesced agent stream updates for a corrected prompt.");
    await creation.expectPromptVisible(
      "emit 1 coalesced agent stream updates for a corrected prompt.",
    );
    await creation.expectAssistantReply();
    await creation.expectAgentCount(1);
    await expect(page.getByText("agent_request_key_conflict", { exact: true })).toHaveCount(0);
  });
}

for (const outcome of ["completed", "failed"] as const) {
  test(`a handed-off workspace receipt reconciles after reload when startup ${outcome}`, async ({
    creation,
    startup,
    page,
  }) => {
    test.setTimeout(90_000);
    const frames = await loadSessionMessageReaders();
    const receipts: string[] = [];
    page.on("websocket", (socket) =>
      socket.on("framesent", ({ payload }) => {
        const request = frames.client(payload);
        if (request?.type === "creation.subscribe.request" && request.kind === "workspace")
          receipts.push(request.idempotencyKey);
      }),
    );
    const client = await connectNewWorkspaceDaemonClient();
    try {
      await creation.openWorkspaceForm("local");
      const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
      await creation.submitPrompt("Original handed-off task", "Create");
      await creation.expectAgentStillStarting();
      await page.reload();
      if (outcome === "failed") await startup.fail();
      else await startup.release();
      const prompt =
        outcome === "failed" ? "Corrected handed-off task" : "Original handed-off task";
      await creation.submitPrompt(prompt);
      await creation.expectPromptVisible(prompt);
      expect(receipts).toHaveLength(1);
      const created = (await client.fetchWorkspaces()).entries.filter(
        (entry) => !before.has(entry.id),
      );
      expect(created).toHaveLength(1);
      await expect
        .poll(async () =>
          (await client.fetchAgents()).entries.filter(
            (entry) => entry.agent.workspaceId === created[0]!.id,
          ),
        )
        .toHaveLength(1);
    } finally {
      await startup.release();
      await client.close();
    }
  });
}

test("chat admission keeps its prepared ID when a late terminal retires it during image upload", async ({
  creation,
  startup,
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const terminal = await holdTerminalCreationResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  let imageRead: Awaited<ReturnType<typeof pauseNextImageRead>> | undefined;
  try {
    await creation.openWorkspaceForm("local");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await fillComposerDraft(page, "Prepared chat with image");
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await selectLaunchOption(page, "blank");
    await submitTerminalLaunch(page);
    await terminal.wait();
    const scopeKey = JSON.stringify([getServerId(), creation.workspaceDraftKey]);
    const preparedId = await page.evaluate(
      (key) =>
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] as string,
      scopeKey,
    );
    await creation.leaveWorkspaceForm();
    await creation.returnToWorkspaceForm();
    await selectLaunchOption(page, "chat");
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    imageRead = await pauseNextImageRead(page);
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await imageRead.wait();
    terminal.release();
    await page.waitForFunction(
      (key) =>
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] === null,
      scopeKey,
    );
    await imageRead.release();
    await creation.expectAgentStillStarting();
    const operation = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(`draft-creation:${key}`)!),
      JSON.stringify([getServerId(), preparedId]),
    );
    expect(operation.attempt.kind).toBe("agent");
    const created = (await client.fetchWorkspaces()).entries.filter(
      (entry) => !before.has(entry.id),
    );
    expect(created).toHaveLength(1);
    await page.reload();
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await startup.release();
    await creation.submitPrompt("Prepared chat with image");
    await creation.expectPromptVisible("Prepared chat with image");
    expect(
      (await client.fetchWorkspaces()).entries
        .filter((entry) => !before.has(entry.id))
        .map((entry) => entry.id),
    ).toEqual([created[0]!.id]);
    expect(
      (await client.fetchAgents()).entries.filter(
        (entry) => entry.agent.workspaceId === created[0]!.id,
      ),
    ).toHaveLength(1);
    await page.screenshot({ path: testInfo.outputPath("chat-retry-after-terminal.png") });
  } finally {
    terminal.release();
    await imageRead?.release();
    await startup.release();
    await client.close();
  }
});

test("a completed background Chat consumes its original text and image across a failed retirement write", async ({
  creation,
  startup,
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  const prompt = "Background launch with one image";
  try {
    await creation.openWorkspaceForm("local");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await fillComposerDraft(page, prompt);
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await delay.waitForCreateRequest();
    await creation.leaveWorkspaceForm();
    delay.release();
    const ownerKey = JSON.stringify([getServerId(), creation.workspaceDraftKey]);
    await failLaunchCleanupCheckpoint({
      page,
      ownerKey,
      warning: "[NewWorkspace] Could not clean up the completed creation",
    });
    await startup.release();
    await page.waitForFunction(
      (key) =>
        localStorage.getItem("test-launch-checkpoint-failed") === "true" &&
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] === null,
      ownerKey,
    );
    await creation.returnToWorkspaceForm();
    await page.reload();
    await expect(composerLocator(page)).toBeVisible();
    await expectComposerText(page, "");
    await expect(page.getByTestId("composer-image-attachment-pill")).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("background-chat-consumed.png") });
    const created = (await client.fetchWorkspaces()).entries.filter(
      (entry) => !before.has(entry.id),
    );
    expect(created).toHaveLength(1);
    await gotoWorkspace(page, created[0]!.id);
    await creation.expectPromptVisible(prompt);
    expect(
      (await client.fetchAgents()).entries.filter(
        (entry) => entry.agent.workspaceId === created[0]!.id,
      ),
    ).toHaveLength(1);
  } finally {
    delay.release();
    await startup.release();
    await client.close();
  }
});

test("a completed background creation releases its identity when cleanup storage fails and preserves a newer prompt across reload", async ({
  creation,
  startup,
  page,
}, testInfo) => {
  test.setTimeout(90_000);
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openWorkspaceForm("local");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await creation.submitPrompt("Original background idea", "Create");
    await delay.waitForCreateRequest();
    await creation.leaveWorkspaceForm();
    delay.release();
    await page.waitForFunction(() =>
      Object.keys(localStorage).some((key) => {
        if (!key.startsWith("draft-creation:")) return false;
        const record = JSON.parse(localStorage.getItem(key)!);
        return record.workspace && record.attempt?.outcome === "pending";
      }),
    );
    await creation.returnToWorkspaceForm();
    await fillComposerDraft(page, "A newer independent idea");
    const sourceOwnerKey = JSON.stringify([getServerId(), creation.workspaceDraftKey]);
    await page.evaluate((ownerKey) => {
      const write = Storage.prototype.setItem;
      const warn = console.warn;
      let retryAllowed = false;
      console.warn = function (...args: unknown[]) {
        if (args[0] === "[NewWorkspace] Could not clean up the completed creation") {
          retryAllowed = true;
          console.warn = warn;
        }
        warn.apply(this, args);
      };
      Storage.prototype.setItem = function (key, value) {
        if (key === "draft-workspace-context") {
          const draft = JSON.parse(this.getItem("paseo-drafts") ?? "{}");
          if (!retryAllowed && draft.state?.creationIdByDraftKey[ownerKey] === null)
            throw new Error("Test: background creation cleanup checkpoint failed");
          if (retryAllowed) {
            write.call(this, "test-creation-cleanup", "retried");
            Storage.prototype.setItem = write;
          }
        }
        return write.call(this, key, value);
      };
    }, sourceOwnerKey);
    await startup.release();
    await page.waitForFunction(() => localStorage.getItem("test-creation-cleanup") === "retried");
    await expect(page.getByText(/Test: background creation cleanup checkpoint failed/)).toHaveCount(
      0,
    );
    await page.waitForFunction(
      (key) =>
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] === null,
      JSON.stringify([getServerId(), creation.workspaceDraftKey]),
    );
    await page.reload();
    await expect(
      page.getByRole("textbox", { name: "Message agent..." }).filter({ visible: true }).first(),
    ).toHaveText("A newer independent idea");
    await page.screenshot({ path: testInfo.outputPath("background-cleanup-preserved-draft.png") });
    await creation.submitPrompt("A newer independent idea", "Create");
    await creation.expectPromptVisible("A newer independent idea");
    const workspaces = (await client.fetchWorkspaces()).entries.filter(
      (entry) => !before.has(entry.id),
    );
    expect(workspaces).toHaveLength(2);
    const agents = (await client.fetchAgents()).entries.filter((entry) =>
      workspaces.some((workspace) => workspace.id === entry.agent.workspaceId),
    );
    expect(agents).toHaveLength(2);
    expect(new Set(agents.map((entry) => entry.agent.workspaceId)).size).toBe(2);
  } finally {
    delay.release();
    await startup.release();
    await client.close();
  }
});

for (const target of ["terminal", "empty"] as const) {
  test(`successful ${target} reuse after conclusive Chat startup failure retires the identity across reload`, async ({
    creation,
    startup,
    page,
  }) => {
    test.setTimeout(90_000);
    const delay = await delayBrowserWorkspaceCreatedResponse(page);
    const client = await connectNewWorkspaceDaemonClient();
    try {
      await creation.openWorkspaceForm("local");
      const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
      await creation.submitPrompt("Original failed Chat task", "Create");
      await delay.waitForCreateRequest();
      await creation.leaveWorkspaceForm();
      await startup.fail();
      delay.release();
      await expect(
        page
          .getByText(/Creation startup failed for test/)
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      const original = (await client.fetchWorkspaces()).entries.filter(
        (entry) => !before.has(entry.id),
      );
      expect(original).toHaveLength(1);
      expect(
        (await client.fetchAgents()).entries.filter(
          (entry) => entry.agent.workspaceId === original[0]!.id,
        ),
      ).toHaveLength(0);
      await creation.returnToWorkspaceForm();
      await page.reload();
      if (target === "terminal") {
        await selectLaunchOption(page, "blank");
        await submitTerminalLaunch(page);
      } else {
        await fillComposerDraft(page, "");
        await page.getByRole("button", { name: "Create", exact: true }).click();
      }
      await creation.expectOneCreatedWorkspace();
      await page.waitForFunction(
        (key) =>
          JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] ===
          null,
        JSON.stringify([getServerId(), creation.workspaceDraftKey]),
      );
      await creation.returnToWorkspaceForm();
      await page.reload();
      await selectLaunchOption(page, "chat");
      await creation.submitPrompt(`Independent Chat after ${target}`, "Create");
      await creation.expectPromptVisible(`Independent Chat after ${target}`);
      const workspaces = (await client.fetchWorkspaces()).entries.filter(
        (entry) => !before.has(entry.id),
      );
      expect(workspaces).toHaveLength(2);
      const fresh = workspaces.find((entry) => entry.id !== original[0]!.id)!;
      const createdIds = new Set(workspaces.map((workspace) => workspace.id));
      await expect
        .poll(async () =>
          (await client.fetchAgents()).entries
            .filter((entry) => createdIds.has(entry.agent.workspaceId ?? ""))
            .map((entry) => entry.agent.workspaceId),
        )
        .toEqual([fresh.id]);
    } finally {
      delay.release();
      await startup.release();
      await client.close();
    }
  });
}

for (const isolation of ["local", "worktree"] as const) {
  test(`repeated empty ${isolation} Create clicks provision once on a legacy host without workspace receipts`, async ({
    creation,
    page,
  }) => {
    await useCreationProtocol(page, true, { workspaceRequestReceipts: false });
    await creation.openWorkspaceForm(isolation);
    await creation.submitRepeatedly("Create");
    await creation.expectOneCreatedWorkspace();
    await page.reload();
    await creation.expectOneCreatedWorkspace();
  });
}

for (const outcome of ["failed", "completed"] as const) {
  test(`an edited source draft reconciles its pending workspace receipt after reload when startup ${outcome}`, async ({
    creation,
    startup,
    page,
  }) => {
    test.setTimeout(90_000);
    const delay = await delayBrowserWorkspaceCreatedResponse(page);
    const client = await connectNewWorkspaceDaemonClient();
    try {
      await creation.openWorkspaceForm("local");
      const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
      await creation.submitPrompt("Original source task before reload", "Create");
      await delay.waitForCreateRequest();
      await creation.leaveWorkspaceForm();
      delay.release();
      await page.waitForFunction(() =>
        Object.keys(localStorage).some((key) => {
          if (!key.startsWith("draft-creation:")) return false;
          const record = JSON.parse(localStorage.getItem(key)!);
          return (
            record.workspace &&
            record.attempt?.kind === "workspace" &&
            record.attempt.outcome === "pending"
          );
        }),
      );
      await creation.returnToWorkspaceForm();
      await page.reload();
      await reselectModel(page, "mock", "Ten second stream");
      if (outcome === "failed") await startup.fail();
      else await startup.release();
      await creation.submitPrompt("Corrected source task after reload", "Create");
      if (outcome === "failed") {
        await creation.expectPromptVisible("Corrected source task after reload");
      } else {
        await expect(
          page
            .getByText(
              "The previous start may still be running. Check your workspaces and agents before starting another.",
            )
            .filter({ visible: true })
            .first(),
        ).toBeVisible();
      }
      const workspaces = (await client.fetchWorkspaces()).entries.filter(
        (entry) => !before.has(entry.id),
      );
      expect(workspaces).toHaveLength(1);
      await expect
        .poll(
          async () =>
            (await client.fetchAgents()).entries.filter(
              (entry) => entry.agent.workspaceId === workspaces[0]!.id,
            ).length,
        )
        .toBe(1);
    } finally {
      delay.release();
      await startup.release();
      await client.close();
    }
  });
}

test("an edited standalone agent draft observes its pending receipt after reload before retrying a failed startup", async ({
  creation,
  startup,
  page,
}) => {
  const client = await connectNewWorkspaceDaemonClient();
  try {
    const before = new Set((await client.fetchAgents()).entries.map((entry) => entry.agent.id));
    await creation.openAgentDraft();
    await creation.submitPrompt("Original standalone task");
    await page.waitForFunction(() =>
      Object.keys(localStorage).some((key) => {
        if (!key.startsWith("draft-creation:")) return false;
        const record = JSON.parse(localStorage.getItem(key)!);
        return record.attempt?.kind === "agent" && record.attempt.outcome === "pending";
      }),
    );
    await page.reload();
    await reselectModel(page, "mock", "Ten second stream");
    await startup.fail();
    await creation.submitPrompt("Corrected standalone task");
    await creation.expectPromptVisible("Corrected standalone task");
    // Reload destroyed the original request's page; verify committed agents through the daemon.
    await expect
      .poll(
        async () =>
          (await client.fetchAgents()).entries.filter(
            (entry) => Boolean(entry.agent.workspaceId) && !before.has(entry.agent.id),
          ).length,
      )
      .toBe(1);
    await expect(page.getByText(/request_key_conflict/)).toHaveCount(0);
  } finally {
    await startup.release();
    await client.close();
  }
});

for (const outcome of ["failed", "completed"] as const) {
  test(`an edited source draft recovers its workspace receipt when reload loses readiness (${outcome})`, async ({
    creation,
    startup,
    page,
  }) => {
    test.setTimeout(90_000);
    const delay = await delayBrowserWorkspaceCreatedResponse(page);
    const client = await connectNewWorkspaceDaemonClient();
    try {
      await creation.openWorkspaceForm("local");
      const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
      await creation.submitPrompt("Original task before any ready checkpoint", "Create");
      await delay.waitForCreateRequest();
      await creation.leaveWorkspaceForm();
      await page.waitForFunction(() =>
        Object.keys(localStorage).some((key) => {
          if (!key.startsWith("draft-creation:")) return false;
          const record = JSON.parse(localStorage.getItem(key)!);
          return (
            !record.workspace &&
            record.attempt?.kind === "workspace" &&
            record.attempt.outcome === "pending"
          );
        }),
      );
      await creation.returnToWorkspaceForm();
      await page.reload();
      delay.release({ discard: true });
      await reselectModel(page, "mock", "Ten second stream");
      if (outcome === "failed") await startup.fail();
      else await startup.release();
      await creation.submitPrompt("Edited task after lost readiness", "Create");
      if (outcome === "failed")
        await creation.expectPromptVisible("Edited task after lost readiness");
      else
        await expect(
          page
            .getByText(
              "The previous start may still be running. Check your workspaces and agents before starting another.",
            )
            .filter({ visible: true })
            .first(),
        ).toBeVisible();
      const workspaces = (await client.fetchWorkspaces()).entries.filter(
        (entry) => !before.has(entry.id),
      );
      expect(workspaces).toHaveLength(1);
      await expect
        .poll(
          async () =>
            (await client.fetchAgents()).entries.filter(
              (entry) => entry.agent.workspaceId === workspaces[0]!.id,
            ).length,
        )
        .toBe(1);
    } finally {
      delay.release({ discard: true });
      await startup.release();
      await client.close();
    }
  });
}

test("a retired explicit fork route uses a fresh creation scope when revisited after completion", async ({
  creation,
  page,
}) => {
  const client = await connectNewWorkspaceDaemonClient();
  const routeDraftId = "draft_explicit_fork_retry";
  try {
    await creation.openWorkspaceForm("local");
    const url = new URL(page.url());
    url.searchParams.set("draftId", routeDraftId);
    const route = `${url.pathname}${url.search}`;
    await page.goto(route);
    await selectWorkspaceIsolation(page, "local");
    await reselectModel(page, "mock", "Ten second stream");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await creation.submitPrompt("Original explicit fork idea", "Create");
    await creation.expectPromptVisible("Original explicit fork idea");
    const scopeKey = JSON.stringify([getServerId(), `new-workspace:draft:${routeDraftId}`]);
    await page.waitForFunction(
      (key) =>
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] === null,
      scopeKey,
    );
    await page.goto(route);
    await reselectModel(page, "mock", "Ten second stream");
    await creation.submitPrompt("A newer explicit fork idea", "Create");
    await creation.expectPromptVisible("A newer explicit fork idea");
    const workspaces = (await client.fetchWorkspaces()).entries.filter(
      (entry) => !before.has(entry.id),
    );
    expect(workspaces).toHaveLength(2);
    const ids = new Set(workspaces.map((workspace) => workspace.id));
    await expect
      .poll(
        async () =>
          (await client.fetchAgents()).entries.filter((entry) =>
            ids.has(entry.agent.workspaceId ?? ""),
          ).length,
      )
      .toBe(2);
  } finally {
    await client.close();
  }
});

test("an explicit local draft retains the pre-upgrade workspace key encoding without admission storage", async ({
  creation,
  startup,
  page,
}) => {
  const client = await connectNewWorkspaceDaemonClient();
  const routeDraftId = "draft_upgrade_workspace_key";
  const prompt = "Recover the pre-upgrade local start";
  const frames = await loadSessionMessageReaders();
  const submissions: Array<{ key: string | undefined; expected: string }> = [];
  let suppressReadiness = true;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      const message = frames.client(frame);
      if (message?.type === "workspace.create.request") {
        const {
          type: _type,
          requestId: _requestId,
          subscribe: _subscribe,
          idempotencyKey,
          ...request
        } = message;
        // Wire validation adds empty labels; this draft did not submit labels.
        const { labels: _labels, ...agent } = request.agent!;
        submissions.push({
          key: idempotencyKey,
          expected: draftCreationKey(routeDraftId, {
            request: { ...request, agent },
            launchTarget: { kind: "chat" },
          }),
        });
      }
      server.send(frame);
    });
    server.onMessage((frame) => {
      const message = frames.server(frame);
      if (
        suppressReadiness &&
        (message?.type === "workspace.create.update" ||
          message?.type === "workspace.create.response")
      )
        return;
      browser.send(frame);
    });
  });
  try {
    await creation.openWorkspaceForm("local");
    const url = new URL(page.url());
    url.searchParams.set("draftId", routeDraftId);
    await page.goto(`${url.pathname}${url.search}`);
    await reselectModel(page, "mock", "Ten second stream");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await creation.submitPrompt(prompt, "Create");
    await expect.poll(() => submissions.length).toBe(1);
    expect(submissions[0]!.key).toBe(submissions[0]!.expected);
    await expect
      .poll(
        async () =>
          (await client.fetchWorkspaces()).entries.filter((entry) => !before.has(entry.id)).length,
      )
      .toBe(1);
    await page.waitForFunction(
      (text) => localStorage.getItem("paseo-drafts")?.includes(text),
      prompt,
    );
    await page.evaluate(() => {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith("draft-creation:")) localStorage.removeItem(key);
      }
    });
    suppressReadiness = false;
    await page.reload();
    await reselectModel(page, "mock", "Ten second stream");
    await creation.submitPrompt(prompt, "Create");
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions.map((submission) => submission.key)).toEqual([
      submissions[0]!.expected,
      submissions[0]!.expected,
    ]);
    await startup.release();
    await creation.expectPromptVisible(prompt);
    const created = (await client.fetchWorkspaces()).entries.filter(
      (entry) => !before.has(entry.id),
    );
    expect(created).toHaveLength(1);
    expect(
      (await client.fetchAgents()).entries.filter(
        (entry) => entry.agent.workspaceId === created[0]!.id,
      ),
    ).toHaveLength(1);
  } finally {
    await startup.release();
    await client.close();
  }
});

test("an ordinary draft recovers its completed workspace with the submitted profile and image after reload", async ({
  creation,
  startup,
  page,
}) => {
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  const prompt = "Recover this saved image without another upload identity";
  const frames = await loadSessionMessageReaders();
  const systemPrompt = "Keep the submitted profile instruction";
  const profile = await seedAgentProfiles([
    {
      id: "agent_profile_e2e_recovery",
      name: "Recovery profile",
      provider: "mock",
      model: "ten-second-stream",
      modeId: "load-test",
      systemPrompt,
    },
  ]);
  let uploads = 0;
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (frames.client(payload)?.type === "file.upload.request") uploads += 1;
    });
  });
  try {
    await creation.openWorkspaceForm("local");
    const before = new Set((await client.fetchWorkspaces()).entries.map((entry) => entry.id));
    await openModelPicker(page);
    await applyProfileFromPicker(page, "Recovery profile");
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await creation.submitPrompt(prompt, "Create");
    await delay.waitForCreateRequest();
    expect(delay.agentRequests[0]?.config.systemPrompt).toBe(systemPrompt);
    await creation.leaveWorkspaceForm();
    delay.release();
    await page.waitForFunction(() =>
      Object.keys(localStorage).some(
        (key) =>
          key.startsWith("draft-creation:") && JSON.parse(localStorage.getItem(key)!).workspace,
      ),
    );
    await creation.returnToWorkspaceForm();
    await page.reload();
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await startup.release();
    await expect
      .poll(
        async () =>
          (await client.fetchAgents()).entries.filter(
            (entry) => !before.has(entry.agent.workspaceId ?? ""),
          ).length,
      )
      .toBe(1);
    await creation.submitPrompt(prompt, "Create");
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    await creation.expectPromptVisible(prompt);
    expect(uploads).toBe(1);
    expect(
      (await client.fetchWorkspaces()).entries.filter((entry) => !before.has(entry.id)),
    ).toHaveLength(1);
    expect(
      (await client.fetchAgents()).entries.filter(
        (entry) => !before.has(entry.agent.workspaceId ?? ""),
      ),
    ).toHaveLength(1);
  } finally {
    delay.release();
    await startup.release();
    await client.close();
    await profile.restore();
  }
});

test("reloading a pending handed-off image opens the original agent", async ({
  creation,
  startup,
  page,
}) => {
  const client = await connectNewWorkspaceDaemonClient();
  const prompt = "Continue with the handed-off image";
  try {
    await creation.openWorkspaceForm("local");
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await creation.submitPrompt(prompt, "Create");
    await creation.expectAgentStillStarting();
    await page.reload();
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await expectComposerText(page, prompt);
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    expect((await client.fetchAgents()).entries).toHaveLength(1);
    await creation.openWorkspaceForm("worktree");
    const next = "Start an independent task after the recovered handoff";
    await creation.submitPrompt(next, "Create");
    await creation.expectPromptVisible(next);
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(2);
  } finally {
    await startup.release();
    await client.close();
  }
});

test("a corrected retry from New workspace survives a reload of its handed-off draft", async ({
  creation,
  startup,
  page,
}) => {
  const prompt = "Corrected prompt from New workspace";
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openWorkspaceForm("local");
    await creation.submitPrompt("Original handed-off prompt", "Create");
    await creation.expectAgentStillStarting();
    const tab = page.locator('[data-testid^="workspace-tab-draft_"][aria-selected="true"]:visible');
    const originalTab = await tab.getAttribute("data-testid");
    await startup.fail();
    await creation.expectStartupFailure();
    await creation.returnToWorkspaceForm();
    await startup.hold();
    await creation.submitPrompt(prompt, "Create");
    await creation.expectAgentStillStarting();
    expect(await tab.getAttribute("data-testid")).toBe(originalTab);
    await page.reload();
    await expectComposerText(page, prompt);
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    await creation.submitPrompt(prompt);
    await creation.expectPromptVisible(prompt);
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    expect((await client.fetchAgents()).entries).toHaveLength(1);
  } finally {
    await startup.release();
    await client.close();
  }
});

test("a corrected retry restores its handed-off draft after replacing a missing workspace", async ({
  creation,
  startup,
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const prompt = "Corrected task for the replacement workspace";
  const client = await connectNewWorkspaceDaemonClient();
  let readdedProjectId: string | undefined;
  try {
    await creation.openWorkspaceForm("local");
    await creation.submitPrompt("Original handed-off task", "Create");
    await creation.expectAgentStillStarting();
    const oldUrl = page.url();
    const tab = page.locator('[data-testid^="workspace-tab-draft_"][aria-selected="true"]:visible');
    const originalTab = await tab.getAttribute("data-testid");
    await startup.fail();
    await creation.expectStartupFailure();
    const [oldWorkspace] = await creation.expectCreatedWorkspaceCount(1);
    if (!oldWorkspace?.projectId || !oldWorkspace.projectRootPath)
      throw new Error("Expected a retained project workspace");
    await client.removeProject(oldWorkspace.projectId);
    expect(await client.fetchWorkspace(oldWorkspace.id)).toBeNull();
    const readded = await client.addProject(oldWorkspace.projectRootPath);
    if (!readded.project) throw new Error(readded.error ?? "Project was not re-registered");
    readdedProjectId = readded.project.projectId;
    expect(readdedProjectId).not.toBe(oldWorkspace.projectId);

    await creation.returnToWorkspaceForm();
    await selectWorkspaceIsolation(page, "local");
    await startup.hold();
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await creation.submitPrompt(prompt, "Create");
    await creation.expectAgentStillStarting();
    expect(page.url()).not.toBe(oldUrl);
    expect(await tab.getAttribute("data-testid")).toBe(originalTab);
    await page.reload();
    await expectComposerText(page, prompt);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    await creation.submitPrompt(prompt);
    await creation.expectPromptVisible(prompt);
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    expect((await client.fetchAgents()).entries).toHaveLength(1);
    await page.screenshot({
      path: testInfo.outputPath("corrected-replacement-workspace-agent.png"),
    });
  } finally {
    await startup.release();
    if (readdedProjectId) await client.removeProject(readdedProjectId).catch(() => undefined);
    await client.close();
  }
});

test("a handed-off retry restores its admitted model after reload", async ({
  creation,
  startup,
  page,
}) => {
  const client = await connectNewWorkspaceDaemonClient();
  const prompt = "Recover the admitted retry configuration";
  try {
    await creation.openWorkspaceForm("local");
    await reselectModel(page, "mock", "Ten second stream");
    await creation.submitPrompt(prompt, "Create");
    await creation.expectAgentStillStarting();
    await startup.fail();
    await creation.expectStartupFailure();
    await chooseModel(page, "mock", "Max-only thinking stream");
    await startup.hold();
    await creation.submitPrompt(prompt);
    await page.waitForFunction(() =>
      Object.keys(localStorage).some((key) => {
        if (!key.startsWith("draft-creation:")) return false;
        const record = JSON.parse(localStorage.getItem(key)!);
        return record.attempt?.kind === "agent" && record.attempt.outcome === "pending";
      }),
    );
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Select model (Max-only thinking stream)", exact: true }),
    ).toBeVisible();
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    await creation.submitPrompt(prompt);
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    await creation.expectPromptVisible(prompt);
    expect(
      (await client.fetchAgents()).entries.filter((entry) => Boolean(entry.agent.workspaceId)),
    ).toHaveLength(1);
  } finally {
    await startup.release();
    await client.close();
  }
});

test("New workspace keeps submitted metadata and retires its handed-off identity while preserving newer edits", async ({
  creation,
  composerMetadata,
  page,
}) => {
  await creation.openWorkspaceForm("local", { approvePlugins: ["composer-metadata"] });
  await composerMetadata.set({ "composer-metadata.tag": "submitted" });
  await fillComposerDraft(page, "Task with captured metadata");
  await attachComposerTestImage(page);
  await expectAttachmentPill(page, "composer-image-attachment-pill");
  const imageRead = await pauseNextImageRead(page);
  await page.evaluate(() => {
    const runtime = globalThis as typeof globalThis & {
      metadataComposer: {
        setMetadata(patch: Record<string, string>): Promise<void>;
        setPrompt(text: string): Promise<void>;
      };
      metadataEdit?: Promise<void>;
    };
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      original.call(this, key, value);
      if (key !== "@paseo:create-agent-preferences") return;
      Storage.prototype.setItem = original;
      runtime.metadataEdit = Promise.all([
        runtime.metadataComposer.setMetadata({ "composer-metadata.tag": "newer" }),
        runtime.metadataComposer.setPrompt("A newer workspace idea"),
      ]).then(() => undefined);
      void runtime.metadataEdit.catch(() => undefined);
    };
  });
  try {
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await imageRead.wait();
    await page.evaluate(async () => {
      const runtime = globalThis as typeof globalThis & { metadataEdit?: Promise<void> };
      if (!runtime.metadataEdit) throw new Error("Preferences preparation was not intercepted");
      await runtime.metadataEdit;
    });
    await imageRead.release();
    await creation.expectOneCreatedWorkspace();
    await creation.expectAgentCount(1);
    await creation.expectAgentMetadata({ "composer-metadata.tag": "submitted" });
    await page.waitForFunction(
      (key) =>
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] === null,
      JSON.stringify([getServerId(), creation.workspaceDraftKey]),
    );
    await creation.returnToWorkspaceForm();
    await page.reload();
    await expectComposerText(page, "A newer workspace idea");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await creation.expectPromptVisible("A newer workspace idea");
    await creation.expectCreatedWorkspaceCount(2);
  } finally {
    await imageRead.release();
  }
});

test("a forked handoff restores its context after a retried read and recovers the completed agent after reload", async ({
  page,
  startup,
}) => {
  test.setTimeout(120_000);
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  await startup.release();
  const source = await seedMockAgentWorkspace({
    repoPrefix: "fork-context-recovery-",
    repo: { files: [{ path: "nested/README.md", content: "Fork working directory" }] },
    title: "Fork source",
    model: "ten-second-stream",
    initialPrompt: "emit 1 coalesced agent stream updates for the source conversation.",
  });
  try {
    await openAgentRoute(page, source);
    await awaitAssistantMessage(page);
    await source.client.waitForFinish(source.agentId, 45_000);
    await forkMostRecentAssistantTurnToNewWorkspace(page);
    await expectChatHistoryAttachment(page);
    // Restore a fork saved by a host that retained the agent's subdirectory cwd.
    const draftId = new URL(page.url()).searchParams.get("draftId")!;
    const inheritedCwd = path.join(source.cwd, "nested");
    await page.evaluate(
      ({ draftId: restoredDraftId, cwd, sourceDirectory }) => {
        localStorage.setItem(
          "workspace-draft-setups",
          JSON.stringify({
            version: 1,
            state: {
              setupByDraftId: {
                [restoredDraftId]: {
                  sourceDirectory,
                  setup: {
                    provider: "mock",
                    cwd,
                    modeId: "load-test",
                    model: "ten-second-stream",
                    thinkingOptionId: null,
                    providerOptions: {},
                  },
                },
              },
            },
          }),
        );
      },
      { draftId, cwd: inheritedCwd, sourceDirectory: source.cwd },
    );
    await page.reload();
    await expectChatHistoryAttachment(page);
    await selectWorkspaceIsolation(page, "local");
    await startup.hold();
    await fillComposerDraft(page, "Continue the forked conversation");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await delay.waitForCreateRequest();
    expect(delay.agentRequests[0]?.config?.cwd).toBe(inheritedCwd);
    delay.release();
    await expect(
      page.locator('[data-testid^="workspace-tab-draft_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    await page.addInitScript(() => {
      const runtime = globalThis as typeof globalThis & { contextStorageReady?: boolean };
      const read = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === "draft-workspace-context" && !runtime.contextStorageReady)
          throw new Error("Transient context storage read failure");
        return read.call(this, key);
      };
    });
    await page.reload();
    await expect(
      page.getByRole("alert").filter({ hasText: "Could not load the saved draft." }),
    ).toHaveText("Could not load the saved draft.");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeDisabled();
    await page.evaluate(() => {
      (globalThis as typeof globalThis & { contextStorageReady?: boolean }).contextStorageReady =
        true;
    });
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expectChatHistoryAttachment(page);
    await startup.release();
    await expect.poll(async () => (await source.client.fetchAgents()).entries.length).toBe(2);
    await fillComposerDraft(page, "Continue the forked conversation");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    expect((await source.client.fetchAgents()).entries).toHaveLength(2);
  } finally {
    await startup.release();
    await source.cleanup();
  }
});

for (const scenario of ["unchanged options", "newer context"] as const) {
  test(`a background fork preserves ${scenario} across source reload`, async ({
    page,
    startup,
  }) => {
    test.setTimeout(120_000);
    await startup.release();
    const source = await seedMockAgentWorkspace({
      repoPrefix: "fork-source-options-",
      title: "Fork options source",
      model: "ten-second-stream",
      featureValues: { mockAssistantResponse: "Inherited fork response" },
      initialPrompt: "Start the source conversation.",
    });
    const delay = await delayBrowserWorkspaceCreatedResponse(page);
    try {
      await openAgentRoute(page, source);
      await awaitAssistantMessage(page);
      await source.client.waitForFinish(source.agentId, 45_000);
      await forkMostRecentAssistantTurnToNewWorkspace(page);
      await expectChatHistoryAttachment(page);
      await selectWorkspaceIsolation(page, "local");
      const route = new URL(page.url());
      const sourceDraftId = route.searchParams.get("draftId")!;
      await startup.hold();
      await fillComposerDraft(page, "Continue the original fork task");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await delay.waitForCreateRequest();
      expect(delay.agentRequests[0]?.config?.providerOptions).toMatchObject({
        mockAssistantResponse: "Inherited fork response",
      });
      await page.goBack();
      await expect(page).not.toHaveURL(/\/new\?/);
      await page.goForward();
      await expect(page).toHaveURL(route.toString());
      if (scenario === "unchanged options") {
        await page.reload();
        await expectChatHistoryAttachment(page);
        delay.release({ discard: true });
        await startup.release();
        await expect.poll(async () => (await source.client.fetchAgents()).entries.length).toBe(2);
        await fillComposerDraft(page, "Continue the original fork task");
        await page.getByRole("button", { name: "Create", exact: true }).click();
        await expect(
          page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
        ).toBeVisible();
        expect((await source.client.fetchAgents()).entries).toHaveLength(2);
      } else {
        await fillComposerDraft(page, "A newer fork task");
        delay.release();
        await startup.release();
        await page.waitForFunction(
          (key) =>
            JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] ===
            null,
          JSON.stringify([getServerId(), `new-workspace:draft:${sourceDraftId}`]),
        );
        await expectChatHistoryAttachment(page);
        await page.reload();
        await expectChatHistoryAttachment(page);
        await expectComposerText(page, "A newer fork task");
      }
    } finally {
      delay.release({ discard: true });
      await startup.release();
      await source.cleanup();
    }
  });
}

for (const action of ["branch-off", "checkout"] as const) {
  test(`a background worktree failure restores its admitted project and base branch after reload (${action})`, async ({
    page,
    startup,
  }) => {
    test.setTimeout(120_000);
    const routedProject = await seedWorkspace({ repoPrefix: "creation-stale-route-" });
    const project = await seedWorkspace({
      repoPrefix: "creation-base-reload-",
      repo: { branches: ["release"] },
    });
    const delay = await delayBrowserWorkspaceCreatedResponse(page);
    try {
      await gotoWorkspace(page, routedProject.workspaceId);
      const backgroundUrl = page.url();
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, routedProject);
      await selectNewWorkspaceProject(page, project);
      await selectWorkspaceIsolation(page, "worktree");
      await openStartingRefPicker(page);
      await page.getByTestId(`new-workspace-ref-picker-${action}`).click();
      await selectBranchInPicker(page, "release");
      await expectPickerSelected(page, "release");
      await fillComposerDraft(page, "Recover the admitted release-branch task");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await delay.waitForCreateRequest();
      await page.goBack();
      await expect(page).toHaveURL(backgroundUrl);
      await startup.fail();
      delay.release();
      await expect(
        page
          .getByText(/Creation startup failed for test/)
          .filter({ visible: true })
          .first(),
      ).toBeVisible();
      await page.goForward();
      await page.reload();
      await expectNewWorkspaceProjectSelected(page, project.projectDisplayName);
      await expectPickerSelected(page, "release");
      await fillComposerDraft(page, "Recover the admitted release-branch task");
      await page.getByRole("button", { name: "Create", exact: true }).click();
      await expect(
        page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
      ).toBeVisible();
      expect((await project.client.fetchAgents()).entries).toHaveLength(1);
      expect(
        (await project.client.fetchWorkspaces()).entries.filter(
          (workspace) => workspace.projectId === project.projectId,
        ),
      ).toHaveLength(2);
      await expect(page.getByText(/Workspace placement has changed/)).toHaveCount(0);
      await openNewWorkspaceComposer(page, project);
      await selectWorkspaceIsolation(page, "worktree");
      await expectPickerSelected(page, "main");
    } finally {
      delay.release();
      await startup.release();
      await project.cleanup();
      await routedProject.cleanup();
    }
  });
}

test("a workspace draft retains its submitted image and context before dispatch and recovers after reload", async ({
  page,
  startup,
}) => {
  test.setTimeout(120_000);
  const project = await seedWorkspace({ repoPrefix: "workspace-context-retry-" });
  try {
    await gotoWorkspace(page, project.workspaceId);
    await createAgentTabFromMenu(page);
    const selectedDraft = page.locator(
      '[data-testid^="workspace-tab-draft_"][aria-selected="true"]:visible',
    );
    const tabId = (await selectedDraft.getAttribute("data-testid"))!.slice("workspace-tab-".length);
    const scopeKey = `workspace-attachments:draft=${encodeURIComponent(tabId)}`;
    await page.addInitScript((key) => {
      if (sessionStorage.getItem("workspace-context-fixture")) return;
      sessionStorage.setItem("workspace-context-fixture", "seeded");
      localStorage.setItem(
        "draft-workspace-context",
        JSON.stringify({
          version: 1,
          state: {
            attachmentsByScope: {
              [key]: [
                {
                  kind: "github.pull_request_comment",
                  id: "retry-context",
                  title: "PR comment",
                  text: "Keep the original context",
                },
              ],
            },
          },
        }),
      );
    }, scopeKey);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Open context attachment", exact: true }),
    ).toBeVisible();
    // Leave the seeded context in memory; admission must checkpoint its durable copy.
    await page.evaluate(() => localStorage.removeItem("draft-workspace-context"));
    await attachComposerTestImage(page);
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await fillComposerDraft(page, "Recover this workspace-context start");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await page.waitForFunction(() => {
      const saved = JSON.parse(localStorage.getItem("draft-workspace-context") ?? "null");
      return Object.keys(saved?.state.attachmentsByScope ?? {}).some(
        (key) =>
          key.startsWith("workspace-attachments:draft=") &&
          saved.state.attachmentsByScope[key]?.[0]?.id === "retry-context",
      );
    });
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Open context attachment", exact: true }),
    ).toBeVisible();
    await expectAttachmentPill(page, "composer-image-attachment-pill");
    await expectComposerText(page, "Recover this workspace-context start");
    await startup.release();
    await expect.poll(async () => (await project.client.fetchAgents()).entries.length).toBe(1);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(
      page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
    ).toBeVisible();
    expect((await project.client.fetchAgents()).entries).toHaveLength(1);
  } finally {
    await startup.release();
    await project.cleanup();
  }
});

test("ordinary new-workspace retries stay gated until saved creation ownership hydrates", async ({
  creation,
  startup,
  page,
}) => {
  test.setTimeout(120_000);
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  const prompt = "Recover the start after draft reads fail";
  try {
    await creation.openWorkspaceForm("local");
    const route = page.url();
    expect(new URL(route).searchParams.has("draftId")).toBe(false);
    await creation.submitPrompt(prompt, "Create");
    await delay.waitForCreateRequest();
    await creation.leaveWorkspaceForm();
    const saved = await page.evaluate(() => localStorage.getItem("paseo-drafts"));
    const ownerKey = JSON.stringify([getServerId(), creation.workspaceDraftKey]);
    const owner = JSON.parse(saved!).state.creationIdByDraftKey[ownerKey];
    expect(typeof owner).toBe("string");
    await page.addInitScript(() => {
      const runtime = globalThis as typeof globalThis & {
        draftStorageReady?: boolean;
        draftReadFailures?: number;
        readSavedDrafts?: () => string | null;
      };
      const read = Storage.prototype.getItem;
      runtime.readSavedDrafts = () => read.call(localStorage, "paseo-drafts");
      Storage.prototype.getItem = function (key) {
        if (key === "paseo-drafts" && !runtime.draftStorageReady) {
          runtime.draftReadFailures = (runtime.draftReadFailures ?? 0) + 1;
          throw new Error("Transient draft storage read failure");
        }
        return read.call(this, key);
      };
    });
    await page.goto(route);
    await expect(page.getByRole("alert")).toHaveText("Could not load the saved draft.");
    await expect(page.getByRole("button", { name: "Create", exact: true })).toHaveCount(0);
    const readFailures = () =>
      page.evaluate(
        () => (globalThis as typeof globalThis & { draftReadFailures: number }).draftReadFailures,
      );
    const beforeRetry = await readFailures();
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect.poll(readFailures).toBeGreaterThan(beforeRetry);
    await expect(page.getByRole("alert")).toHaveText("Could not load the saved draft.");
    await expect(page.getByRole("button", { name: "Create", exact: true })).toHaveCount(0);
    const retained = await page.evaluate(() => {
      const runtime = globalThis as typeof globalThis & { readSavedDrafts: () => string | null };
      return runtime.readSavedDrafts();
    });
    expect(JSON.parse(retained!).state.creationIdByDraftKey[ownerKey]).toBe(owner);
    await page.evaluate(() => {
      (globalThis as typeof globalThis & { draftStorageReady?: boolean }).draftStorageReady = true;
    });
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expectComposerText(page, prompt);
    delay.release({ discard: true });
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    await creation.submitPrompt(prompt, "Create");
    await creation.expectPromptVisible(prompt);
    expect((await client.fetchAgents()).entries).toHaveLength(1);
    expect((await client.fetchWorkspaces()).entries).toHaveLength(2);
  } finally {
    delay.release({ discard: true });
    await startup.release();
    await client.close();
  }
});

test("a second window synchronizes draft text and retains an unresolved creation owner", async ({
  creation,
  startup,
  page,
}) => {
  test.setTimeout(120_000);
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  const client = await connectNewWorkspaceDaemonClient();
  const peer = await page.context().newPage();
  try {
    await creation.openWorkspaceForm("local");
    const route = page.url();
    await peer.goto(route);
    await expect(composerLocator(peer)).toBeEditable();
    const ownerKey = JSON.stringify([getServerId(), creation.workspaceDraftKey]);
    const stale = await peer.evaluate((key) => {
      const saved = JSON.parse(localStorage.getItem("paseo-drafts")!);
      saved.state.creationIdByDraftKey[key] = null;
      saved.state.creationVersionByDraftKey = {
        ...saved.state.creationVersionByDraftKey,
        [key]: 1,
      };
      saved.state.drafts["other-window-task"] = {
        input: { text: "Unrelated peer edit", attachments: [] },
        lifecycle: "active",
        updatedAt: Date.now(),
        version: 1,
      };
      return JSON.stringify(saved);
    }, ownerKey);
    await creation.submitPrompt("Original cross-window start", "Create");
    await delay.waitForCreateRequest();
    await expectComposerText(peer, "Original cross-window start");
    await page.waitForFunction(
      (key) =>
        typeof JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key] ===
        "string",
      ownerKey,
    );

    const owner = await page.evaluate(
      (key) => JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key],
      ownerKey,
    );
    expect(typeof owner).toBe("string");
    // A stale tab saves another draft with the preceding launch's retirement snapshot.
    await peer.evaluate((saved) => localStorage.setItem("paseo-drafts", saved), stale);
    await expect
      .poll(() =>
        page.evaluate(
          (key) =>
            JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key],
          ownerKey,
        ),
      )
      .toBe(owner);
    await fillComposerDraft(peer, "Edited in the second window");
    await peer.waitForFunction(
      (draftKey) =>
        JSON.parse(localStorage.getItem("paseo-drafts")!).state.drafts[draftKey]?.input.text ===
        "Edited in the second window",
      creation.workspaceDraftKey,
    );
    expect(
      await peer.evaluate(
        (key) => JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key],
        ownerKey,
      ),
    ).toBe(owner);
    await peer.reload();
    await expectComposerText(peer, "Edited in the second window");
    expect(
      await peer.evaluate(
        (key) => JSON.parse(localStorage.getItem("paseo-drafts")!).state.creationIdByDraftKey[key],
        ownerKey,
      ),
    ).toBe(owner);
    expect((await client.fetchWorkspaces()).entries).toHaveLength(2);
    expect((await client.fetchAgents()).entries).toHaveLength(0);
    delay.release();
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    expect((await client.fetchWorkspaces()).entries).toHaveLength(2);
  } finally {
    delay.release({ discard: true });
    await startup.release();
    await peer.close();
    await client.close();
  }
});

test("an ordinary composer autosaves and reloads on a browser without Web Locks", async ({
  creation,
  page,
}) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "locks", { value: undefined }));
  await creation.openAgentDraft();
  await fillComposerDraft(page, "Keep my LAN draft");
  await page.waitForFunction(() =>
    localStorage.getItem("paseo-drafts")?.includes("Keep my LAN draft"),
  );
  await page.reload();
  await expectComposerText(page, "Keep my LAN draft");
});

for (const correction of [
  "delete",
  "exclude",
  "edit",
  "edit-after-reload",
  "edit-after-peer-failure",
  "edit-with-storage-failure",
] as const) {
  const timing = {
    delete: "",
    exclude: " after excluding the pill",
    edit: "",
    "edit-after-reload": " after reload",
    "edit-after-peer-failure": " after a peer records failure",
    "edit-with-storage-failure": " when context storage fails after dispatch",
  };
  const outcome =
    correction === "exclude"
      ? "omits review feedback"
      : `sends the ${correction === "delete" ? "deleted" : "edited"} review feedback`;
  test(`a failed workspace draft retry ${outcome}${timing[correction]}`, async ({
    page,
    startup,
  }, testInfo) => {
    test.setTimeout(120_000);
    const project = await seedWorkspace({ repoPrefix: "review-failed-retry-" });
    const submitted: unknown[] = [];
    const frames = await loadSessionMessageReaders();
    const primary = page;
    const peer =
      correction === "edit-after-peer-failure" ? await page.context().newPage() : undefined;
    for (const target of peer ? [page, peer] : [page])
      await target.routeWebSocket(daemonWsRoutePattern(), (browser) => {
        const server = browser.connectToServer();
        browser.onMessage((frame) => {
          const message = frames.client(frame);
          if (message?.type === "agent.create.request") submitted.push(message);
          server.send(frame);
        });
        server.onMessage((frame) => browser.send(frame));
      });
    try {
      writeFileSync(
        path.join(project.repoPath, "README.md"),
        "# Changed review content\nNew line for feedback.\n",
      );
      await gotoWorkspace(page, project.workspaceId);
      await createAgentTabFromMenu(page);
      const draftTab = (await page
        .locator('[data-testid^="workspace-tab-draft_"][aria-selected="true"]:visible')
        .getAttribute("data-testid"))!;
      await openChangesPanel(page);
      const body = page.getByTestId("diff-file-0-body");
      await expect(body).toBeVisible();
      const bounds = await body.boundingBox();
      if (!bounds) throw new Error("No diff body bounds");
      const fontSize = await page
        .getByTestId("git-diff-canvas")
        .evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
      await page.mouse.move(bounds.x + 20, bounds.y + Math.round(fontSize * 1.5) * 1.5);
      await page.getByRole("button", { name: "Add review comment" }).click();
      await page.getByTestId("inline-review-editor-input").fill("Original feedback");
      await page.getByTestId("inline-review-editor-save").click();
      await page.getByTestId(draftTab).filter({ visible: true }).click();
      if (peer || correction === "edit-after-reload") await startup.hold();
      else await startup.fail();
      await fillComposerDraft(page, "Start with review feedback");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      if (peer) {
        await expect.poll(() => submitted.length).toBe(1);
        await peer.goto(primary.url());
        await peer.getByTestId(draftTab).filter({ visible: true }).click();
        await expect(composerLocator(peer)).toBeEditable();
        await startup.fail();
        await expect(
          primary
            .getByText(/Creation startup failed for test/)
            .filter({ visible: true })
            .first(),
        ).toBeVisible();
        page = peer;
      } else if (correction === "edit-after-reload") {
        await expect.poll(() => submitted.length).toBe(1);
        await page.reload();
        await expect(composerLocator(page)).toBeEditable();
        await startup.fail();
        const key = (submitted[0] as { idempotencyKey: string }).idempotencyKey;
        const observer = await connectNewWorkspaceDaemonClient();
        try {
          const receipt = await observer.waitForCreation("agent", key, () => {});
          expect(receipt).toMatchObject({ phase: "failed", outcomeUnknown: false });
        } finally {
          await observer.close();
        }
      } else {
        await expect(
          page
            .getByText(/Creation startup failed for test/)
            .filter({ visible: true })
            .first(),
        ).toBeVisible();
      }
      expect(submitted[0]).toMatchObject({
        attachments: [{ type: "review", comments: [{ body: "Original feedback" }] }],
      });
      if (correction === "exclude") {
        const pill = page.getByTestId("composer-review-attachment-pill").filter({ visible: true });
        await pill.hover();
        await page
          .getByRole("button", { name: "Remove review attachment" })
          .filter({ visible: true })
          .click();
        await expect(pill).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("retry-excluded-review.png") });
      } else {
        await page
          .getByTestId("workspace-tab-working_diff")
          .filter({ visible: true })
          .first()
          .click();
        if (correction === "delete") {
          await page
            .getByTestId(/^review-comment-delete-/)
            .filter({ visible: true })
            .click();
        } else {
          await page
            .getByTestId(/^review-comment-edit-/)
            .filter({ visible: true })
            .click();
          await page.getByTestId("inline-review-editor-input").fill("Corrected feedback");
          await page.getByTestId("inline-review-editor-save").click();
        }
        await page.getByTestId(draftTab).filter({ visible: true }).click();
      }
      if (correction === "edit-with-storage-failure") await startup.hold();
      await fillComposerDraft(page, "Retry corrected review");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      if (correction === "edit-with-storage-failure") {
        await expect.poll(() => submitted.length).toBe(2);
        await page.evaluate(() => {
          const write = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key === "draft-workspace-context" || key === "paseo-drafts")
              throw new Error("Draft storage unavailable after dispatch");
            return write.call(this, key, value);
          };
        });
        await startup.release();
        await expect(
          page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
        ).toBeVisible();
      }
      await expect(
        page
          .getByTestId("user-message")
          .filter({ visible: true, hasText: "Retry corrected review" }),
      ).toBeVisible();
      await expect.poll(() => submitted.length).toBe(2);
      if (correction === "delete" || correction === "exclude")
        expect(submitted[1]).not.toHaveProperty("attachments");
      else
        expect(submitted[1]).toMatchObject({
          attachments: [{ type: "review", comments: [{ body: "Corrected feedback" }] }],
        });
      await expect(
        page.locator('[data-testid^="workspace-tab-agent_"][aria-selected="true"]:visible'),
      ).toBeVisible();
      if (correction !== "exclude")
        await expect(
          page.getByTestId("composer-review-attachment-pill").filter({ visible: true }),
        ).toHaveCount(0);
      await expect.poll(async () => (await project.client.fetchAgents()).entries.length).toBe(1);
    } finally {
      await peer?.close();
      await startup.release();
      await project.cleanup();
    }
  });
}

test("a peer with a cached failure observes another tab's pending retry before editing it", async ({
  creation,
  startup,
  page,
}) => {
  test.setTimeout(120_000);
  const frames = await loadSessionMessageReaders();
  const peer = await page.context().newPage();
  let primaryRequests = 0;
  let peerRequests = 0;
  let observations = 0;
  await page.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      if (frames.client(frame)?.type === "agent.create.request") primaryRequests++;
      server.send(frame);
    });
    server.onMessage((frame) => browser.send(frame));
  });
  await peer.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      const message = frames.client(frame);
      if (message?.type === "agent.create.request") peerRequests++;
      if (message?.type === "creation.subscribe.request") observations++;
      server.send(frame);
    });
    server.onMessage((frame) => browser.send(frame));
  });
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openAgentDraft();
    const draftTab = (await page
      .locator('[data-testid^="workspace-tab-draft_"][aria-selected="true"]:visible')
      .getAttribute("data-testid"))!;
    await page.waitForFunction(
      (id) =>
        (localStorage.getItem("workspace-layout-state") ?? "").includes(
          id.slice("workspace-tab-".length),
        ),
      draftTab,
    );
    await peer.goto(page.url());
    await peer.getByTestId(draftTab).filter({ visible: true }).click();
    await startup.fail();
    await fillComposerDraft(peer, "The shared original task");
    await peer.getByRole("button", { name: "Send message", exact: true }).click();
    await expect(
      peer
        .getByText(/Creation startup failed for test/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await startup.hold();
    await fillComposerDraft(page, "The shared original task");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => primaryRequests).toBe(1);
    const before = observations;
    await fillComposerDraft(peer, "An edited task while the other tab is starting");
    await peer.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => observations).toBeGreaterThan(before);
    expect(peerRequests).toBe(1);
    expect((await client.fetchAgents()).entries).toHaveLength(0);
    await startup.release();
    await expect.poll(async () => (await client.fetchAgents()).entries.length).toBe(1);
    expect(peerRequests).toBe(1);
  } finally {
    await startup.release();
    await peer.close();
    await client.close();
  }
});

test("consumed plugin metadata clears in a peer before its next new-workspace task", async ({
  creation,
  composerMetadata,
  startup,
  page,
}) => {
  test.setTimeout(120_000);
  const peer = await page.context().newPage();
  const frames = await loadSessionMessageReaders();
  const submitted: unknown[] = [];
  await peer.routeWebSocket(daemonWsRoutePattern(), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((frame) => {
      const message = frames.client(frame);
      if (message?.type === "workspace.create.request") submitted.push(message.agent);
      server.send(frame);
    });
    server.onMessage((frame) => browser.send(frame));
  });
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openWorkspaceForm("local", { approvePlugins: ["composer-metadata"] });
    await peer.goto(page.url());
    await expect(composerLocator(peer)).toBeEditable();
    await composerMetadata.set({ "composer-metadata.tag": "first-task-only" });
    await peer.waitForFunction(
      () =>
        (
          globalThis as typeof globalThis & {
            metadataComposer?: { agent: { metadata: Record<string, unknown> } };
          }
        ).metadataComposer?.agent.metadata["composer-metadata.tag"] === "first-task-only",
    );
    await creation.submitPrompt("Consume the tagged task", "Create");
    await startup.release();
    await creation.expectPromptVisible("Consume the tagged task");
    await peer.waitForFunction(() => {
      const composer = (
        globalThis as typeof globalThis & {
          metadataComposer?: { context: string; agent: { metadata: Record<string, unknown> } };
        }
      ).metadataComposer;
      return (
        composer?.context === "new-workspace" &&
        composer.agent.metadata["composer-metadata.tag"] === undefined
      );
    });
    await fillComposerDraft(peer, "A new task without the old metadata");
    await peer.getByRole("button", { name: "Create", exact: true }).click();
    await expect(
      peer
        .getByTestId("user-message")
        .filter({ visible: true, hasText: "A new task without the old metadata" }),
    ).toBeVisible();
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty("metadata");
    expect((await client.fetchAgents()).entries).toHaveLength(2);
  } finally {
    await startup.release();
    await peer.close();
    await client.close();
  }
});

test("ordinary new-workspace windows claim one owner before receiving ownership storage events", async ({
  creation,
  startup,
  page,
}) => {
  test.setTimeout(120_000);
  const peer = await page.context().newPage();
  const frames = await loadSessionMessageReaders();
  const requests: Array<string | undefined> = [];
  await peer.addInitScript(() => {
    window.addEventListener("storage", (event) => {
      if (event.key === "paseo-drafts") event.stopImmediatePropagation();
    });
  });
  for (const window of [page, peer]) {
    await window.routeWebSocket(daemonWsRoutePattern(), (browser) => {
      const server = browser.connectToServer();
      browser.onMessage((frame) => {
        const message = frames.client(frame);
        if (message?.type === "workspace.create.request") requests.push(message.idempotencyKey);
        server.send(frame);
      });
      server.onMessage((frame) => browser.send(frame));
    });
  }
  const client = await connectNewWorkspaceDaemonClient();
  try {
    await creation.openWorkspaceForm("local");
    await peer.goto(page.url());
    await expect(composerLocator(peer)).toBeEditable();
    await fillComposerDraft(peer, "One shared unresolved creation");
    await creation.submitPrompt("One shared unresolved creation", "Create");
    await expect.poll(() => requests.length).toBe(1);
    await peer.getByRole("button", { name: "Create", exact: true }).click();
    // Independent windows may replay the request, but must share its daemon identity.
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[0]).toBeTruthy();
    expect(requests[1]).toBe(requests[0]);
    await startup.release();
    await creation.expectPromptVisible("One shared unresolved creation");
    await expect(
      peer
        .getByTestId("user-message")
        .filter({ visible: true, hasText: "One shared unresolved creation" }),
    ).toBeVisible();
    expect((await client.fetchAgents()).entries).toHaveLength(1);
    expect(new Set(requests).size).toBe(1);
  } finally {
    await startup.release();
    await peer.close();
    await client.close();
  }
});

test("a different project's plus opens a fresh composer after a retained workspace failure", async ({
  creation,
  page,
  startup,
}) => {
  test.setTimeout(120_000);
  const other = await seedWorkspace({ repoPrefix: "independent-project-" });
  const delay = await delayBrowserWorkspaceCreatedResponse(page);
  try {
    await creation.openWorkspaceForm("local");
    await creation.submitPrompt("Keep this failed task in the original project", "Create");
    await delay.waitForCreateRequest();
    await creation.leaveWorkspaceForm();
    await startup.fail();
    delay.release();
    await expect(
      page
        .getByText(/Creation startup failed for test/)
        .filter({ visible: true })
        .first(),
    ).toBeVisible();
    await openNewWorkspaceComposer(page, other);
    await expectNewWorkspaceProjectSelected(page, other.projectDisplayName);
    await expectComposerText(page, "");
    await selectWorkspaceIsolation(page, "worktree");
    await fillComposerDraft(page, "Independent task");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expectOneWorkspaceWithOneAgentCreated(other);
    await expect(page.getByText(/Workspace placement has changed/)).toHaveCount(0);
    await creation.returnToWorkspaceForm();
    await expectComposerText(page, "Keep this failed task in the original project");
  } finally {
    delay.release();
    await startup.release();
    await other.cleanup();
  }
});
