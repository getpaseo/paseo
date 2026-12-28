import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  expectDictationToast,
  expectNoDictationToast,
  installSyntheticMicrophone,
  sessionMessage,
} from "../support/helpers/dictation";
import type { Locator } from "@playwright/test";
import { expect, test, type Page } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { daemonWsRoutePattern } from "../support/helpers/daemon-port";
import { parseWsJsonFrame } from "../support/helpers/ws-frames";
import {
  checkOutStartingRef,
  openNewWorkspaceComposer,
  selectExistingWorktree,
  selectWorkspaceIsolation,
} from "../support/helpers/new-workspace";
import { seedWorkspace } from "../support/helpers/seed-client";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  composerLocator,
  expectComposerVisible,
  fillComposerDraft,
  enterComposerFullscreen,
  resizeComposerViewport,
  expectComposerFullscreenControls,
  expectComposerText,
} from "../support/helpers/composer";
import { waitForSidebarHydration } from "../support/helpers/workspace-ui";
import {
  seedTerminalProfiles,
  selectChatLaunch,
  selectLaunchOption,
  terminalCommandPreview,
  terminalPromptInput,
} from "../support/helpers/new-workspace-launch";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

type WebSocketMessage = string | Buffer;

const TRANSCRIPT = "Keep this spoken prompt visible while creating the workspace";
const CREATE_FAILURE = "Synthetic workspace creation failure";
const PROMPT_PROFILE = {
  id: "echo-prompt",
  name: "Echo prompt",
  command: "echo",
  args: ["{{{prompt}}}"],
};
const BARE_PROFILE = { id: "echo-bare", name: "Echo bare", command: "echo", args: ["bare"] };

function parseEnvelope(message: WebSocketMessage): {
  type?: unknown;
  message?: Record<string, unknown>;
} | null {
  return parseWsJsonFrame<{ type?: unknown; message?: Record<string, unknown> }>(message);
}

function sendSessionMessage(
  ws: { send(message: string): void },
  message: Record<string, unknown>,
): void {
  ws.send(JSON.stringify({ type: "session", message }));
}

function enableDictationCapability(message: WebSocketMessage): WebSocketMessage {
  const envelope = parseEnvelope(message);
  const payload = envelope?.message?.payload;
  if (
    envelope?.message?.type !== "status" ||
    !payload ||
    typeof payload !== "object" ||
    (payload as { status?: unknown }).status !== "server_info"
  ) {
    return message;
  }

  (payload as Record<string, unknown>).capabilities = {
    voice: {
      dictation: { enabled: true, reason: "" },
      voice: { enabled: false, reason: "Realtime voice is disabled in this test." },
    },
  };
  return JSON.stringify(envelope);
}

async function installDictationFailureHarness(page: Page, beforeFinal?: () => Promise<void>) {
  // The dictations whose audio arrived, oldest first.
  const heardDictationIds = new Set<string>();
  let resolveCreateRequest!: () => void;
  const createRequest = new Promise<void>((resolve) => {
    resolveCreateRequest = resolve;
  });
  let failCreate: (() => void) | null = null;

  await page.routeWebSocket(daemonWsRoutePattern(), (ws) => {
    const server = ws.connectToServer();

    ws.onMessage(async (message) => {
      const request = sessionMessage(message);
      const type = request?.type;
      const dictationId = typeof request?.dictationId === "string" ? request.dictationId : null;

      if (type === "dictation_stream_start" && dictationId) {
        sendSessionMessage(ws, {
          type: "dictation_stream_ack",
          payload: { dictationId, ackSeq: -1 },
        });
        return;
      }
      if (type === "dictation_stream_chunk" && dictationId) {
        const seq = typeof request?.seq === "number" ? request.seq : 0;
        sendSessionMessage(ws, {
          type: "dictation_stream_ack",
          payload: { dictationId, ackSeq: seq },
        });
        heardDictationIds.add(dictationId);
        return;
      }
      if (type === "dictation_stream_finish" && dictationId) {
        sendSessionMessage(ws, {
          type: "dictation_stream_finish_accepted",
          payload: { dictationId, timeoutMs: 5_000 },
        });
        await beforeFinal?.();
        sendSessionMessage(ws, {
          type: "dictation_stream_final",
          payload: { dictationId, text: TRANSCRIPT },
        });
        return;
      }
      if (request && type === "workspace.create.request" && typeof request.requestId === "string") {
        const requestId = request.requestId;
        failCreate = () => {
          sendSessionMessage(ws, {
            type: "workspace.create.response",
            payload: {
              requestId,
              workspace: null,
              setupTerminalId: null,
              error: CREATE_FAILURE,
            },
          });
        };
        resolveCreateRequest();
        return;
      }

      server.send(message);
    });

    server.onMessage((message) => ws.send(enableDictationCapability(message)));
  });

  return {
    /** Resolves once `count` dictations have each delivered audio. */
    waitForAudio: (count = 1) =>
      expect.poll(() => heardDictationIds.size).toBeGreaterThanOrEqual(count),
    waitForCreateRequest: () => createRequest,
    failWorkspaceCreation: () => {
      if (!failCreate) {
        throw new Error("Workspace creation request has not been received");
      }
      failCreate();
    },
  };
}

