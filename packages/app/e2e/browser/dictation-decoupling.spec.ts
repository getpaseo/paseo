import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "../support/fixtures";
import {
  composerLocator,
  expectComposerText,
  expectComposerVisible,
  fillComposerDraft,
  visibleComposerLocator,
} from "../support/helpers/composer";
import {
  installDaemonWebSocketGate,
  type DaemonWebSocketGate,
} from "../support/helpers/daemon-websocket-gate";
import {
  discardDictation,
  expectDictationDecision,
  expectDictationToast,
  installSyntheticMicrophone,
  loseMicrophone,
  recordDictationToasts,
  retryDictation,
  withholdMicrophoneAudio,
} from "../support/helpers/dictation";
import {
  createDictationStreamController,
  type DictationStreamController,
} from "../support/helpers/dictation-stream-gate";
import { gotoAppShell, openSettings } from "../support/helpers/app";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import {
  expectNewWorkspaceDraft,
  expectNewWorkspaceProjectSelected,
  fillNewWorkspaceDraft,
  openGlobalNewWorkspaceComposer,
  selectNewWorkspaceHost,
} from "../support/helpers/new-workspace";
import { seedWorkspace } from "../support/helpers/seed-client";
import { getServerId } from "../support/helpers/server-id";
import { clickSettingsBackToWorkspace } from "../support/helpers/settings";
import { switchWorkspaceViaSidebar } from "../support/helpers/workspace-ui";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

async function startRecording(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Start dictation", exact: true }).click();
  await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeVisible();
}

async function waitForCapturedSecond(page: Page): Promise<void> {
  await expect(page.getByText(/^(?!00:0[01]$)\d{2}:\d{2}$/)).toBeVisible();
}

async function confirmDictationInsert(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Insert transcription", exact: true }).click();
}

