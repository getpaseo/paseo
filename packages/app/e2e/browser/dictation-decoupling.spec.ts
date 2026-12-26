import { expect, test } from "../support/fixtures";
import { expectComposerText, expectComposerVisible } from "../support/helpers/composer";
import {
  expectDictationProcessing,
  expectDictationRecording,
  insertDictation,
  installDictationFaultHarness,
  installSyntheticMicrophone,
  startDictation,
} from "../support/helpers/dictation";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

test.describe("Decoupled dictation resilience", () => {
  test("keeps recording alive across a 15s start hang, retries, and transcribes preserved audio", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-start-hang-",
      title: "Dictation start hang",
    });
    const transcript = "Preserved across the start timeout";
    await installSyntheticMicrophone(page);
    const harness = await installDictationFaultHarness(page, {
      transcript,
      hangStartAttempts: 1,
    });

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("start dictation while the server hangs the first stream start", async () => {
        await startDictation(page);
        await expectDictationRecording(page);
        await harness.waitForStartCount(1);
      });

      await test.step("recording stays active through timeout and retries with buffered audio", async () => {
        await harness.waitForStartCount(2, 25_000);
        const [firstId, secondId] = harness.getStartedStreamIds();
        expect(harness.getCancelledStreamIds()).toContain(firstId);
        await expectDictationRecording(page);
        await harness.waitForStreamChunks(secondId, 2);
        expect(harness.getChunkSeqsForStream(secondId)[0]).toBe(0);
      });

      await test.step("confirm inserts the full transcript from preserved audio", async () => {
        await insertDictation(page);
        await expectComposerText(page, transcript);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("preserves audio across a mid-stream segment failure and succeeds on automatic retry", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-midstream-fail-",
      title: "Dictation mid-stream failure",
    });
    const transcript = "Recovered after mid-stream error";
    await installSyntheticMicrophone(page);
    const harness = await installDictationFaultHarness(page, {
      transcript,
      failChunkOnce: {
        streamIndex: 0,
        seq: 0,
        error: "Temporary STT worker failure",
        retryable: true,
      },
    });

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("start recording and trigger a retryable mid-stream server error", async () => {
        await startDictation(page);
        await expectDictationRecording(page);
        await harness.waitForStartCount(2);
      });

      await test.step("recording stays alive and replays chunks from seq 0 on the retry stream", async () => {
        const [, secondId] = harness.getStartedStreamIds();
        await expectDictationRecording(page);
        await harness.waitForStreamChunks(secondId, 2);
        expect(harness.getChunkSeqsForStream(secondId)[0]).toBe(0);
      });

      await test.step("confirm transcribes the recovered recording", async () => {
        await insertDictation(page);
        await expectComposerText(page, transcript);
      });
    } finally {
      await agent.cleanup();
    }
  });

  test("allows offline Start and offline Confirm, then auto-transcribes on reconnect", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-offline-flow-",
      title: "Dictation offline flow",
    });
    const transcript = "Recorded and confirmed offline";
    await installSyntheticMicrophone(page);
    const harness = await installDictationFaultHarness(page, { transcript });

    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);

      await test.step("disconnect host and start local dictation while offline", async () => {
        await harness.goOffline();
        await expect(
          page.getByRole("button", { name: "Start dictation", exact: true }),
        ).toBeEnabled();
        await startDictation(page);
        await expectDictationRecording(page);
        // Wait for local PCM capture to buffer at least one 1s segment while offline.
        await expect(page.getByText(/^00:0[1-9]$/)).toBeVisible({ timeout: 5_000 });
        expect(harness.getStartedStreamIds()).toHaveLength(0);
      });

      await test.step("confirm while still offline holds the sealed audio waiting for host", async () => {
        await insertDictation(page);
        await expectDictationProcessing(page);
        expect(harness.getStartedStreamIds()).toHaveLength(0);
      });

      await test.step("reconnecting automatically uploads preserved audio and inserts transcript", async () => {
        harness.comeOnline();
        await expectComposerText(page, transcript);
        const [streamId] = harness.getStartedStreamIds();
        expect(streamId).toBeDefined();
        expect(harness.getChunkSeqsForStream(streamId)[0]).toBe(0);
        expect(harness.getFinishSeqForStream(streamId)).toBeGreaterThanOrEqual(0);
      });
    } finally {
      harness.comeOnline();
      await agent.cleanup();
    }
  });
});
