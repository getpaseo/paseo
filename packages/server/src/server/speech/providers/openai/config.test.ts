import { describe, expect, test } from "vitest";
import { PersistedConfigSchema } from "../../../persisted-config.js";
import { classifyOpenAiBaseUrl, resolveOpenAiSpeechConfig } from "./config.js";
import type { RequestedSpeechProviders } from "../../speech-types.js";

const ALL_OPENAI: RequestedSpeechProviders = {
  dictationStt: { provider: "openai", explicit: true },
  voiceTurnDetection: { provider: "local", explicit: false },
  voiceStt: { provider: "openai", explicit: true },
  voiceTts: { provider: "openai", explicit: true },
};
function resolve(input: unknown, env: NodeJS.ProcessEnv = {}) {
  return resolveOpenAiSpeechConfig({
    persisted: PersistedConfigSchema.parse(input),
    env,
    providers: ALL_OPENAI,
  });
}

describe("classifyOpenAiBaseUrl", () => {
  test.each([
    undefined,
    "",
    "   ",
    "https://api.openai.com/v1",
    "https://API.OPENAI.COM:443/v1",
    "https://api.openai.com",
  ])("classifies %o as official_openai", (baseUrl) => {
    expect(classifyOpenAiBaseUrl(baseUrl)).toBe("official_openai");
  });

  test.each([
    "http://127.0.0.1:8000/v1",
    "https://api.groq.com/openai/v1",
    "https://api.openai.com.evil.example/v1",
    "https://evil.example/api.openai.com/v1",
    "https://speech.example.com/v1",
  ])("classifies %o as custom_compatible", (baseUrl) => {
    expect(classifyOpenAiBaseUrl(baseUrl)).toBe("custom_compatible");
  });
});