/** Made with git, not Paseo: the picker lists every git worktree of the repository. */
function addWorktree(repoPath: string, branch: string): void {
  execFileSync("git", ["worktree", "add", "-b", branch, path.join(repoPath, branch)], {
    cwd: repoPath,
    stdio: "ignore",
  });
}

/** `count` is how many dictations this page has made, this one included. */
async function dictateAndSend(
  page: Page,
  harness: { waitForAudio(count: number): Promise<void> },
  count = 1,
): Promise<void> {
  await page.getByRole("button", { name: "Start dictation" }).click();
  await harness.waitForAudio(count);
  await page.getByRole("button", { name: "Insert transcription and send" }).click();
}

test.describe("New Workspace dictation submit", () => {
  test.describe.configure({ timeout: 240_000 });

  test("keeps the spoken prompt visible while pending and after failure", async ({ page }) => {
    const seeded = await seedWorkspace({ repoPrefix: "dictation-submit-" });
    await installSyntheticMicrophone(page);
    const harness = await installDictationFailureHarness(page);

    try {
      await gotoAppShell(page);
      await waitForSidebarHydration(page);
      await openNewWorkspaceComposer(page, {
        projectKey: seeded.projectKey,
        projectDisplayName: seeded.projectDisplayName,
      });
      await selectWorkspaceIsolation(page, "local");

      await dictateAndSend(page, harness);
      await harness.waitForCreateRequest();

      const composer = page.getByRole("textbox", { name: "Message agent..." });
      await expectComposerText(composer, TRANSCRIPT);
      await expect(composer).not.toBeEditable();

      harness.failWorkspaceCreation();

      await expect(composer).toBeEditable();
      await expectComposerText(composer, TRANSCRIPT);
      await expect(page.getByText(CREATE_FAILURE).first()).toBeVisible();
    } finally {
      await seeded.cleanup();
    }
  });

  test("does not send to a checkout chosen after Insert & Send", async ({ page, onCleanup }) => {
    const seeded = await seedWorkspace({ repoPrefix: "dictation-checkout-switch-" });
    onCleanup(seeded.cleanup);
    addWorktree(seeded.repoPath, "spoken-for");
    addWorktree(seeded.repoPath, "chosen-later");
    await installSyntheticMicrophone(page);
    let beforeFinal = () => selectExistingWorktree(page, "chosen-later");
    const harness = await installDictationFailureHarness(page, () => beforeFinal());
    const expectSavedToDraft = async () => {
      await expectDictationToast(page, "Transcription saved to draft");
      await expectComposerText(composerLocator(page), TRANSCRIPT);
      await expect(composerLocator(page)).toBeEditable();
      await expect(page).toHaveURL(/\/new(?:\?.*)?$/);
    };

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, seeded);

    await test.step("another existing worktree", async () => {
      await selectWorkspaceIsolation(page, "existing");
      await selectExistingWorktree(page, "spoken-for");
      await dictateAndSend(page, harness);
      await expectSavedToDraft();
    });

    await test.step("the default branch itself instead of a new branch from it", async () => {
      await expectNoDictationToast(page);
      await fillComposerDraft(page, "");
      await selectWorkspaceIsolation(page, "worktree");
      beforeFinal = () => checkOutStartingRef(page);
      await dictateAndSend(page, harness, 2);
      await expectSavedToDraft();
    });
  });

  test("keeps each spoken prompt with the input it was spoken into", async ({
    page,
    onCleanup,
  }) => {
    const seeded = await seedWorkspace({ repoPrefix: "dictation-launch-switch-" });
    onCleanup(seeded.cleanup);
    const profiles = await seedTerminalProfiles([PROMPT_PROFILE, BARE_PROFILE]);
    onCleanup(profiles.restore);
    await installSyntheticMicrophone(page);
    let beforeFinal: () => Promise<void> = async () => {};
    const harness = await installDictationFailureHarness(page, () => beforeFinal());
    const pill = page.getByTestId("dictation-pill");

    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, seeded);

    await test.step("a terminal chosen meanwhile does not take the chat's", async () => {
      beforeFinal = () => selectLaunchOption(page, PROMPT_PROFILE.id);
      await dictateAndSend(page, harness);
      await expectDictationToast(page, "Transcription saved to draft");
      await expectComposerText(terminalPromptInput(page), "");
      await expect(page).toHaveURL(/\/new(?:\?.*)?$/);

      await selectChatLaunch(page);
      await expectComposerText(composerLocator(page), TRANSCRIPT);
      await expect(composerLocator(page)).toBeEditable();
    });

    await test.step("Chat chosen meanwhile does not take the terminal's", async () => {
      beforeFinal = async () => {};
      await fillComposerDraft(page, "Only for the chat");
      await selectLaunchOption(page, PROMPT_PROFILE.id);
      await terminalPromptInput(page).press("Control+d");
      await expect(page.getByTestId("dictation-bar")).toBeVisible();
      await harness.waitForAudio(2);
      await selectChatLaunch(page);
      await insertFromPill(pill);
      await expectComposerText(composerLocator(page), "Only for the chat");
      await selectLaunchOption(page, PROMPT_PROFILE.id);
      await expectComposerText(terminalPromptInput(page), TRANSCRIPT);
    });

    await test.step("a profile that takes no prompt does not take it either", async () => {
      await terminalPromptInput(page).fill("");
      await terminalPromptInput(page).press("Control+d");
      await expect(page.getByTestId("dictation-bar")).toBeVisible();
      await harness.waitForAudio(3);
      await selectLaunchOption(page, BARE_PROFILE.id);
      await expect(terminalCommandPreview(page)).toHaveText("echo bare");
      // Cancels the dictation of the composer in use, which this one does not have.
      await page.keyboard.press("Escape");
      await insertFromPill(pill);
      await expect(terminalCommandPreview(page)).toHaveText("echo bare");
      await selectLaunchOption(page, PROMPT_PROFILE.id);
      await expectComposerText(terminalPromptInput(page), TRANSCRIPT);
    });
  });
});

