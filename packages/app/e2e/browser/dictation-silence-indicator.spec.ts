import { expect, test, type Page } from "../support/fixtures";
import { expectComposerVisible } from "../support/helpers/composer";
import { installSyntheticMicrophone, observeDictation } from "../support/helpers/dictation";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";

// The recorder streams to the real daemon. Cancelling never asks for a transcript,
// so the closed local endpoint is never called.
test.use({
  e2eDaemonEnvironment: {
    PASEO_DICTATION_ENABLED: "1",
    PASEO_DICTATION_SILENCE_PEAK_THRESHOLD: "300",
    OPENAI_STT_API_KEY: "local-test",
    OPENAI_STT_BASE_URL: "http://127.0.0.1:9/v1",
    OPENAI_API_KEY: "unused-for-cancelled-recordings",
    OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
  },
});

// Light theme tokens: surface3 while silent, accent while sound is heard.
const SILENT_BACKGROUND = "rgb(228, 228, 231)";
const HEARING_BACKGROUND = "rgb(32, 116, 74)";

async function expectRecorderBackground(page: Page, input: { silent: boolean; color: string }) {
  const agent = await seedMockAgentWorkspace({
    repoPrefix: "dictation-silence-",
    title: "Silence indicator",
  });
  await installSyntheticMicrophone(page, { silent: input.silent });
  const observed = observeDictation(page);
  try {
    await openAgentRoute(page, agent);
    await expectComposerVisible(page);
    await page.getByRole("button", { name: "Start dictation", exact: true }).click();
    await observed.waitForAudio();
    await expect(page.getByTestId("dictation-overlay")).toHaveCSS("background-color", input.color);
    await page.getByRole("button", { name: "Cancel dictation", exact: true }).click();
    await expect(page.getByTestId("dictation-overlay")).toHaveCount(0);
  } finally {
    await agent.cleanup();
  }
}

test.describe("Dictation silence indicator", () => {
  test("turns the recorder gray while the microphone hears only silence", async ({ page }) => {
    await expectRecorderBackground(page, { silent: true, color: SILENT_BACKGROUND });
  });

  test("keeps the accent color while sound is heard", async ({ page }) => {
    await expectRecorderBackground(page, { silent: false, color: HEARING_BACKGROUND });
  });
});