describe("resolveOpenAiSpeechConfig", () => {
  test("treats empty credentials as unset", () => {
    expect(resolve({}, { OPENAI_API_KEY: "", OPENAI_STT_API_KEY: " " })).toBeUndefined();
  });
  test("uses endpoint env before global env and ignores empty fallbacks", () => {
    const result = resolve(
      {},
      {
        OPENAI_API_KEY: " global ",
        OPENAI_BASE_URL: " https://global/v1 ",
        OPENAI_STT_API_KEY: " stt ",
        OPENAI_STT_BASE_URL: " https://stt/v1 ",
        OPENAI_TTS_API_KEY: " ",
        OPENAI_TTS_BASE_URL: "",
      },
    );
    expect(result?.dictationStt).toEqual({
      apiKey: "stt",
      baseUrl: "https://stt/v1",
      model: "whisper-1",
    });
    expect(result?.stt).toEqual({
      apiKey: "stt",
      baseUrl: "https://stt/v1",
      model: "whisper-1",
    });
    expect(result?.tts).toEqual({
      apiKey: "global",
      baseUrl: "https://global/v1",
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
    });
  });
  test("refuses official api.openai.com TTS even with an API key, empty baseUrl, or explicit api.openai.com", () => {
    expect(
      resolve(
        {
          features: {
            voiceMode: {
              tts: { provider: "openai", apiKey: "sk-test" },
            },
          },
        },
        { OPENAI_API_KEY: "sk-env", OPENAI_TTS_API_KEY: "sk-tts-env" },
      )?.tts,
    ).toBeUndefined();

    expect(
      resolve(
        {
          features: {
            voiceMode: {
              tts: { provider: "openai", apiKey: "sk-test", baseUrl: "https://api.openai.com/v1" },
            },
          },
        },
        { OPENAI_TTS_BASE_URL: "http://127.0.0.1:8880/v1" },
      )?.tts,
    ).toBeUndefined();

    expect(
      resolve(
        {
          features: {
            voiceMode: {
              tts: { provider: "openai" },
            },
          },
        },
        { OPENAI_TTS_BASE_URL: "https://API.OPENAI.COM/v1", OPENAI_TTS_API_KEY: "sk-tts-env" },
      )?.tts,
    ).toBeUndefined();
  });
  test("accepts custom TTS baseUrl from OPENAI_TTS_BASE_URL with or without an API key", () => {
    const keyless = resolve({}, { OPENAI_TTS_BASE_URL: "http://127.0.0.1:8880/v1" });
    expect(keyless?.tts).toEqual({
      baseUrl: "http://127.0.0.1:8880/v1",
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
    });

    const keyed = resolve(
      {},
      { OPENAI_TTS_BASE_URL: "http://127.0.0.1:8880/v1", OPENAI_TTS_API_KEY: "tts-env-key" },
    );
    expect(keyed?.tts).toEqual({
      apiKey: "tts-env-key",
      baseUrl: "http://127.0.0.1:8880/v1",
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
    });
  });
  test("loads legacy config.json with provider openai TTS and no baseUrl without throwing or mutating", () => {
    const raw = {
      features: {
        voiceMode: {
          enabled: true,
          tts: { provider: "openai", apiKey: "sk-legacy", model: "tts-1", voice: "nova" },
        },
      },
    };
    const persisted = PersistedConfigSchema.parse(raw);
    expect(persisted.features?.voiceMode?.tts).toEqual({
      provider: "openai",
      apiKey: "sk-legacy",
      model: "tts-1",
      voice: "nova",
    });
    expect(resolve(raw)?.tts).toBeUndefined();
  });
  test("isolates site custom baseUrl from env OpenAI keys and allows keyless operation", () => {
    const result = resolve(
      {
        features: {
          dictation: {
            stt: {
              provider: "openai",
              baseUrl: "http://127.0.0.1:8000/v1",
            },
          },
          voiceMode: {
            stt: {
              provider: "openai",
              baseUrl: "https://speaches.example.com/v1",
              apiKey: "site-stt-key",
              model: "whisper-large-v3",
            },
            tts: {
              provider: "openai",
              baseUrl: "http://127.0.0.1:8880/v1",
            },
          },
        },
      },
      {
        OPENAI_API_KEY: "sk-host-global",
        OPENAI_STT_API_KEY: "sk-host-stt",
        OPENAI_TTS_API_KEY: "sk-host-tts",
      },
    );
    expect(result?.dictationStt).toEqual({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "whisper-1",
    });
    expect(result?.stt).toEqual({
      apiKey: "site-stt-key",
      baseUrl: "https://speaches.example.com/v1",
      model: "whisper-large-v3",
    });
    expect(result?.tts).toEqual({
      baseUrl: "http://127.0.0.1:8880/v1",
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
    });
  });
  test("allows env custom baseUrl to run keyless or use env keys", () => {
    const keyless = resolve({}, { OPENAI_STT_BASE_URL: "http://127.0.0.1:8000/v1" });
    expect(keyless?.dictationStt).toEqual({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "whisper-1",
    });
    expect(keyless?.stt).toEqual({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "whisper-1",
    });
    expect(keyless?.tts).toBeUndefined();

    const keyed = resolve(
      {},
      {
        OPENAI_BASE_URL: "http://127.0.0.1:9000/v1",
        OPENAI_API_KEY: "env-custom-key",
      },
    );
    expect(keyed?.dictationStt).toEqual({
      apiKey: "env-custom-key",
      baseUrl: "http://127.0.0.1:9000/v1",
      model: "whisper-1",
    });
    expect(keyed?.tts).toEqual({
      apiKey: "env-custom-key",
      baseUrl: "http://127.0.0.1:9000/v1",
      model: "tts-1",
      voice: "alloy",
      responseFormat: "pcm",
    });
  });
  test("keeps requiring API key when site or env baseUrl points at api.openai.com", () => {
    expect(
      resolve(
        {
          features: {
            dictation: { stt: { provider: "openai", baseUrl: "https://API.OPENAI.COM/v1" } },
          },
        },
        {},
      ),
    ).toBeUndefined();

    const withEnvFallback = resolve(
      {
        features: {
          dictation: { stt: { provider: "openai", baseUrl: "https://api.openai.com/v1" } },
        },
      },
      { OPENAI_STT_API_KEY: "sk-stt-env" },
    );
    expect(withEnvFallback?.dictationStt).toEqual({
      apiKey: "sk-stt-env",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-transcribe",
    });
  });
  test.each([
    "whisper-1",
    "gpt-4o-transcribe",
    "gpt-4o-transcribe-diarize",
    "gpt-4o-mini-transcribe",
    "gpt-4o-mini-transcribe-2025-03-20",
    "gpt-4o-mini-transcribe-2025-12-15",
  ])("upgrades retiring model %s to gpt-transcribe on official OpenAI", (retiringModel) => {
    const persisted = PersistedConfigSchema.parse({
      features: {
        dictation: { stt: { provider: "openai", apiKey: "sk-test", model: retiringModel } },
        voiceMode: {
          stt: {
            provider: "openai",
            apiKey: "sk-test",
            baseUrl: "https://api.openai.com/v1",
            model: retiringModel,
          },
        },
      },
    });
    const result = resolveOpenAiSpeechConfig({
      persisted,
      env: {},
      providers: ALL_OPENAI,
    });
    expect(result?.dictationStt?.model).toBe("gpt-transcribe");
    expect(result?.stt?.model).toBe("gpt-transcribe");
    // Does not mutate persisted config in place
    expect(persisted.features?.dictation?.stt?.model).toBe(retiringModel);
  });
  test("each site wins over endpoint and global env credentials and URL", () => {
    const result = resolve(
      {
        features: {
          dictation: {
            stt: {
              provider: "openai",
              apiKey: "dictation",
              baseUrl: "https://dictation/v1",
              model: "dictation-model",
              confidenceThreshold: -1,
            },
          },
          voiceMode: {
            stt: {
              provider: "openai",
              apiKey: "voice",
              baseUrl: "https://voice/v1",
              model: "voice-model",
              confidenceThreshold: -2,
            },
            tts: {
              provider: "openai",
              apiKey: "tts",
              baseUrl: "https://tts/v1",
              model: "kokoro-v1:Q8_0",
              voice: "Aiden",
            },
          },
        },
      },
      {
        OPENAI_API_KEY: "global",
        OPENAI_BASE_URL: "https://global/v1",
        OPENAI_STT_API_KEY: "endpoint",
        OPENAI_STT_BASE_URL: "https://endpoint/v1",
        OPENAI_TTS_API_KEY: "endpoint",
        OPENAI_TTS_BASE_URL: "https://endpoint/v1",
      },
    );
    expect(result?.dictationStt).toEqual({
      apiKey: "dictation",
      baseUrl: "https://dictation/v1",
      model: "dictation-model",
      confidenceThreshold: -1,
    });
    expect(result?.stt).toEqual({
      apiKey: "voice",
      baseUrl: "https://voice/v1",
      model: "voice-model",
      confidenceThreshold: -2,
    });
    expect(result?.tts).toEqual({
      apiKey: "tts",
      baseUrl: "https://tts/v1",
      model: "kokoro-v1:Q8_0",
      voice: "Aiden",
      responseFormat: "pcm",
    });
  });
  test("env overrides model, voice and threshold at every OpenAI site", () => {
    const result = resolve(
      {
        features: {
          dictation: { stt: { provider: "openai", model: "dictation", confidenceThreshold: -1 } },
          voiceMode: {
            stt: { provider: "openai", model: "voice", confidenceThreshold: -2 },
            tts: {
              provider: "openai",
              baseUrl: "https://tts.example/v1",
              model: "configured",
              voice: "Aiden",
            },
          },
        },
      },
      {
        OPENAI_API_KEY: "key",
        STT_MODEL: "override",
        TTS_MODEL: "tts-override",
        TTS_VOICE: "Nova",
        STT_CONFIDENCE_THRESHOLD: "-3",
      },
    );
    expect(result?.dictationStt).toEqual({
      apiKey: "key",
      model: "override",
      confidenceThreshold: -3,
    });
    expect(result?.stt).toEqual({ apiKey: "key", model: "override", confidenceThreshold: -3 });
    expect(result?.tts).toMatchObject({
      baseUrl: "https://tts.example/v1",
      model: "tts-override",
      voice: "Nova",
    });
  });
  test("only configures endpoints with credentials and ignores unused TTS options", () => {
    const result = resolve(
      { features: { dictation: { stt: { provider: "openai", apiKey: "dictation" } } } },
      { TTS_VOICE: "arbitrary", TTS_MODEL: "arbitrary" },
    );
    expect(result).toEqual({ dictationStt: { apiKey: "dictation", model: "gpt-transcribe" } });
  });
  test("does not borrow another site's key", () => {
    const result = resolve({
      features: { voiceMode: { stt: { provider: "openai", apiKey: "voice-only" } } },
    });
    expect(result?.dictationStt).toBeUndefined();
    expect(result?.stt).toEqual({ apiKey: "voice-only", model: "gpt-transcribe" });
  });
  test("upgrades retiring STT_MODEL env override on official OpenAI but preserves it on custom URL", () => {
    const official = resolve({}, { OPENAI_API_KEY: "sk-test", STT_MODEL: "whisper-1" });
    expect(official?.stt?.model).toBe("gpt-transcribe");

    const custom = resolve(
      {},
      { OPENAI_STT_BASE_URL: "http://127.0.0.1:8000/v1", STT_MODEL: "whisper-1" },
    );
    expect(custom?.stt?.model).toBe("whisper-1");
  });
});
