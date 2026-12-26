import { expect, test } from "../support/fixtures";
import {
  apiKeyInput,
  baseUrlInput,
  expectSheetClosed,
  expectSpeechSiteSummary,
  openSpeechSite,
  openVoiceSettings,
  providerOption,
  readSpeechSite,
  resetSpeechSite,
  saveSpeechSite,
  seedSpeechSite,
  withUnwritableDaemonConfig,
} from "../support/helpers/voice-settings";

// E2E daemons pin every speech provider to OpenAI through env vars so no test starts a model
// download. That makes the provider picker read-only here; the env key covers the key fallback.
const ENV_API_KEY = "sk-e2e-env-fallback";
const SAVED_API_KEY = "sk-e2e-saved-key";
const BASE_URL = "http://127.0.0.1:9/v1";

test.use({ e2eDaemonEnvironment: { OPENAI_API_KEY: ENV_API_KEY } });

test("configures an env-pinned OpenAI site and keeps the saved key on later saves", async ({
  page,
}) => {
  try {
    await openVoiceSettings(page);
    await expectSpeechSiteSummary(page, "Listening", "OpenAI · whisper-1");

    const sheet = await test.step("the env var decides the provider", async () => {
      const opened = await openSpeechSite(page, "Listening");
      await expect(opened.getByText("Set by PASEO_VOICE_STT_PROVIDER")).toBeVisible();
      await expect(providerOption(opened, "Local")).toBeDisabled();
      await expect(providerOption(opened, "OpenAI")).toHaveAttribute("aria-selected", "true");
      await expect(opened.getByText("Set by OPENAI_API_KEY")).toBeVisible();
      return opened;
    });

    await test.step("a saved key and base URL win over the env key", async () => {
      await apiKeyInput(sheet).fill(SAVED_API_KEY);
      await baseUrlInput(sheet).fill(BASE_URL);
      await saveSpeechSite(sheet);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.stt"))
        .toMatchObject({ provider: "openai", hasApiKey: true, baseUrl: BASE_URL });
    });

    await test.step("reopening shows the key as saved without revealing it", async () => {
      const reopened = await openSpeechSite(page, "Listening");
      await expect(apiKeyInput(reopened)).toHaveValue("");
      await expect(apiKeyInput(reopened)).toHaveAttribute("placeholder", "Saved");
      await expect(reopened.getByText("Set by OPENAI_API_KEY")).toHaveCount(0);
      await expect(baseUrlInput(reopened)).toHaveValue(BASE_URL);
      await expect(reopened.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    });

    await test.step("clearing the base URL keeps the saved key", async () => {
      const sheetAgain = page.getByRole("dialog");
      await baseUrlInput(sheetAgain).fill("");
      await saveSpeechSite(sheetAgain);
      await expectSheetClosed(page);
      const site = await readSpeechSite("voiceMode.stt");
      expect(site).toMatchObject({ provider: "openai", hasApiKey: true });
      expect(site).not.toHaveProperty("baseUrl");
    });
  } finally {
    await resetSpeechSite("voiceMode.stt");
  }
});

test("warns on legacy OpenAI TTS, validates Base URL, keeps failed input, and saves a keyless custom server", async ({
  page,
}) => {
  const DISCONTINUED_MESSAGE =
    "OpenAI discontinued Text-to-Speech on Jan 6, 2027. Switch to Local or enter an OpenAI-compatible server URL.";
  try {
    await seedSpeechSite("voiceMode.tts", { provider: "openai", apiKey: SAVED_API_KEY });
    await openVoiceSettings(page);

    await test.step("shows the discontinued warning row for legacy OpenAI TTS", async () => {
      await expectSpeechSiteSummary(page, "Speaking", "OpenAI-compatible · Server URL required");
      await expect(page.getByText(DISCONTINUED_MESSAGE)).toBeVisible();
    });

    const sheet =
      await test.step("shows the warning banner and rejects empty or api.openai.com URLs", async () => {
        const opened = await openSpeechSite(page, "Speaking");
        await expect(providerOption(opened, "OpenAI-compatible")).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(opened.getByTestId("voice-tts-discontinued-banner")).toContainText(
          DISCONTINUED_MESSAGE,
        );
        await expect(opened.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

        await baseUrlInput(opened).fill("https://api.openai.com/v1");
        await expect(
          opened.getByText(
            "OpenAI's hosted Text-to-Speech endpoint is discontinued. Enter another server URL.",
          ),
        ).toBeVisible();
        await expect(opened.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

        await baseUrlInput(opened).fill("");
        await expect(
          opened.getByText("Enter an OpenAI-compatible server URL.", { exact: true }),
        ).toBeVisible();
        await expect(opened.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
        return opened;
      });

    await test.step("keeps input on failed save and saves a custom server URL", async () => {
      await baseUrlInput(sheet).fill(BASE_URL);
      await expect(sheet.getByTestId("voice-tts-discontinued-banner")).toHaveCount(0);

      await withUnwritableDaemonConfig(async () => {
        await saveSpeechSite(sheet);
        await expect(page.getByText(/^Unable to update voice settings: /)).toBeVisible();
      });

      await expect(baseUrlInput(sheet)).toHaveValue(BASE_URL);
      await saveSpeechSite(sheet);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.tts"))
        .toMatchObject({ provider: "openai", baseUrl: BASE_URL });
      await expectSpeechSiteSummary(page, "Speaking", "OpenAI-compatible · tts-1");
      await expect(page.getByText(DISCONTINUED_MESSAGE)).toHaveCount(0);
    });

    await test.step("shows no API key missing warning for a keyless custom TTS server", async () => {
      await seedSpeechSite("voiceMode.tts", {
        provider: "openai",
        baseUrl: BASE_URL,
        apiKey: null,
      });
      await expect
        .poll(() => readSpeechSite("voiceMode.tts"))
        .toMatchObject({ provider: "openai", baseUrl: BASE_URL, hasApiKey: false });
      await openVoiceSettings(page);
      await expectSpeechSiteSummary(page, "Speaking", "OpenAI-compatible · tts-1");
      await expect(page.getByText("API key missing")).toHaveCount(0);
      const reopened = await openSpeechSite(page, "Speaking");
      await expect(apiKeyInput(reopened)).toHaveAttribute("placeholder", "Optional");
      await expect(reopened.getByTestId("voice-tts-discontinued-banner")).toHaveCount(0);
    });
  } finally {
    await resetSpeechSite("voiceMode.tts");
  }
});
