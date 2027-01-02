import { describe, expect, it } from "vitest";
import type { SpeechSettingsPatch } from "@getpaseo/protocol/speech/rpc-schemas";
import { openSpeechProviderForm, type SpeechProviderFormSnapshot } from "./speech-provider-form";

function open(overrides: Partial<SpeechProviderFormSnapshot> = {}) {
  return openSpeechProviderForm({
    siteId: "voiceMode.stt",
    site: { provider: "local" },
    envOverrides: {},
    ...overrides,
  });
}

async function savedPatch(
  model: ReturnType<typeof open>,
): Promise<SpeechSettingsPatch | undefined> {
  let sent: SpeechSettingsPatch | undefined;
  const result = await model.save(async (patch) => {
    sent = patch;
  });
  expect(result).toEqual({ status: "saved" });
  return sent;
}

describe("speech provider form", () => {
  it("edits and clears local STT language from the saved snapshot", async () => {
    const form = open({ site: { provider: "local", language: "fr" } });
    expect(form.getState()).toMatchObject({ language: "fr", canSave: false });
    form.setLanguage(" de ");
    expect(await savedPatch(form)).toEqual({
      voiceMode: { stt: { provider: "local", language: "de" } },
    });
    const clear = open({ site: { provider: "local", language: "fr" } });
    clear.setLanguage("");
    expect(await savedPatch(clear)).toEqual({
      voiceMode: { stt: { provider: "local", language: null } },
    });
  });

  it("keeps STT language when switching either provider", async () => {
    for (const provider of ["local", "openai"] as const) {
      const form = open({
        site:
          provider === "local"
            ? { provider, language: "fr" }
            : { provider, hasApiKey: false, language: "fr" },
      });
      form.setProvider(provider === "local" ? "openai" : "local");
      expect(await savedPatch(form)).toEqual({
        voiceMode: { stt: { provider: provider === "local" ? "openai" : "local", language: "fr" } },
      });
    }
  });

  it("keeps env-controlled language read-only after switching providers", async () => {
    const form = open({
      site: { provider: "local", language: "fr" },
      envOverrides: { "features.voiceMode.stt.language": "PASEO_VOICE_LANGUAGE" },
    });
    form.setProvider("openai");
    expect(form.getState().fields.language).toEqual({
      envVar: "PASEO_VOICE_LANGUAGE",
      readOnly: true,
    });
    expect(await savedPatch(form)).toEqual({ voiceMode: { stt: { provider: "openai" } } });
  });

  it("switches a site to OpenAI with a key and base URL", async () => {
    const form = open();
    expect(form.getState().canSave).toBe(false);

    form.setProvider("openai");
    form.setApiKey(" sk-test ");
    form.setBaseUrl("http://127.0.0.1:9999/v1");

    expect(await savedPatch(form)).toEqual({
      voiceMode: {
        stt: { provider: "openai", apiKey: "sk-test", baseUrl: "http://127.0.0.1:9999/v1" },
      },
    });
  });

  it("preserves the saved key when editing model or same-host path, and clears it when changing hosts", async () => {
    const sameHost = open({
      siteId: "dictation.stt",
      site: { provider: "openai", hasApiKey: true, baseUrl: "https://a.example/v1" },
    });
    expect(sameHost.getState()).toMatchObject({
      apiKey: "",
      hasSavedApiKey: true,
      willClearApiKey: false,
      canSave: false,
    });
    sameHost.setOpenAiModel("whisper-large-v3-turbo");
    sameHost.setBaseUrl("https://a.example/v2");
    expect(await savedPatch(sameHost)).toEqual({
      dictation: {
        stt: {
          provider: "openai",
          model: "whisper-large-v3-turbo",
          baseUrl: "https://a.example/v2",
        },
      },
    });

    const toOfficial = open({
      siteId: "dictation.stt",
      site: { provider: "openai", hasApiKey: true, baseUrl: "https://a.example/v1" },
    });
    toOfficial.setOpenAiModel("gpt-transcribe");
    toOfficial.setBaseUrl("");
    expect(toOfficial.getState()).toMatchObject({
      apiKeyClearedByHostChange: true,
      willClearApiKey: true,
    });
    expect(await savedPatch(toOfficial)).toEqual({
      dictation: {
        stt: { provider: "openai", model: "gpt-transcribe", baseUrl: null, apiKey: null },
      },
    });
  });

  it("clears a saved API key manually and lets the user keep it or type a new one", async () => {
    const form = open({
      siteId: "dictation.stt",
      site: { provider: "openai", hasApiKey: true },
    });
    expect(form.getState()).toMatchObject({
      hasSavedApiKey: true,
      clearApiKey: false,
      willClearApiKey: false,
      canSave: false,
    });

    form.setClearApiKey(true);
    expect(form.getState()).toMatchObject({
      clearApiKey: true,
      willClearApiKey: true,
      canSave: true,
    });

    form.setClearApiKey(false);
    expect(form.getState()).toMatchObject({
      clearApiKey: false,
      willClearApiKey: false,
      canSave: false,
    });

    form.setClearApiKey(true);
    form.setApiKey("sk-replacement");
    expect(form.getState()).toMatchObject({
      clearApiKey: false,
      willClearApiKey: false,
      canSave: true,
    });
    expect(await savedPatch(form)).toEqual({
      dictation: { stt: { provider: "openai", apiKey: "sk-replacement" } },
    });

    const cleared = open({
      siteId: "dictation.stt",
      site: { provider: "openai", hasApiKey: true },
    });
    cleared.setClearApiKey(true);
    expect(await savedPatch(cleared)).toEqual({
      dictation: { stt: { provider: "openai", apiKey: null } },
    });
  });

  it("auto-clears the saved key on host change and restores it if reverted", async () => {
    const fromOfficial = open({
      siteId: "voiceMode.stt",
      site: { provider: "openai", hasApiKey: true },
    });
    fromOfficial.setBaseUrl("https://api.openai.com/v1");
    expect(fromOfficial.getState()).toMatchObject({
      apiKeyClearedByHostChange: false,
      willClearApiKey: false,
      isCustomBaseUrl: false,
    });

    fromOfficial.setBaseUrl("http://127.0.0.1:8000/v1");
    expect(fromOfficial.getState()).toMatchObject({
      apiKeyClearedByHostChange: true,
      willClearApiKey: true,
      isCustomBaseUrl: true,
      openAiModel: "whisper-1",
      canSave: true,
    });

    // Reverting to official restores the saved key and default display
    fromOfficial.setBaseUrl("");
    expect(fromOfficial.getState()).toMatchObject({
      apiKeyClearedByHostChange: false,
      willClearApiKey: false,
      isCustomBaseUrl: false,
      openAiModel: "gpt-transcribe",
      canSave: false,
    });

    fromOfficial.setBaseUrl("https://my-server.example/v1");
    expect(await savedPatch(fromOfficial)).toEqual({
      voiceMode: {
        stt: { provider: "openai", baseUrl: "https://my-server.example/v1", apiKey: null },
      },
    });

    // Clearing an explicit official URL may expose a hidden custom env URL on older daemons
    const clearExplicitOfficial = open({
      siteId: "voiceMode.stt",
      site: { provider: "openai", hasApiKey: true, baseUrl: "https://api.openai.com/v1" },
    });
    clearExplicitOfficial.setBaseUrl("");
    expect(clearExplicitOfficial.getState()).toMatchObject({
      apiKeyClearedByHostChange: true,
      willClearApiKey: true,
      canSave: true,
    });
    expect(await savedPatch(clearExplicitOfficial)).toEqual({
      voiceMode: { stt: { provider: "openai", baseUrl: null, apiKey: null } },
    });

    // Changing port on the same hostname also clears the saved key
    const portChange = open({
      siteId: "voiceMode.stt",
      site: { provider: "openai", hasApiKey: true, baseUrl: "http://127.0.0.1:8000/v1" },
    });
    portChange.setBaseUrl("http://127.0.0.1:9000/v1");
    expect(portChange.getState()).toMatchObject({
      apiKeyClearedByHostChange: true,
      willClearApiKey: true,
    });

    // Hidden env custom URL + explicit URL cannot prove same host, so it clears the saved key
    const hiddenEnv = open({
      siteId: "voiceMode.stt",
      site: { provider: "openai", hasApiKey: true, hasCustomBaseUrl: true },
      envOverrides: { "features.voiceMode.stt.baseUrl": "OPENAI_STT_BASE_URL" },
    });
    hiddenEnv.setBaseUrl("http://127.0.0.1:8000/v1");
    expect(hiddenEnv.getState()).toMatchObject({
      apiKeyClearedByHostChange: true,
      willClearApiKey: true,
    });
    // Typing a new key for the new host sends the new key instead of null
    hiddenEnv.setApiKey("sk-new");
    expect(hiddenEnv.getState()).toMatchObject({
      apiKeyClearedByHostChange: false,
      willClearApiKey: false,
    });
    expect(await savedPatch(hiddenEnv)).toEqual({
      voiceMode: {
        stt: { provider: "openai", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "sk-new" },
      },
    });
  });

  it("opens an unknown provider without enabling save until switched to local or openai", async () => {
    const form = open({
      siteId: "dictation.stt",
      site: { provider: "unknown", id: "acme-speech" },
    });
    expect(form.getState()).toMatchObject({
      provider: "unknown",
      unknownProviderId: "acme-speech",
      canSave: false,
    });
    expect(await form.save(async () => {})).toEqual({ status: "skipped" });

    form.setProvider("local");
    expect(form.getState()).toMatchObject({
      provider: "local",
      canSave: true,
    });
    expect(await savedPatch(form)).toEqual({
      dictation: { stt: { provider: "local" } },
    });
  });

  it("selects a local model", async () => {
    const form = open({
      siteId: "dictation.stt",
      site: { provider: "local", model: "whisper-tiny" },
    });
    form.setLocalModel("whisper-tiny");
    expect(form.getState().canSave).toBe(false);

    form.setLocalModel("whisper-base");

    expect(await savedPatch(form)).toEqual({
      dictation: { stt: { provider: "local", model: "whisper-base" } },
    });
  });

  it("saves a changed compute device and leaves an env-controlled one alone", async () => {
    const form = open({ site: { provider: "local" } });
    expect(form.getState()).toMatchObject({ localDevice: "auto", canSave: false });
    form.setLocalDevice("cpu");
    expect(await savedPatch(form)).toEqual({
      voiceMode: { stt: { provider: "local", device: "cpu" } },
    });

    const locked = open({
      site: { provider: "local", device: "gpu" },
      envOverrides: { "features.voiceMode.stt.device": "PASEO_VOICE_LOCAL_STT_DEVICE" },
    });
    locked.setLocalDevice("cpu");
    expect(locked.getState()).toMatchObject({ localDevice: "gpu", canSave: false });
  });

  it("locks fields an env var decides and keeps fallback fields editable", async () => {
    const form = open({
      site: { provider: "openai", hasApiKey: false },
      envOverrides: {
        "features.voiceMode.stt.provider": "PASEO_VOICE_STT_PROVIDER",
        "features.voiceMode.stt.model": "STT_MODEL",
        "features.voiceMode.stt.apiKey": "OPENAI_API_KEY",
      },
    });
    expect(form.getState().fields).toMatchObject({
      provider: { envVar: "PASEO_VOICE_STT_PROVIDER", readOnly: true },
      model: { envVar: "STT_MODEL", readOnly: true },
      apiKey: { envVar: "OPENAI_API_KEY", readOnly: false },
      baseUrl: { envVar: null, readOnly: false },
    });

    form.setProvider("local");
    form.setOpenAiModel("gpt-4o-transcribe");
    form.setApiKey("sk-saved");

    expect(form.getState().provider).toBe("openai");
    expect(await savedPatch(form)).toEqual({
      voiceMode: { stt: { provider: "openai", apiKey: "sk-saved" } },
    });
  });

  it("does not apply the saved provider's env vars to another provider", () => {
    const form = open({
      envOverrides: { "features.voiceMode.stt.model": "PASEO_VOICE_LOCAL_STT_MODEL" },
    });
    expect(form.getState().fields.model.readOnly).toBe(true);

    form.setProvider("openai");

    expect(form.getState().fields.model).toEqual({ envVar: null, readOnly: false });
  });

  it("keeps the input and allows a retry after a failed save", async () => {
    const form = open({ siteId: "voiceMode.tts" });
    form.setProvider("openai");
    form.setBaseUrl("https://speech.example/v1");
    form.setApiKey("sk-test");
    form.setVoice("nova");
    const failure = new Error("disk full");

    const result = await form.save(async () => {
      expect(form.getState()).toMatchObject({ saving: true, canSave: false });
      throw failure;
    });

    expect(result).toEqual({ status: "failed", error: failure });
    expect(form.getState()).toMatchObject({
      provider: "openai",
      baseUrl: "https://speech.example/v1",
      apiKey: "sk-test",
      voice: "nova",
      saving: false,
      canSave: true,
    });
    expect(await savedPatch(form)).toEqual({
      voiceMode: {
        tts: {
          provider: "openai",
          baseUrl: "https://speech.example/v1",
          apiKey: "sk-test",
          voice: "nova",
        },
      },
    });
  });

  it("requires a custom non-OpenAI base URL for Speaking and allows keyless saves", async () => {
    const form = open({
      siteId: "voiceMode.tts",
      site: { provider: "openai", hasApiKey: true },
    });
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: true,
      baseUrlError: "required",
      canSave: false,
    });

    form.setBaseUrl("https://api.openai.com/v1");
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: true,
      baseUrlError: "discontinued",
      showBaseUrlError: true,
      canSave: false,
    });

    form.setBaseUrl("not-a-url");
    expect(form.getState()).toMatchObject({
      baseUrlError: "invalid",
      showBaseUrlError: true,
      canSave: false,
    });

    form.setBaseUrl("");
    expect(form.getState()).toMatchObject({
      baseUrlError: "required",
      showBaseUrlError: true,
      canSave: false,
    });

    form.setBaseUrl("http://127.0.0.1:8880/v1");
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: false,
      baseUrlError: null,
      showBaseUrlError: false,
      canSave: true,
    });
    expect(await savedPatch(form)).toEqual({
      voiceMode: { tts: { provider: "openai", baseUrl: "http://127.0.0.1:8880/v1", apiKey: null } },
    });
  });

  it("allows editing a custom Speaking site without an API key when env provides a custom base URL", async () => {
    const form = open({
      siteId: "voiceMode.tts",
      site: { provider: "openai", hasApiKey: false, hasCustomBaseUrl: true },
      envOverrides: { "features.voiceMode.tts.baseUrl": "OPENAI_TTS_BASE_URL" },
    });
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: false,
      baseUrlError: null,
      canSave: false,
    });

    form.setVoice("nova");
    expect(form.getState().canSave).toBe(true);
    expect(await savedPatch(form)).toEqual({
      voiceMode: { tts: { provider: "openai", voice: "nova" } },
    });
  });

  it("blocks saving a voice edit when env base URL points to official api.openai.com", () => {
    const form = open({
      siteId: "voiceMode.tts",
      site: { provider: "openai", hasApiKey: false, hasCustomBaseUrl: false },
      envOverrides: { "features.voiceMode.tts.baseUrl": "OPENAI_TTS_BASE_URL" },
    });
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: true,
      baseUrlError: "required",
      canSave: false,
    });

    form.setVoice("nova");
    expect(form.getState().canSave).toBe(false);
  });

  it("requires a base URL when clearing a saved custom Speaking URL", () => {
    const form = open({
      siteId: "voiceMode.tts",
      site: {
        provider: "openai",
        hasApiKey: false,
        baseUrl: "http://127.0.0.1:8880/v1",
        hasCustomBaseUrl: true,
      },
    });
    form.setBaseUrl("");
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: true,
      baseUrlError: "required",
      showBaseUrlError: true,
      canSave: false,
    });
  });

  it("flags a legacy Speaking site with explicit api.openai.com baseUrl", () => {
    const form = open({
      siteId: "voiceMode.tts",
      site: { provider: "openai", hasApiKey: false, baseUrl: "https://api.openai.com/v1" },
    });
    expect(form.getState()).toMatchObject({
      isDiscontinuedTts: true,
      baseUrlError: "discontinued",
      showBaseUrlError: true,
      canSave: false,
    });
  });

  it("switches a legacy Speaking site from OpenAI-compatible to Local", async () => {
    const form = open({
      siteId: "voiceMode.tts",
      site: { provider: "openai", hasApiKey: true },
    });
    expect(form.getState().canSave).toBe(false);

    form.setProvider("local");
    expect(form.getState()).toMatchObject({
      provider: "local",
      isDiscontinuedTts: false,
      baseUrlError: null,
      canSave: true,
    });
    expect(await savedPatch(form)).toEqual({
      voiceMode: { tts: { provider: "local" } },
    });
  });
});
