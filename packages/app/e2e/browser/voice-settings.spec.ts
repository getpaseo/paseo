import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "../support/fixtures";
import {
  apiKeyInput,
  baseUrlInput,
  clearApiKeyButton,
  expectSheetClosed,
  expectSpeechSiteSummary,
  keepApiKeyButton,
  openSpeechSite,
  openVoiceSettings,
  providerOption,
  readPersistedSpeechSite,
  readSpeechSite,
  resetSpeechSite,
  routeUnknownDictationProvider,
  saveSpeechSite,
  seedSpeechSite,
  selectComboboxValue,
  withUnwritableDaemonConfig,
} from "../support/helpers/voice-settings";

// E2E daemons pin every speech provider to OpenAI through env vars so no test starts a model
// download. That makes the provider picker read-only here; the env key covers the key fallback.
const ENV_API_KEY = "sk-e2e-env-fallback";
const SAVED_API_KEY = "sk-e2e-saved-key";
const BASE_URL = "http://127.0.0.1:9/v1";

test.use({ e2eDaemonEnvironment: { OPENAI_API_KEY: ENV_API_KEY } });

test("configures custom STT model, clears saved key, avoids missing-key warning, and clears key on host change", async ({
  page,
}) => {
  try {
    await openVoiceSettings(page);
    await expectSpeechSiteSummary(page, "Listening", "OpenAI · gpt-transcribe");

    const sheet = await test.step("the env var decides the provider", async () => {
      const opened = await openSpeechSite(page, "Listening");
      await expect(opened.getByText("Set by PASEO_VOICE_STT_PROVIDER")).toBeVisible();
      await expect(providerOption(opened, "Local")).toBeDisabled();
      await expect(providerOption(opened, "OpenAI")).toHaveAttribute("aria-selected", "true");
      await expect(opened.getByText("Set by OPENAI_API_KEY")).toBeVisible();
      return opened;
    });

    await test.step("saves a key, custom base URL, and custom STT model", async () => {
      await apiKeyInput(sheet).fill(SAVED_API_KEY);
      await baseUrlInput(sheet).fill(BASE_URL);
      await selectComboboxValue(page, sheet, "Model", "whisper-large-v3-turbo");
      await saveSpeechSite(sheet);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.stt"))
        .toMatchObject({
          provider: "openai",
          hasApiKey: true,
          baseUrl: BASE_URL,
          model: "whisper-large-v3-turbo",
        });
    });

    await test.step("clears the saved key and shows no missing-key warning for keyless custom STT", async () => {
      const reopened = await openSpeechSite(page, "Listening");
      await expect(apiKeyInput(reopened)).toHaveValue("");
      await expect(apiKeyInput(reopened)).toHaveAttribute("placeholder", "Saved");
      await expect(reopened.getByText("Set by OPENAI_API_KEY")).toHaveCount(0);
      await expect(baseUrlInput(reopened)).toHaveValue(BASE_URL);
      await expect(reopened.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

      await clearApiKeyButton(reopened).click();
      await expect(reopened.getByText("Saved key will be cleared when you save.")).toBeVisible();
      await expect(apiKeyInput(reopened)).toHaveAttribute("placeholder", "Optional");
      await keepApiKeyButton(reopened).click();
      await expect(apiKeyInput(reopened)).toHaveAttribute("placeholder", "Saved");
      await expect(reopened.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

      await clearApiKeyButton(reopened).click();
      await saveSpeechSite(reopened);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.stt"))
        .toMatchObject({
          provider: "openai",
          hasApiKey: false,
          baseUrl: BASE_URL,
          model: "whisper-large-v3-turbo",
        });
      await expectSpeechSiteSummary(page, "Listening", "OpenAI · whisper-large-v3-turbo");
      await expect(page.getByText("API key missing")).toHaveCount(0);
    });

    await test.step("changing base URL from official OpenAI to a custom host clears the saved key", async () => {
      await seedSpeechSite("voiceMode.stt", {
        provider: "openai",
        apiKey: SAVED_API_KEY,
        baseUrl: null,
        model: null,
      });
      await expect
        .poll(() => readSpeechSite("voiceMode.stt"))
        .toMatchObject({ provider: "openai", hasApiKey: true });

      await openVoiceSettings(page);
      const sheetAgain = await openSpeechSite(page, "Listening");
      await expect(apiKeyInput(sheetAgain)).toHaveAttribute("placeholder", "Saved");
      await baseUrlInput(sheetAgain).fill(BASE_URL);
      await expect(apiKeyInput(sheetAgain)).toHaveAttribute("placeholder", "Optional");
      await expect(
        sheetAgain.getByText("Saved key will be cleared for the new server."),
      ).toBeVisible();
      await saveSpeechSite(sheetAgain);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.stt"))
        .toMatchObject({ provider: "openai", hasApiKey: false, baseUrl: BASE_URL });
    });
  } finally {
    await resetSpeechSite("voiceMode.stt");
  }
});

test("warns on legacy OpenAI TTS, validates Base URL, keeps failed input, and saves custom model, voice, and case-distinct IDs", async ({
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

    await test.step("keeps input on failed save and saves custom URL, model, and voice", async () => {
      await baseUrlInput(sheet).fill(BASE_URL);
      await expect(sheet.getByTestId("voice-tts-discontinued-banner")).toHaveCount(0);
      await expect(apiKeyInput(sheet)).toHaveAttribute("placeholder", "Optional");
      await selectComboboxValue(page, sheet, "Model", "kokoro");
      await selectComboboxValue(page, sheet, "Voice", "af_heart");

      await withUnwritableDaemonConfig(async () => {
        await saveSpeechSite(sheet);
        await expect(page.getByText(/^Unable to update voice settings: /)).toBeVisible();
      });

      await expect(baseUrlInput(sheet)).toHaveValue(BASE_URL);
      await saveSpeechSite(sheet);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.tts"))
        .toMatchObject({
          provider: "openai",
          hasApiKey: false,
          baseUrl: BASE_URL,
          model: "kokoro",
          voice: "af_heart",
        });
      await expectSpeechSiteSummary(page, "Speaking", "OpenAI-compatible · kokoro");
      await expect(page.getByText(DISCONTINUED_MESSAGE)).toHaveCount(0);
    });

    await test.step("allows selecting a case-distinct custom model ID", async () => {
      const reopened = await openSpeechSite(page, "Speaking");
      await expect(reopened.getByRole("button", { name: "Model: kokoro" })).toBeVisible();
      await expect(reopened.getByRole("button", { name: "Voice: af_heart" })).toBeVisible();
      await selectComboboxValue(page, reopened, "Model", "TTS-1");
      await saveSpeechSite(reopened);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.tts"))
        .toMatchObject({
          provider: "openai",
          hasApiKey: false,
          baseUrl: BASE_URL,
          model: "TTS-1",
          voice: "af_heart",
        });
      await expectSpeechSiteSummary(page, "Speaking", "OpenAI-compatible · TTS-1");
    });
  } finally {
    await resetSpeechSite("voiceMode.tts");
  }
});

test("opens an unknown provider sheet and lets the user switch back to Local", async ({ page }) => {
  const { getSavedPatches } = await routeUnknownDictationProvider(page, "acme-speech");
  await openVoiceSettings(page);
  await expectSpeechSiteSummary(page, "Speech-to-text", "Update the app to configure acme-speech");

  const sheet = await openSpeechSite(page, "Speech-to-text");
  await expect(sheet.getByTestId("voice-unknown-provider-alert")).toContainText(
    "Update the app to configure acme-speech",
  );
  await expect(sheet.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

  await providerOption(sheet, "Local").click();
  await expect(sheet.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await saveSpeechSite(sheet);
  await expectSheetClosed(page);
  expect(getSavedPatches()).toEqual([{ features: { dictation: { stt: { provider: "local" } } } }]);
  await expect
    .poll(() => readPersistedSpeechSite("dictation.stt"))
    .toMatchObject({ provider: "local" });
});

test("discovers models from custom OpenAI-compatible /models endpoints and falls back silently on 404", async ({
  page,
}) => {
  const authHeaders: Array<string | undefined> = [];
  const server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/v1/models") {
      json(200, { data: [{ id: "llama-3.3-70b" }, { id: "voxtral-small-transcribe-3-1" }] });
      return;
    }
    if (req.url === "/auth/v1/models") {
      authHeaders.push(req.headers.authorization);
      if (req.headers.authorization !== "Bearer sk-e2e-models") {
        json(401, { error: "unauthorized" });
        return;
      }
      json(200, { data: [{ id: "voxtral-mini-transcribe-3-1" }] });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await openVoiceSettings(page);

    await test.step("populates and selects a discovered model from a keyless custom endpoint", async () => {
      const sheet = await openSpeechSite(page, "Listening");
      await baseUrlInput(sheet).fill(`${origin}/v1`);
      await sheet.getByRole("button", { name: /^Model: / }).click();
      const option = page.getByRole("option", {
        name: "voxtral-small-transcribe-3-1",
        exact: true,
      });
      await expect(option).toBeVisible();
      await option.click();
      await saveSpeechSite(sheet);
      await expectSheetClosed(page);
      await expect
        .poll(() => readSpeechSite("voiceMode.stt"))
        .toMatchObject({
          provider: "openai",
          baseUrl: `${origin}/v1`,
          model: "voxtral-small-transcribe-3-1",
        });
    });

    await test.step("authenticates discovery with draft and saved API keys", async () => {
      const sheet = await openSpeechSite(page, "Listening");
      await apiKeyInput(sheet).fill("sk-e2e-models");
      await baseUrlInput(sheet).fill(`${origin}/auth/v1`);
      await sheet.getByRole("button", { name: /^Model: / }).click();
      const mini = page.getByRole("option", { name: "voxtral-mini-transcribe-3-1", exact: true });
      await expect(mini).toBeVisible();
      await mini.click();
      await saveSpeechSite(sheet);
      await expectSheetClosed(page);

      // Reopen without re-entering the key: daemon reuses its saved key for the same origin.
      const reopened = await openSpeechSite(page, "Listening");
      await reopened.getByRole("button", { name: /^Model: / }).click();
      await expect(mini).toBeVisible();
      await page.keyboard.press("Escape");
      await reopened.getByRole("button", { name: "Cancel", exact: true }).click();
      await expectSheetClosed(page);
      expect(authHeaders).toContain("Bearer sk-e2e-models");
    });

    await test.step("falls back silently to preset options when /models returns 404", async () => {
      const sheet = await openSpeechSite(page, "Listening");
      await baseUrlInput(sheet).fill(`${origin}/missing/v1`);
      await sheet.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByRole("option", { name: "whisper-1", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
      await expectSheetClosed(page);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await resetSpeechSite("voiceMode.stt");
  }
});