/** Give the recording audio first. The pill leaves only once the transcript has been delivered. */
async function insertFromPill(pill: Locator): Promise<void> {
  await expect(pill).toBeVisible();
  await pill.getByRole("button", { name: "Insert transcription", exact: true }).click();
  await expect(pill).toHaveCount(0);
}

async function startDictationWithShortcut(page: Page): Promise<void> {
  await composerLocator(page).press("Control+d");
}

test("dictation shortcut leaves retained fullscreen and exposes recording controls", async ({
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "fullscreen-dictation-",
    title: "Fullscreen dictation shortcut",
  });
  await installSyntheticMicrophone(page);
  const harness = await installDictationFailureHarness(page);
  const draft = "First line\nSecond line\nThird line";
  try {
    await resizeComposerViewport(page, "portrait");
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await fillComposerDraft(page, draft);
    await enterComposerFullscreen(page);
    await resizeComposerViewport(page, "landscape");
    await expectComposerFullscreenControls(page);
    await startDictationWithShortcut(page);
    await harness.waitForAudio();
    await expect(page.getByRole("button", { name: "Exit fullscreen", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Insert transcription", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Insert transcription and send", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
    await expect(composerLocator(page)).toBeEditable();
    await expectComposerText(page, draft);
    await resizeComposerViewport(page, "portrait");
    await enterComposerFullscreen(page);
    await resizeComposerViewport(page, "landscape");
    await composerLocator(page).press("Control+Shift+d");
    await expect(page.getByRole("button", { name: "Exit fullscreen", exact: true })).toHaveCount(0);
    await expect(
      page.getByText("Realtime voice is disabled in this test.", { exact: true }),
    ).toBeVisible();
    await expectComposerText(page, draft);
  } finally {
    await agent.cleanup();
  }
});

async function controlMicrophonePermission(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  const origin = new URL(page.url()).origin;
  return async (setting: "denied" | "granted") => {
    await cdp.send("Browser.setPermission", {
      permission: { name: "microphone" },
      setting,
      origin,
      browserContextId: targetInfo.browserContextId,
    });
  };
}

function startDictationByMic(page: Page) {
  return page.getByRole("button", { name: "Start dictation", exact: true }).click();
}

function expectDictationPermissionError(page: Page) {
  return expect(page.getByTestId("message-input-root").getByRole("alert")).toHaveText(
    "Allow microphone access and try again.",
  );
}

test("keeps the draft and retries from the mic after access is restored", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "dictation-permission-",
    title: "Dictation permission",
  });
  const draft = "Keep my draft";
  await installDictationFailureHarness(page);
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await fillComposerDraft(page, draft);

    const setMicrophonePermission = await controlMicrophonePermission(page);
    await setMicrophonePermission("denied");
    await startDictationByMic(page);
    await expectDictationPermissionError(page);
    await expectComposerText(page, draft);

    await setMicrophonePermission("granted");
    await startDictationByMic(page);
    await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeVisible();
    await expect(page.getByText("Allow microphone access and try again.")).toHaveCount(0);
    await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
    await expectComposerText(page, draft);
  } finally {
    await agent.cleanup();
  }
});

