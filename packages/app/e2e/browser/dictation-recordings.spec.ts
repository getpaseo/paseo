import { buildSettingsHostSectionRoute } from "@/utils/host-routes";
import { expect, test as base } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import {
  discardDictation,
  installSyntheticMicrophone,
  observeDictation,
  recordDictation,
} from "../support/helpers/dictation";
import {
  startFakeSpeechToText,
  type FakeSpeechToText,
} from "../support/helpers/fake-speech-to-text";
import { addOfflineHostAndReload } from "../support/helpers/hosts";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { openVoiceSettings } from "../support/helpers/voice-settings";

const TRANSCRIPT = "Transcribed again from the saved recording";
const EMPTY_REASON = "No transcription was returned. Tap retry to try again.";
const OFFLINE_HOST = "dictation-recordings-offline";

// The daemon is real; only its speech recognizer is a loopback fake.
const test = base.extend<object, { speechToText: FakeSpeechToText }>({
  speechToText: [
    // oxlint-disable-next-line no-empty-pattern -- Playwright requires destructuring for fixture dependency discovery.
    async ({}, provide) => {
      const fake = await startFakeSpeechToText();
      try {
        await provide(fake);
      } finally {
        await fake.close();
      }
    },
    { scope: "worker" },
  ],
  e2eDaemonEnvironment: [
    async ({ speechToText }, provide) => {
      await provide(speechToText.env);
    },
    { scope: "worker" },
  ],
});

test.describe("Recent dictations", () => {
  test("keeps a dismissed empty dictation and transcribes it again from Settings", async ({
    page,
    speechToText,
  }) => {
    const agent = await seedMockAgentWorkspace({
      repoPrefix: "dictation-recordings-",
      title: "Recent dictations",
    });
    await installSyntheticMicrophone(page);
    const observed = observeDictation(page);
    try {
      speechToText.respondWith("");
      await openAgentRoute(page, agent);
      await expectComposerVisible(page);
      await recordDictation(page, observed);
      await expect(page.getByText(EMPTY_REASON, { exact: true })).toBeVisible();
      expect(speechToText.requestCount()).toBeGreaterThan(0);
      await discardDictation(page);

      await openVoiceSettings(page);
      const section = page.getByTestId("voice-recent-dictations");
      await expect(section.getByText(EMPTY_REASON, { exact: true })).toBeVisible();

      speechToText.respondWith(TRANSCRIPT);
      await section.getByRole("button", { name: "Retry", exact: true }).click();

      await expect(section.getByText(TRANSCRIPT)).toBeVisible();
      await expect(section.getByText(EMPTY_REASON, { exact: true })).toHaveCount(0);

      // The recordings are on this device, so an offline host still lists them.
      await addOfflineHostAndReload(page, { serverId: OFFLINE_HOST, label: "Offline host" });
      await page.goto(buildSettingsHostSectionRoute(OFFLINE_HOST, "voice"));
      await expect(
        page.getByText("Connect to this host to configure voice.", { exact: true }),
      ).toBeVisible();
      const offlineSection = page.getByTestId("voice-recent-dictations");
      await expect(offlineSection.getByText(TRANSCRIPT)).toBeVisible();
      await expect(
        offlineSection.getByRole("button", { name: "Retry", exact: true }),
      ).toBeDisabled();
    } finally {
      await agent.cleanup();
    }
  });
});
