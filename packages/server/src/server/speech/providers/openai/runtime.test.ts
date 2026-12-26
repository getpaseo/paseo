import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";

import { mergeSpeechSettingsPatch, readSpeechSettings } from "../../speech-settings.js";
import { PersistedConfigSchema } from "../../../persisted-config.js";
import type { SpeechToTextProvider, StreamingTranscriptionEvent } from "../../speech-provider.js";
import { resolveOpenAiSpeechConfig } from "./config.js";
import {
  getOpenAiSpeechAvailability,
  initializeOpenAiSpeechServices,
  validateOpenAiCredentialRequirements,
} from "./runtime.js";
import { OpenAISTT } from "./stt.js";
import { OpenAITTS } from "./tts.js";

function createCapturingLogger(): { logger: pino.Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = pino(
    { level: "warn" },
    {
      write(chunk: string) {
        lines.push(chunk);
      },
    },
  );
  return { logger, lines };
}

describe("initializeOpenAiSpeechServices", () => {
  test("uses REST OpenAI STT for voice and dictation", () => {
    const services = initializeOpenAiSpeechServices({
      providers: {
        dictationStt: { provider: "openai", explicit: true },
        voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
        voiceStt: { provider: "openai", explicit: true },
        voiceTts: { provider: "openai", explicit: true },
      },
      openaiConfig: {
        stt: { apiKey: "sk-test" },
        dictationStt: { apiKey: "sk-test" },
        tts: { apiKey: "sk-test", baseUrl: "https://tts.example/v1" },
      },
      existing: {
        turnDetectionService: null,
        sttService: null,
        ttsService: null,
        dictationSttService: null,
      },
      logger: pino({ level: "silent" }),
    });

    expect(services.sttService).toBeInstanceOf(OpenAISTT);
    expect(services.dictationSttService).toBeInstanceOf(OpenAISTT);
    expect(services.ttsService).toBeInstanceOf(OpenAITTS);
    expect(services.ttsService?.id).toBe("openai");
  });

  test("refuses to construct OpenAITTS for official api.openai.com and logs discontinued warning", () => {
    const { logger, lines } = createCapturingLogger();
    const providers = {
      dictationStt: { provider: "local", explicit: false },
      voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
      voiceStt: { provider: "local", explicit: false },
      voiceTts: { provider: "openai", explicit: true },
    } as const;

    for (const openaiConfig of [
      undefined,
      { tts: { apiKey: "sk-test" } },
      { tts: { apiKey: "sk-test", baseUrl: "https://api.openai.com/v1" } },
    ]) {
      lines.length = 0;
      expect(getOpenAiSpeechAvailability(openaiConfig).tts).toBe(false);
      validateOpenAiCredentialRequirements({ providers, openaiConfig, logger });
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("Jan 6, 2027");
      expect(lines[0]).toContain("OpenAI-compatible");

      const services = initializeOpenAiSpeechServices({
        providers,
        openaiConfig,
        existing: {
          turnDetectionService: null,
          sttService: null,
          ttsService: null,
          dictationSttService: null,
        },
        logger,
      });
      expect(services.ttsService).toBeNull();
    }
  });

  test("treats keyless custom baseUrl as available and initializes services without warning", () => {
    const { logger, lines } = createCapturingLogger();
    const providers = {
      dictationStt: { provider: "openai", explicit: true },
      voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
      voiceStt: { provider: "openai", explicit: true },
      voiceTts: { provider: "openai", explicit: true },
    } as const;
    const openaiConfig = {
      dictationStt: { baseUrl: "http://127.0.0.1:8000/v1" },
      stt: { baseUrl: "http://127.0.0.1:8000/v1" },
      tts: { baseUrl: "http://127.0.0.1:8880/v1" },
    };

    expect(getOpenAiSpeechAvailability(openaiConfig)).toEqual({
      stt: true,
      tts: true,
      dictationStt: true,
    });

    validateOpenAiCredentialRequirements({ providers, openaiConfig, logger });
    expect(lines).toEqual([]);

    const services = initializeOpenAiSpeechServices({
      providers,
      openaiConfig,
      existing: {
        turnDetectionService: null,
        sttService: null,
        ttsService: null,
        dictationSttService: null,
      },
      logger,
    });
    expect(services.dictationSttService).toBeInstanceOf(OpenAISTT);
    expect(services.sttService).toBeInstanceOf(OpenAISTT);
    expect(services.ttsService).toBeInstanceOf(OpenAITTS);
  });

  test("still reports missing credentials for official api.openai.com without an API key", () => {
    const { logger, lines } = createCapturingLogger();
    const openaiConfig = {
      dictationStt: { baseUrl: "https://api.openai.com/v1" },
    };

    expect(getOpenAiSpeechAvailability(openaiConfig)).toEqual({
      stt: false,
      tts: false,
      dictationStt: false,
    });

    validateOpenAiCredentialRequirements({
      providers: {
        dictationStt: { provider: "openai", explicit: true },
        voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
        voiceStt: { provider: "local", explicit: false },
        voiceTts: { provider: "local", explicit: false },
      },
      openaiConfig,
      logger,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("dictation.stt");
  });
});

interface CapturedRequest {
  path: string | undefined;
  authorization: string | undefined;
  organization: string | undefined;
  project: string | undefined;
  formData: FormData | null;
}

// An OpenAI-compatible HTTP endpoint that captures wire headers and multipart form fields
// using the standard Fetch Response.formData() parser.
async function startSpeechServer(
  respond: (request: CapturedRequest) => { status?: number; body: unknown } = () => ({
    body: { text: "hello" },
  }),
): Promise<{
  server: Server;
  baseUrl: string;
  requests: CapturedRequest[];
}> {
  const requests: CapturedRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      void (async () => {
        const rawBody = Buffer.concat(chunks);
        const contentType = request.headers["content-type"] ?? "";
        const formData = contentType.startsWith("multipart/form-data")
          ? await new Response(rawBody, { headers: { "content-type": contentType } }).formData()
          : null;
        const captured: CapturedRequest = {
          path: request.url,
          authorization: request.headers.authorization,
          organization:
            typeof request.headers["openai-organization"] === "string"
              ? request.headers["openai-organization"]
              : undefined,
          project:
            typeof request.headers["openai-project"] === "string"
              ? request.headers["openai-project"]
              : undefined,
          formData,
        };
        requests.push(captured);
        const reply = respond(captured);
        response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
        response.end(JSON.stringify(reply.body));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

async function transcribeOnce(
  stt: SpeechToTextProvider | null,
  options: { language?: string; prompt?: string } = {},
): Promise<StreamingTranscriptionEvent> {
  if (!stt) throw new Error("STT service was not created");
  const session = stt.createSession({
    logger: pino({ level: "silent" }),
    language: options.language,
    prompt: options.prompt,
  });
  const transcript = new Promise<StreamingTranscriptionEvent>((resolve, reject) => {
    session.on("transcript", (event) => {
      if (event.isFinal) resolve(event);
    });
    session.on("error", (error) =>
      reject(error instanceof Error ? error : new Error(String(error))),
    );
  });
  await session.connect();
  session.appendPcm16(Buffer.alloc(3200));
  session.commit();
  const event = await transcript;
  session.close();
  return event;
}

describe("OpenAI speech wire protocol and header isolation", () => {
  let server: Server | null = null;
  const envKeys = [
    "OPENAI_API_KEY",
    "OPENAI_STT_API_KEY",
    "OPENAI_TTS_API_KEY",
    "OPENAI_ORG_ID",
    "OPENAI_PROJECT_ID",
  ] as const;

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  });

  async function withHostOpenAiEnv<T>(run: () => Promise<T>): Promise<T> {
    const saved = new Map<string, string | undefined>();
    for (const key of envKeys) {
      saved.set(key, process.env[key]);
    }
    process.env.OPENAI_API_KEY = "sk-host-secret";
    process.env.OPENAI_STT_API_KEY = "sk-host-stt-secret";
    process.env.OPENAI_TTS_API_KEY = "sk-host-tts-secret";
    process.env.OPENAI_ORG_ID = "org-host-secret";
    process.env.OPENAI_PROJECT_ID = "proj-host-secret";
    try {
      return await run();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  }

  test("dictation and voice mode each transcribe with the model chosen for them", async () => {
    const endpoint = await startSpeechServer();
    server = endpoint.server;
    let persisted = PersistedConfigSchema.parse({
      features: {
        dictation: {
          stt: {
            provider: "openai",
            apiKey: "dictation-key",
            baseUrl: `${endpoint.baseUrl}/dictation`,
            model: "gpt-4o-mini-transcribe",
          },
        },
        voiceMode: {
          enabled: true,
          stt: {
            provider: "openai",
            apiKey: "listening-key",
            baseUrl: `${endpoint.baseUrl}/listening`,
            model: "whisper-1",
          },
        },
      },
    });
    persisted = mergeSpeechSettingsPatch(persisted, {
      voiceMode: { stt: { provider: "openai", model: "whisper-1" } },
    });
    const providers = {
      dictationStt: { provider: "openai", explicit: true },
      voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
      voiceStt: { provider: "openai", explicit: true },
      voiceTts: { provider: "local", explicit: false },
    } as const;

    const services = initializeOpenAiSpeechServices({
      providers,
      openaiConfig: resolveOpenAiSpeechConfig({ env: {}, persisted, providers }),
      existing: {
        turnDetectionService: null,
        sttService: null,
        ttsService: null,
        dictationSttService: null,
      },
      logger: pino({ level: "silent" }),
    });
    await transcribeOnce(services.dictationSttService, { language: "en" });
    await transcribeOnce(services.sttService, { language: "zh_CN" });

    expect(endpoint.requests.map((r) => r.formData?.get("model"))).toEqual([
      "gpt-4o-mini-transcribe",
      "whisper-1",
    ]);
    expect(endpoint.requests.map((r) => r.formData?.get("language"))).toEqual(["en", "zh"]);
    expect(endpoint.requests.some((r) => r.formData?.has("languages[]"))).toBe(false);
    expect(endpoint.requests.map((r) => r.authorization)).toEqual([
      "Bearer dictation-key",
      "Bearer listening-key",
    ]);
    expect(endpoint.requests.map((r) => r.path)).toEqual([
      "/v1/dictation/audio/transcriptions",
      "/v1/listening/audio/transcriptions",
    ]);
  });

  test("keyless custom baseUrl omits auth headers and does not report ignored env keys in settings", async () => {
    const endpoint = await startSpeechServer();
    server = endpoint.server;
    let settingsEnvOverrides: Record<string, string> = {};

    await withHostOpenAiEnv(async () => {
      const persisted = PersistedConfigSchema.parse({
        features: {
          dictation: {
            stt: { provider: "openai", baseUrl: endpoint.baseUrl },
          },
          voiceMode: {
            enabled: true,
            stt: { provider: "openai", baseUrl: endpoint.baseUrl },
            tts: { provider: "openai", baseUrl: endpoint.baseUrl },
          },
        },
      });
      settingsEnvOverrides = readSpeechSettings(persisted, process.env).envOverrides;

      const providers = {
        dictationStt: { provider: "openai", explicit: true },
        voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
        voiceStt: { provider: "openai", explicit: true },
        voiceTts: { provider: "openai", explicit: true },
      } as const;

      const services = initializeOpenAiSpeechServices({
        providers,
        openaiConfig: resolveOpenAiSpeechConfig({ env: process.env, persisted, providers }),
        existing: {
          turnDetectionService: null,
          sttService: null,
          ttsService: null,
          dictationSttService: null,
        },
        logger: pino({ level: "silent" }),
      });

      await transcribeOnce(services.dictationSttService, { language: "en" });
      await services.ttsService?.synthesizeSpeech("hello");
    });

    expect(settingsEnvOverrides).not.toHaveProperty("features.dictation.stt.apiKey");
    expect(settingsEnvOverrides).not.toHaveProperty("features.voiceMode.stt.apiKey");
    expect(settingsEnvOverrides).not.toHaveProperty("features.voiceMode.tts.apiKey");

    expect(endpoint.requests).toHaveLength(2);
    for (const req of endpoint.requests) {
      expect(req.authorization).toBeUndefined();
      expect(req.organization).toBeUndefined();
      expect(req.project).toBeUndefined();
    }
    expect(endpoint.requests[0]?.formData?.get("model")).toBe("whisper-1");
    expect(endpoint.requests[0]?.formData?.get("language")).toBe("en");
    expect(endpoint.requests[0]?.formData?.has("languages[]")).toBe(false);
    expect(endpoint.requests[0]?.formData?.has("include[]")).toBe(false);
  });

  test("readSpeechSettings still reports env keys for official and env-provided custom baseUrls", () => {
    const persisted = PersistedConfigSchema.parse({
      features: {
        dictation: { stt: { provider: "openai" } },
        voiceMode: {
          stt: { provider: "openai", baseUrl: "https://api.openai.com/v1" },
          tts: { provider: "openai" },
        },
      },
    });
    const { envOverrides, features } = readSpeechSettings(persisted, {
      OPENAI_STT_BASE_URL: "http://127.0.0.1:8000/v1",
      OPENAI_STT_API_KEY: "stt-key",
      OPENAI_TTS_API_KEY: "tts-key",
    });

    expect(envOverrides["features.dictation.stt.baseUrl"]).toBe("OPENAI_STT_BASE_URL");
    expect(envOverrides["features.dictation.stt.apiKey"]).toBe("OPENAI_STT_API_KEY");
    expect(envOverrides["features.voiceMode.stt.apiKey"]).toBe("OPENAI_STT_API_KEY");
    expect(envOverrides["features.voiceMode.tts.apiKey"]).toBe("OPENAI_TTS_API_KEY");
    expect(features.dictation.stt).toMatchObject({ provider: "openai", hasCustomBaseUrl: true });
    expect(features.dictation.stt).not.toHaveProperty("baseUrl");
    expect(features.voiceMode.stt).toMatchObject({ provider: "openai", hasCustomBaseUrl: false });
    expect(features.voiceMode.tts).toMatchObject({ provider: "openai", hasCustomBaseUrl: false });
  });

  test("readSpeechSettings reports hasCustomBaseUrl from resolved env STT URL without exposing it", () => {
    const persisted = PersistedConfigSchema.parse({
      features: {
        dictation: { stt: { provider: "openai" } },
        voiceMode: { stt: { provider: "openai" } },
      },
    });

    const officialEnv = readSpeechSettings(persisted, {
      OPENAI_STT_BASE_URL: "https://api.openai.com/v1",
    });
    expect(officialEnv.envOverrides["features.dictation.stt.baseUrl"]).toBe("OPENAI_STT_BASE_URL");
    expect(officialEnv.features.dictation.stt).toMatchObject({
      provider: "openai",
      hasCustomBaseUrl: false,
    });
    expect(officialEnv.features.dictation.stt).not.toHaveProperty("baseUrl");

    const customEnv = readSpeechSettings(persisted, {
      OPENAI_BASE_URL: "http://127.0.0.1:8000/v1",
    });
    expect(customEnv.envOverrides["features.voiceMode.stt.baseUrl"]).toBe("OPENAI_BASE_URL");
    expect(customEnv.features.voiceMode.stt).toMatchObject({
      provider: "openai",
      hasCustomBaseUrl: true,
    });
    expect(customEnv.features.voiceMode.stt).not.toHaveProperty("baseUrl");
  });

  test("mergeSpeechSettingsPatch clears saved apiKey when clearing an explicit OpenAI URL falls back to a custom env URL", () => {
    const persisted = PersistedConfigSchema.parse({
      features: {
        dictation: {
          stt: {
            provider: "openai",
            apiKey: "sk-openai-secret",
            baseUrl: "https://api.openai.com/v1",
          },
        },
        voiceMode: {
          stt: {
            provider: "openai",
            apiKey: "sk-custom-secret",
            baseUrl: "https://a.example/v1",
          },
        },
      },
    });

    const clearedToEnvCustom = mergeSpeechSettingsPatch(
      persisted,
      {
        dictation: { stt: { provider: "openai", baseUrl: null } },
        voiceMode: { stt: { provider: "openai", baseUrl: "https://a.example/v2" } },
      },
      { OPENAI_STT_BASE_URL: "http://127.0.0.1:8000/v1" },
    );
    expect(clearedToEnvCustom.features?.dictation?.stt).toEqual({ provider: "openai" });
    expect(clearedToEnvCustom.features?.voiceMode?.stt).toEqual({
      provider: "openai",
      apiKey: "sk-custom-secret",
      baseUrl: "https://a.example/v2",
    });

    const replacedKey = mergeSpeechSettingsPatch(
      persisted,
      {
        dictation: { stt: { provider: "openai", baseUrl: null, apiKey: "sk-new-custom" } },
      },
      { OPENAI_STT_BASE_URL: "http://127.0.0.1:8000/v1" },
    );
    expect(replacedKey.features?.dictation?.stt).toEqual({
      provider: "openai",
      apiKey: "sk-new-custom",
    });
  });

  test("readSpeechSettings reports hasCustomBaseUrl from resolved env TTS URL without exposing it", () => {
    const persisted = PersistedConfigSchema.parse({
      features: {
        voiceMode: {
          tts: { provider: "openai" },
        },
      },
    });

    const officialEnv = readSpeechSettings(persisted, {
      OPENAI_TTS_BASE_URL: "https://api.openai.com/v1",
    });
    expect(officialEnv.envOverrides["features.voiceMode.tts.baseUrl"]).toBe("OPENAI_TTS_BASE_URL");
    expect(officialEnv.features.voiceMode.tts).toMatchObject({
      provider: "openai",
      hasCustomBaseUrl: false,
    });
    expect(officialEnv.features.voiceMode.tts).not.toHaveProperty("baseUrl");

    const customEnv = readSpeechSettings(persisted, {
      OPENAI_BASE_URL: "http://127.0.0.1:8880/v1",
    });
    expect(customEnv.envOverrides["features.voiceMode.tts.baseUrl"]).toBe("OPENAI_BASE_URL");
    expect(customEnv.features.voiceMode.tts).toMatchObject({
      provider: "openai",
      hasCustomBaseUrl: true,
    });
    expect(customEnv.features.voiceMode.tts).not.toHaveProperty("baseUrl");
  });

  test("keyed custom baseUrl preserves gpt-4o-transcribe protocol and omits org/project headers", async () => {
    const endpoint = await startSpeechServer(() => ({
      body: {
        text: "ola",
        languages: [],
        language: "pt",
      },
    }));
    server = endpoint.server;

    let event: StreamingTranscriptionEvent | undefined;
    await withHostOpenAiEnv(async () => {
      const stt = new OpenAISTT(
        { apiKey: "site-key", baseUrl: endpoint.baseUrl, model: "gpt-4o-transcribe" },
        pino({ level: "silent" }),
      );
      event = await transcribeOnce(stt, { language: "pt_BR" });
    });

    expect(event?.language).toBe("pt");
    expect(endpoint.requests).toHaveLength(1);
    const req = endpoint.requests[0]!;
    expect(req.authorization).toBe("Bearer site-key");
    expect(req.organization).toBeUndefined();
    expect(req.project).toBeUndefined();
    expect(req.formData?.get("model")).toBe("gpt-4o-transcribe");
    expect(req.formData?.get("language")).toBe("pt");
    expect(req.formData?.getAll("include[]")).toEqual(["logprobs"]);
    expect(req.formData?.has("languages[]")).toBe(false);
  });

  test("gpt-transcribe sends languages[], include[]=logprobs, UTF-8 prompt, omits auto, prefers languages[0].code, and handles silence", async () => {
    let call = 0;
    const endpoint = await startSpeechServer(() => {
      call += 1;
      if (call === 1) {
        return {
          body: {
            text: "bonjour",
            logprobs: [{ token: "bonjour", logprob: -0.2 }],
            languages: [{ code: "fr" }],
            language: "en",
          },
        };
      }
      return {
        body: {
          text: "",
          languages: [],
        },
      };
    });
    server = endpoint.server;

    const stt = new OpenAISTT(
      { apiKey: "sk-test", baseUrl: endpoint.baseUrl, model: "gpt-transcribe" },
      pino({ level: "silent" }),
    );

    const speechEvent = await transcribeOnce(stt, {
      language: "en-US",
      prompt: "Menu: café",
    });
    const silenceEvent = await transcribeOnce(stt, { language: "auto", prompt: "" });

    expect(speechEvent.transcript).toBe("bonjour");
    expect(speechEvent.language).toBe("fr");
    expect(speechEvent.avgLogprob).toBeCloseTo(-0.2);
    expect(speechEvent.isLowConfidence).toBe(false);

    expect(silenceEvent.transcript).toBe("");
    expect(silenceEvent.language).toBeUndefined();
    expect(silenceEvent.logprobs).toBeUndefined();
    expect(silenceEvent.avgLogprob).toBeUndefined();
    expect(silenceEvent.isLowConfidence).toBe(false);

    const first = endpoint.requests[0]!.formData!;
    expect(first.get("model")).toBe("gpt-transcribe");
    expect(first.get("response_format")).toBe("json");
    expect(first.getAll("languages[]")).toEqual(["en"]);
    expect(first.getAll("include[]")).toEqual(["logprobs"]);
    expect(first.get("prompt")).toBe("Menu: café");
    expect(first.has("language")).toBe(false);

    const second = endpoint.requests[1]!.formData!;
    expect(second.getAll("include[]")).toEqual(["logprobs"]);
    expect(second.has("language")).toBe(false);
    expect(second.has("languages[]")).toBe(false);
    expect(second.has("prompt")).toBe(false);
  });
});