test("shows dictation failure when the terminal prompt starts it by shortcut", async ({ page }) => {
  const workspace = await seedWorkspace({ repoPrefix: "terminal-dictation-permission-" });
  const profiles = await seedTerminalProfiles([PROMPT_PROFILE]);
  await installDictationFailureHarness(page);
  try {
    await gotoAppShell(page);
    await waitForSidebarHydration(page);
    await openNewWorkspaceComposer(page, workspace);
    await selectLaunchOption(page, PROMPT_PROFILE.id);

    const setMicrophonePermission = await controlMicrophonePermission(page);
    await setMicrophonePermission("denied");
    await terminalPromptInput(page).press("Control+d");
    await expectDictationPermissionError(page);
  } finally {
    await profiles.restore();
    await workspace.cleanup();
  }
});

test("keeps Find focused when dictation finishes", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "dictation-find-",
    title: "Dictation Find",
  });
  const find = page.getByRole("textbox", { name: "Find in pane", exact: true });
  await installSyntheticMicrophone(page);
  const harness = await installDictationFailureHarness(page, async () => {
    await page.keyboard.press("ControlOrMeta+f");
    await expect(find).toBeFocused();
  });
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await composerLocator(page).press("ControlOrMeta+d");
    await harness.waitForAudio();
    await page.getByRole("button", { name: "Insert transcription", exact: true }).click();
    await expectComposerText(page, TRANSCRIPT);
    await expect(find).toBeFocused();
  } finally {
    await agent.cleanup();
  }
});