async function expectOfflineProcessingWithAudio(page: Page): Promise<void> {
  // Confirming an empty recording closes the bar with a toast; confirming with buffered PCM keeps the overlay in processing with Cancel enabled.
  await expect(page.getByRole("button", { name: "Insert transcription", exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "Retry dictation", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel dictation", exact: true })).toBeEnabled();
}

async function cancelDictation(page: Page): Promise<void> {
  const cancelButton = page.getByRole("button", { name: "Cancel dictation", exact: true });
  await expect(cancelButton).toBeVisible();
  await expect(cancelButton).toBeEnabled();
  await cancelButton.click();
}

async function goOffline(gate: DaemonWebSocketGate): Promise<void> {
  await gate.drop();
  await gate.waitForBlockedConnection();
}

async function waitForAdmittedReconnect(
  gate: DaemonWebSocketGate,
  fetchAgentsBefore: number,
): Promise<void> {
  gate.restore();
  // The client only issues fetch_agents_request after server_info admission sets status="connected"
  // and notifies connection listeners (including DictationTranscriptionTransport).
  await expect
    .poll(() => gate.getClientRequestCount("fetch_agents_request"))
    .toBeGreaterThan(fetchAgentsBefore);
  await gate.waitForServerMessage("fetch_agents_response", fetchAgentsBefore + 1);
}

async function waitForStreamCount(
  dictation: DictationStreamController,
  expected: number,
): Promise<void> {
  await expect.poll(() => dictation.getStreamCount()).toBe(expected);
}

async function waitForStreamChunk(
  dictation: DictationStreamController,
  streamIndex: number,
  seq: number,
  timeout?: number,
): Promise<Buffer> {
  await expect
    .poll(() => dictation.getStreamAt(streamIndex)?.chunks.has(seq) ?? false, { timeout })
    .toBe(true);
  return dictation.getStreamAt(streamIndex)!.chunks.get(seq)!;
}

function dictationPill(page: Page) {
  return page.getByTestId("dictation-pill");
}

function openWorkspace(page: Page, workspaceId: string): Promise<void> {
  return switchWorkspaceViaSidebar({ page, serverId: getServerId(), workspaceId });
}

test.describe("Decoupled dictation capture and transport resilience", () => {
  test("preserves audio across start hang, mid-stream failure replay, offline confirm, and offline cancel", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-decoupling-",
      title: "Dictation decoupling",
    });
    await installSyntheticMicrophone(page);
    const gate = await installDaemonWebSocketGate(page);
    const dictation = createDictationStreamController(gate);

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const toasts = await recordDictationToasts(page);

      await test.step("start hang keeps microphone live and transcribes buffered audio on confirm", async () => {
        dictation.resetStreams();
        dictation.configure({
          holdStart: (attempt) => attempt === 0,
          transcriptText: "Audio survived hung start",
        });

        await startRecording(page);
        await waitForStreamCount(dictation, 1);
        await waitForCapturedSecond(page);

        await confirmDictationInsert(page);
        await expectComposerText(page, "Audio survived hung start");

        const hungStream = dictation.getStreamAt(0);
        const recoveredStream = dictation.getStreamAt(1);
        expect(hungStream?.cancelled).toBe(true);
        expect(recoveredStream?.chunks.size).toBeGreaterThan(0);
        expect(recoveredStream?.finalSeq).toBe((recoveredStream?.chunks.size ?? 0) - 1);
        await fillComposerDraft(page, "");
      });

      await test.step("mid-stream segment failure replays identical pre-failure PCM bytes and transcribes", async () => {
        dictation.resetStreams();
        dictation.configure({
          failChunk: (attempt, seq) =>
            attempt === 0 && seq === 0
              ? { error: "Transient STT disconnect", retryable: true }
              : null,
          transcriptText: "Identical PCM replayed",
        });

        await startRecording(page);
        const firstAttemptBytes = await waitForStreamChunk(dictation, 0, 0);
        // Transport retries automatically without stopping capture and replays exact chunk 0 bytes.
        const replayedBytes = await waitForStreamChunk(dictation, 1, 0, 10_000);
        expect(Buffer.compare(replayedBytes, firstAttemptBytes)).toBe(0);

        await confirmDictationInsert(page);
        await expectComposerText(page, "Identical PCM replayed");
        await fillComposerDraft(page, "");
      });

      await test.step("offline Start and offline Confirm auto-transcribe on reconnect", async () => {
        dictation.resetStreams();
        dictation.configure({ transcriptText: "Offline recording transcribed on reconnect" });

        await goOffline(gate);
        await startRecording(page);
        await waitForCapturedSecond(page);
        expect(dictation.getStreamCount()).toBe(0);

        await confirmDictationInsert(page);
        await expectOfflineProcessingWithAudio(page);
        expect(dictation.getStreamCount()).toBe(0);

        gate.restore();
        await expectComposerText(page, "Offline recording transcribed on reconnect");
        const stream = dictation.getStreamAt(0);
        expect(stream?.chunks.size).toBeGreaterThan(0);
        expect(stream?.finalSeq).toBe((stream?.chunks.size ?? 0) - 1);
      });

      await test.step("clicking Cancel while processing offline discards cleanly without transmitting on reconnect", async () => {
        await fillComposerDraft(page, "Keep draft after offline cancel");
        dictation.resetStreams();
        dictation.configure({ transcriptText: "Must never be transcribed" });

        await goOffline(gate);
        await startRecording(page);
        await waitForCapturedSecond(page);
        await confirmDictationInsert(page);
        await expectOfflineProcessingWithAudio(page);

        await cancelDictation(page);
        await expect(composerLocator(page)).toBeEditable();
        await expectComposerText(page, "Keep draft after offline cancel");

        const fetchAgentsBefore = gate.getClientRequestCount("fetch_agents_request");
        await waitForAdmittedReconnect(gate, fetchAgentsBefore);
        expect(dictation.getStreamCount()).toBe(0);
        await expectComposerText(page, "Keep draft after offline cancel");
      });

      expect(await toasts.messages()).toEqual([]);
    } finally {
      await agent.cleanup();
    }
  });

  test("stays silent through retries and keeps a failed recording for Retry or Discard", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-feedback-",
      title: "Dictation feedback",
    });
    await installSyntheticMicrophone(page);
    const gate = await installDaemonWebSocketGate(page);
    const dictation = createDictationStreamController(gate);

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      const toasts = await recordDictationToasts(page);

      await test.step("retries while recording leave the bar as it was", async () => {
        dictation.configure({
          failChunk: (attempt) =>
            attempt < 2 ? { error: "Transient STT disconnect", retryable: true } : null,
          transcriptText: "Recovered on the third stream",
        });
        await startRecording(page);
        const bar = page.getByTestId("dictation-bar");
        const box = await bar.boundingBox();

        for (const attempt of [1, 2]) {
          await waitForStreamChunk(dictation, attempt, 0, 10_000);
          await expect(bar).toHaveText(/^\d{2}:\d{2}$/);
          expect(await bar.boundingBox()).toEqual(box);
        }

        await confirmDictationInsert(page);
        await expectComposerText(page, "Recovered on the third stream");
        expect(await toasts.messages()).toEqual([]);
        await fillComposerDraft(page, "");
      });

      const failTranscription = async () => {
        dictation.resetStreams();
        dictation.configure({
          failFinish: () => ({ error: "Speech model missing", retryable: false }),
          transcriptText: "Must never be transcribed",
        });
        await startRecording(page);
        await waitForStreamChunk(dictation, 0, 0);
        await confirmDictationInsert(page);
        await expectDictationToast(page, "Transcription failed: Speech model missing");
        await expectDictationDecision(page);
      };

      await test.step("Retry sends the saved recording again", async () => {
        await failTranscription();
        expect(await toasts.messages()).toEqual(["Transcription failed: Speech model missing"]);
        dictation.configure({ transcriptText: "Transcribed after Retry" });
        await retryDictation(page);
        await expectComposerText(page, "Transcribed after Retry");
        const [failed, retried] = [dictation.getStreamAt(0)!, dictation.getStreamAt(1)!];
        expect([...retried.chunks.entries()]).toEqual([...failed.chunks.entries()]);
        await fillComposerDraft(page, "Kept draft");
      });

      await test.step("Discard drops the recording and returns to the draft", async () => {
        await failTranscription();
        await discardDictation(page);
        await expect(composerLocator(page)).toBeEditable();
        await expectComposerText(page, "Kept draft");
        expect(dictation.getStreamCount()).toBe(1);
      });

      await test.step("a lost microphone keeps what it captured for Retry", async () => {
        await fillComposerDraft(page, "");
        dictation.resetStreams();
        dictation.configure({ transcriptText: "Captured before the microphone left" });
        await startRecording(page);
        await waitForStreamChunk(dictation, 0, 0);
        await loseMicrophone(page);
        await expectDictationToast(page, "Recording interrupted");
        await expectDictationDecision(page);
        await retryDictation(page);
        await expectComposerText(page, "Captured before the microphone left");
      });

      await test.step("a recording without audio closes the bar", async () => {
        await withholdMicrophoneAudio(page);
        await startRecording(page);
        await confirmDictationInsert(page);
        await expectDictationToast(page, "No audio captured");
        await expect(page.getByTestId("dictation-bar")).toHaveCount(0);
        await expect(composerLocator(page)).toBeEditable();
        await expectComposerText(page, "Captured before the microphone left");
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("keeps each chat's dictation while the user is elsewhere in the app", async ({ page }) => {
    const first = await seedMockAgentWorkspace({ repoPrefix: "dictation-away-a-", title: "First" });
    const second = await seedMockAgentWorkspace({
      repoPrefix: "dictation-away-b-",
      title: "Second",
    });
    await installSyntheticMicrophone(page);
    const gate = await installDaemonWebSocketGate(page);
    const dictation = createDictationStreamController(gate);

    try {
      await openAgentRoute(page, first);
      await expectComposerVisible(page);

      await test.step("a failed recording is still there after Settings", async () => {
        dictation.configure({
          failFinish: () => ({ error: "Speech model missing", retryable: false }),
          transcriptText: "Must never be transcribed",
        });
        await startRecording(page);
        await waitForStreamChunk(dictation, 0, 0);
        await confirmDictationInsert(page);
        await expectDictationDecision(page);

        await openSettings(page);
        await expect(dictationPill(page)).toHaveCount(0);
        await clickSettingsBackToWorkspace(page);
        await expectDictationDecision(page);
      });

      await test.step("another chat dictates without losing it", async () => {
        await openWorkspace(page, second.workspaceId);
        dictation.configure({ transcriptText: "Spoken in the second chat" });
        await startRecording(page);
        await waitForStreamChunk(dictation, 1, 0);
        await confirmDictationInsert(page);
        await expectComposerText(visibleComposerLocator(page), "Spoken in the second chat");
      });

      await test.step("Retry in the first chat transcribes the same audio", async () => {
        await openWorkspace(page, first.workspaceId);
        await expectDictationDecision(page);
        dictation.configure({ transcriptText: "Recovered in the first chat." });
        await retryDictation(page);
        await expectComposerText(visibleComposerLocator(page), "Recovered in the first chat.");
        const [failed, retried] = [dictation.getStreamAt(0)!, dictation.getStreamAt(2)!];
        expect([...retried.chunks.entries()]).toEqual([...failed.chunks.entries()]);
      });

      await test.step("a second recording is refused while the first chat records", async () => {
        await startRecording(page);
        await openWorkspace(page, second.workspaceId);
        await expect(dictationPill(page)).toBeVisible();
        await page.getByRole("button", { name: "Start dictation", exact: true }).click();
        await expectDictationToast(page, "Already recording in another chat");

        await page.getByRole("button", { name: "Return to chat", exact: true }).click();
        await expect(dictationPill(page)).toHaveCount(0);
        await expect(page.getByTestId("dictation-bar").filter({ visible: true })).toHaveCount(1);
      });

      await test.step("the pill in Settings inserts into the first chat's draft", async () => {
        dictation.configure({ transcriptText: "Stopped from Settings" });
        await openSettings(page);
        await expect(dictationPill(page)).toHaveText(/^\d{2}:\d{2}$/);
        await confirmDictationInsert(page);
        await expect(dictationPill(page)).toHaveCount(0);

        await clickSettingsBackToWorkspace(page);
        await expectComposerText(
          visibleComposerLocator(page),
          "Recovered in the first chat. Stopped from Settings",
        );
      });

      await test.step("a message meant to be sent waits in the draft after a reconnect in Settings", async () => {
        await fillComposerDraft(page, "");
        dictation.resetStreams();
        dictation.configure({ transcriptText: "Read me before sending" });
        await goOffline(gate);
        await startRecording(page);
        await waitForCapturedSecond(page);
        await page
          .getByRole("button", { name: "Insert transcription and send", exact: true })
          .click();
        await openSettings(page);
        await expect(
          dictationPill(page).getByRole("button", { name: "Cancel dictation", exact: true }),
        ).toBeVisible();

        gate.restore();
        await expectDictationToast(page, "Transcription saved to draft", { timeout: 30_000 });
        await expect(dictationPill(page)).toHaveCount(0);
        await clickSettingsBackToWorkspace(page);
        await expectComposerText(visibleComposerLocator(page), "Read me before sending");
        await expect(page.getByTestId("user-message")).toHaveCount(0);
      });
    } finally {
      await first.cleanup();
      await second.cleanup();
    }
  });

  test("stays with New workspace and the host that was chosen there", async ({
    page,
    onCleanup,
  }) => {
    const otherHost = await startIsolatedHostDaemon(`srv_dictation_return_${randomUUID()}`);
    onCleanup(otherHost.close);
    const workspace = await seedMockAgentWorkspace({
      repoPrefix: "dictation-return-",
      title: "Elsewhere",
    });
    onCleanup(workspace.cleanup);
    const project = await seedWorkspace({
      repoPrefix: "dictation-return-host-",
      port: otherHost.port,
    });
    onCleanup(project.cleanup);
    await installSyntheticMicrophone(page);
    const gate = await installDaemonWebSocketGate(page, { port: otherHost.port });
    const dictation = createDictationStreamController(gate);
    dictation.configure({ transcriptText: "Spoken for the other host" });

    const returnToRecording = async () => {
      await dictationPill(page)
        .getByRole("button", { name: "Return to chat", exact: true })
        .click();
      await expect(dictationPill(page)).toHaveCount(0);
      await expect(page.getByTestId("dictation-bar").filter({ visible: true })).toHaveCount(1);
      await expect(page.getByTestId("host-picker-trigger")).toContainText("Other host");
      await expectNewWorkspaceProjectSelected(page, project.projectDisplayName);
    };

    await gotoAppShell(page);
    await addConnectedHostAndReload(page, {
      serverId: otherHost.serverId,
      label: "Other host",
      port: otherHost.port,
      primaryLabel: "This host",
    });
    await openWorkspace(page, workspace.workspaceId);
    await openGlobalNewWorkspaceComposer(page);
    await selectNewWorkspaceHost(page, "Other host");
    await expectNewWorkspaceProjectSelected(page, project.projectDisplayName);
    await startRecording(page);
    await waitForStreamChunk(dictation, 0, 0);

    await test.step("from Settings", async () => {
      await openSettings(page);
      await returnToRecording();
    });

    await test.step("from a workspace that replaced the screen", async () => {
      await openWorkspace(page, workspace.workspaceId);
      await returnToRecording();
    });

    await confirmDictationInsert(page);
    await expectNewWorkspaceDraft(page, "Spoken for the other host");

    await test.step("a message for that host is not sent to the one chosen afterwards", async () => {
      await fillNewWorkspaceDraft(page, "");
      await startRecording(page);
      await waitForStreamChunk(dictation, 1, 0);
      await goOffline(gate);
      await page
        .getByRole("button", { name: "Insert transcription and send", exact: true })
        .click();
      await selectNewWorkspaceHost(page, "This host");
      await expect(page.getByTestId("workspace-create-submit")).toBeEnabled();
      gate.restore();
      await expectDictationToast(page, "Transcription saved to draft", { timeout: 30_000 });
      await expectNewWorkspaceDraft(page, "Spoken for the other host");
      await expect(page).toHaveURL(/\/new(?:\?.*)?$/);
    });
  });
});
