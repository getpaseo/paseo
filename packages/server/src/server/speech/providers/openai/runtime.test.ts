import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

import { mergeSpeechSettingsPatch } from "../../speech-settings.js";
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
        tts: { apiKey: "sk-test" },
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
  });

  test("treats keyless custom baseUrl as available and initializes services without warning", () => {
    const warn = vi.fn();
    const logger = {
      ...pino({ level: "silent" }),
      warn,
      info: vi.fn(),
      child: () => pino({ level: "silent" }),
    } as unknown as pino.Logger;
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
    expect(warn).not.toHaveBeenCalled();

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
    const warn = vi.fn();
    const logger = { ...pino({ level: "silent" }), warn } as unknown as pino.Logger;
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
    expect(warn).toHaveBeenCalledOnce();
  });
});

interface CapturedRequest {
  path: string | undefined;
  authorization: string | undefined;
  organization: string | undefined;
  project: string | undefined;
  fields: Array<[string, string]>;
}

function parseMultipartTextFields(
  body: string,
  contentType: string | undefined,
): Array<[string, string]> {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/.exec(contentType ?? "");
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return [];
  const fields: Array<[string, string]> = [];
  for (const part of body.split(`--${boundary}`)) {
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd);
    const nameMatch = /name="([^"]+)"/.exec(headers);
    if (!nameMatch || /filename="/.test(headers)) continue;
    const value = part.slice(headerEnd + 4).replace(/\r\n$/, "");
    fields.push([nameMatch[1]!, value]);
  }
  return fields;
}

// An OpenAI-compatible HTTP endpoint that captures wire headers and multipart form fields.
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
      const body = Buffer.concat(chunks).toString("latin1");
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
        fields: parseMultipartTextFields(body, request.headers["content-type"]),
      };
      requests.push(captured);
      const reply = respond(captured);
      response.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      response.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

async function transcribeOnce(
  stt: SpeechToTextProvider | null,
  language?: string,
): Promise<StreamingTranscriptionEvent> {
  if (!stt) throw new Error("STT service was not created");
  const session = stt.createSession({ logger: pino({ level: "silent" }), language });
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
    await transcribeOnce(services.dictationSttService, "en");
    await transcribeOnce(services.sttService, "zh_CN");

    const fieldValue = (request: CapturedRequest, name: string) =>
      request.fields.find(([key]) => key === name)?.[1];
    const hasField = (request: CapturedRequest, name: string) =>
      request.fields.some(([key]) => key === name);

    expect(endpoint.requests.map((r) => fieldValue(r, "model"))).toEqual([
      "gpt-4o-mini-transcribe",
      "whisper-1",
    ]);
    expect(endpoint.requests.map((r) => fieldValue(r, "language"))).toEqual(["en", "zh"]);
    expect(endpoint.requests.some((r) => hasField(r, "languages[]"))).toBe(false);
    expect(endpoint.requests.map((r) => r.authorization)).toEqual([
      "Bearer dictation-key",
      "Bearer listening-key",
    ]);
    expect(endpoint.requests.map((r) => r.path)).toEqual([
      "/v1/dictation/audio/transcriptions",
      "/v1/listening/audio/transcriptions",
    ]);
  });

  test("keyless custom baseUrl omits Authorization, OpenAI-Organization, and OpenAI-Project headers", async () => {
    const endpoint = await startSpeechServer();
    server = endpoint.server;

    await withHostOpenAiEnv(async () => {
      const persisted = PersistedConfigSchema.parse({
        features: {
          dictation: {
            stt: { provider: "openai", baseUrl: endpoint.baseUrl },
          },
          voiceMode: {
            enabled: true,
            tts: { provider: "openai", baseUrl: endpoint.baseUrl },
          },
        },
      });
      const providers = {
        dictationStt: { provider: "openai", explicit: true },
        voiceTurnDetection: { provider: "local", explicit: false, enabled: false },
        voiceStt: { provider: "local", explicit: false },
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

      await transcribeOnce(services.dictationSttService, "en");
      await services.ttsService?.synthesizeSpeech("hello");
    });

    expect(endpoint.requests).toHaveLength(2);
    for (const req of endpoint.requests) {
      expect(req.authorization).toBeUndefined();
      expect(req.organization).toBeUndefined();
      expect(req.project).toBeUndefined();
    }
    expect(endpoint.requests[0]?.fields).toContainEqual(["model", "whisper-1"]);
    expect(endpoint.requests[0]?.fields).toContainEqual(["language", "en"]);
    expect(
      endpoint.requests[0]?.fields.filter(([key]) => key === "languages[]" || key === "include[]"),
    ).toEqual([]);
  });

  test("keyed custom baseUrl sends site bearer token without org or project headers", async () => {
    const endpoint = await startSpeechServer();
    server = endpoint.server;

    await withHostOpenAiEnv(async () => {
      const stt = new OpenAISTT(
        { apiKey: "site-key", baseUrl: endpoint.baseUrl, model: "whisper-large-v3" },
        pino({ level: "silent" }),
      );
      await transcribeOnce(stt, "en-US");
    });

    expect(endpoint.requests).toHaveLength(1);
    expect(endpoint.requests[0]?.authorization).toBe("Bearer site-key");
    expect(endpoint.requests[0]?.organization).toBeUndefined();
    expect(endpoint.requests[0]?.project).toBeUndefined();
    expect(endpoint.requests[0]?.fields).toContainEqual(["model", "whisper-large-v3"]);
    expect(endpoint.requests[0]?.fields).toContainEqual(["language", "en"]);
  });

  test("gpt-transcribe sends languages[], include[]=logprobs, normalizes language, omits auto, and handles silence", async () => {
    let call = 0;
    const endpoint = await startSpeechServer(() => {
      call += 1;
      if (call === 1) {
        return {
          body: {
            text: "bonjour",
            logprobs: [{ token: "bonjour", logprob: -0.2 }],
            languages: [{ code: "fr" }],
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

    const speechEvent = await transcribeOnce(stt, "en-US");
    const silenceEvent = await transcribeOnce(stt, "auto");

    expect(speechEvent.transcript).toBe("bonjour");
    expect(speechEvent.language).toBe("fr");
    expect(speechEvent.avgLogprob).toBeCloseTo(-0.2);
    expect(speechEvent.isLowConfidence).toBe(false);

    expect(silenceEvent.transcript).toBe("");
    expect(silenceEvent.language).toBeUndefined();
    expect(silenceEvent.logprobs).toBeUndefined();
    expect(silenceEvent.avgLogprob).toBeUndefined();
    expect(silenceEvent.isLowConfidence).toBe(false);

    expect(endpoint.requests[0]?.fields).toContainEqual(["model", "gpt-transcribe"]);
    expect(endpoint.requests[0]?.fields).toContainEqual(["response_format", "json"]);
    expect(endpoint.requests[0]?.fields).toContainEqual(["languages[]", "en"]);
    expect(endpoint.requests[0]?.fields).toContainEqual(["include[]", "logprobs"]);
    expect(endpoint.requests[0]?.fields.filter(([k]) => k === "language")).toEqual([]);

    expect(endpoint.requests[1]?.fields).toContainEqual(["include[]", "logprobs"]);
    expect(
      endpoint.requests[1]?.fields.filter(([k]) => k === "language" || k === "languages[]"),
    ).toEqual([]);
  });
});
