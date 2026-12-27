import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "../support/fixtures";
import {
  composerLocator,
  expectComposerText,
  expectComposerVisible,
} from "../support/helpers/composer";
import { installDaemonWebSocketGate } from "../support/helpers/daemon-websocket-gate";
import {
  discardDictation,
  expectDictationDecision,
  expectDictationToast,
  installSyntheticMicrophone,
  retryDictation,
} from "../support/helpers/dictation";
import { createDictationStreamController } from "../support/helpers/dictation-stream-gate";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

test.use({ channel: "chromium", launchOptions: { args: ["--use-fake-device-for-media-stream"] } });

const FAILURE = "Timed out waiting for final transcription";

async function expectValidWavDownload(page: Page): Promise<void> {
  const save = page.getByRole("button", { name: "Save recording", exact: true });
  await expect(save).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent("download"), save.click()]);
  expect(download.suggestedFilename()).toMatch(/^dictation-\d{4}-\d{2}-\d{2}-\d{6}\.wav$/);
  const wav = await readFile(await download.path());
  expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
  expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
  expect(wav.readUInt16LE(20)).toBe(1);
  expect(wav.readUInt16LE(22)).toBe(1);
  expect(wav.readUInt32LE(24)).toBe(16000);
  expect(wav.readUInt32LE(28)).toBe(32000);
  expect(wav.readUInt16LE(32)).toBe(2);
  expect(wav.readUInt16LE(34)).toBe(16);
  const dataBytes = wav.readUInt32LE(40);
  expect(dataBytes).toBeGreaterThan(0);
  expect(wav.length).toBe(44 + dataBytes);
}

test("saves a failed or offline dictation's recording as a WAV file and keeps Retry and Cancel intact", async ({
  page,
}) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "dictation-save-",
    title: "Save failed dictation",
  });
  await installSyntheticMicrophone(page);
  const gate = await installDaemonWebSocketGate(page);
  const dictation = createDictationStreamController(gate);

  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);

    await test.step("failed transcription shows toast and zero-text bar with Save recording beside Retry", async () => {
      dictation.configure({
        failFinish: (attempt) => (attempt === 0 ? { error: FAILURE, retryable: false } : null),
        transcriptText: "Recovered after WAV save",
      });

      await page.getByRole("button", { name: "Start dictation", exact: true }).click();
      await expect(page.getByRole("button", { name: "Save recording", exact: true })).toHaveCount(
        0,
      );
      await expect.poll(() => dictation.getStreamAt(0)?.chunks.has(2) ?? false).toBe(true);
      await page.getByRole("button", { name: "Insert transcription", exact: true }).click();

      await expectDictationToast(page, `Transcription failed: ${FAILURE}`);
      await expectDictationDecision(page);
      await expect(page.getByTestId("dictation-bar")).toHaveText(/^\d{2}:\d{2}$/);
    });

    await test.step("Save recording downloads a valid 16 kHz mono PCM16 WAV without disturbing Retry", async () => {
      await expectValidWavDownload(page);

      // Saving is non-destructive: Retry replays the preserved recording and inserts the transcript.
      await expectDictationDecision(page);
      await retryDictation(page);
      await expectComposerText(page, "Recovered after WAV save");
      await expect(composerLocator(page)).toBeEditable();
    });

    await test.step("offline confirm offers Save recording beside the spinner and Cancel discards cleanly", async () => {
      await gate.drop();
      await gate.waitForBlockedConnection();

      await page.getByRole("button", { name: "Start dictation", exact: true }).click();
      await expect(page.getByText(/^00:0[2-9]$/)).toBeVisible();
      await expect(page.getByRole("button", { name: "Save recording", exact: true })).toHaveCount(
        0,
      );
      await page.getByRole("button", { name: "Insert transcription", exact: true }).click();

      await expect(page.getByTestId("dictation-bar")).toHaveText(/^\d{2}:\d{2}$/);
      await expect(page.getByRole("button", { name: "Retry dictation", exact: true })).toHaveCount(
        0,
      );
      await expectValidWavDownload(page);

      await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
      await expect(composerLocator(page)).toBeEditable();
    });

    await test.step("empty no-transcript state offers Save recording and Discard closes the bar", async () => {
      gate.restore();
      dictation.resetStreams();
      dictation.configure({ transcriptText: "" });

      await page.getByRole("button", { name: "Start dictation", exact: true }).click();
      await expect.poll(() => dictation.getStreamAt(0)?.chunks.has(2) ?? false).toBe(true);
      await page.getByRole("button", { name: "Insert transcription", exact: true }).click();

      await expectDictationToast(page, "No speech detected");
      await expectDictationDecision(page);
      await expectValidWavDownload(page);

      await discardDictation(page);
      await expect(composerLocator(page)).toBeEditable();
    });
  } finally {
    await agent.cleanup();
  }
});
