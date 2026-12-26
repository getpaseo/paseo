import { expect, test } from "../support/fixtures";
import {
  composerLocator,
  expectComposerText,
  expectComposerVisible,
  fillComposerDraft,
} from "../support/helpers/composer";
import {
  discardDictation,
  expectEmptyDictation,
  installSyntheticMicrophone,
  observeDictation,
  recordDictation,
  retryDictation,
} from "../support/helpers/dictation";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

// Silence is finalized by the real daemon without calling a transcription service.
// The closed local endpoint also lets non-silent input exercise transcription failure.
test.use({
  e2eDaemonEnvironment: {
    PASEO_DICTATION_ENABLED: "1",
    PASEO_DICTATION_SILENCE_PEAK_THRESHOLD: "300",
    OPENAI_STT_API_KEY: "local-test",
    OPENAI_STT_BASE_URL: "http://127.0.0.1:9/v1",
    OPENAI_API_KEY: "unused-for-silent-recordings",
    OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
  },
});

test.describe("Dictation empty result", () => {
  test("the daemon accepts the same recording through repeated empty-result retries", async ({
    page,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-empty-",
      title: "Empty dictation",
    });
    await installSyntheticMicrophone(page, { silent: true });
    const observed = observeDictation(page);
    try {
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await fillComposerDraft(page, "Keep this draft");
      await recordDictation(page, observed);
      await expectEmptyDictation(page);
      // Dictation toggle shortcut retries buffered audio instead of wiping it.
      await page.keyboard.press("ControlOrMeta+d");
      await expect.poll(() => observed.recordings.length).toBe(2);
      await expectEmptyDictation(page);
      // Realtime voice shortcut and bare Enter still do not replace the empty result.
      await page.keyboard.press("ControlOrMeta+Shift+d");
      await page.keyboard.press("Enter");
      await expectEmptyDictation(page);
      await page.getByRole("button", { name: "Retry dictation" }).press("Enter");
      await expect.poll(() => observed.recordings.length).toBe(3);
      await expectEmptyDictation(page);
      await retryDictation(page);
      await expect.poll(() => observed.recordings.length).toBe(4);
      await expectEmptyDictation(page);

      expect(observed.recordings).toHaveLength(4);
      expect(observed.recordings[0].audio.length).toBeGreaterThan(0);
      expect(observed.recordings[0].finalSeq).toBe(observed.recordings[0].audio.length - 1);
      expect(observed.recordings[0].text).toBe("");
      expect(observed.recordings[1]).toEqual(observed.recordings[0]);
      expect(observed.recordings[2]).toEqual(observed.recordings[0]);
      expect(observed.recordings[3]).toEqual(observed.recordings[0]);
      await page.getByRole("button", { name: "Cancel dictation" }).press("Enter");
      await expect(composerLocator(page)).toBeEditable();
      await expectComposerText(page, "Keep this draft");
    } finally {
      await agent.cleanup();
    }
  });

  test.describe("narrow composer", () => {
    test.use({ viewport: { width: 390, height: 844 } });
    test("explains and discards an empty result", async ({ page }) => {
      const agent = await seedMockAgentWorkspace({
        repoPrefix: "dictation-silent-",
        title: "Silent dictation",
      });
      await installSyntheticMicrophone(page, { silent: true });
      const observed = observeDictation(page);
      try {
        await openAgentRoute(page, agent);
        await expectComposerVisible(page);
        await composerLocator(page).press("ControlOrMeta+d");
        await observed.waitForAudio();
        await page.keyboard.press("ControlOrMeta+d");
        await expectEmptyDictation(page);
        await page.keyboard.press("Escape");
        await expect(composerLocator(page)).toBeEditable();
        await expect(composerLocator(page)).toBeFocused();
        await expectComposerText(page, "");
      } finally {
        await agent.cleanup();
      }
    });
  });
});

test("keeps the timer visible when transcription fails", async ({ page }) => {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "dictation-error-",
    title: "Transcription error",
  });
  await installSyntheticMicrophone(page);
  const observed = observeDictation(page);
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await recordDictation(page, observed);
    // OpenAI SDK retries (2x) plus transport retries (3x with 1s/2s/4s backoff) take up to ~20s.
    await expect(page.getByText(/^Dictation failed/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Retry dictation" })).toBeVisible();
    await expect(page.getByText(/^\d{2}:\d{2}$/)).toBeVisible();
    await discardDictation(page);
    await expect(composerLocator(page)).toBeEditable();
  } finally {
    await agent.cleanup();
  }
});
