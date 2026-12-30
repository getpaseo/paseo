import { describe, expect, test } from "vitest";

import { PersistedConfigSchema } from "../../../persisted-config.js";
import { listOpenAiSpeechModels, resolveOpenAiModelsTarget } from "./models.js";

const emptyPersisted = PersistedConfigSchema.parse({});

describe("resolveOpenAiModelsTarget", () => {
  test("skips official OpenAI and invalid URLs and rejects unknown sites", () => {
    for (const baseUrl of [
      undefined,
      "",
      "https://api.openai.com/v1",
      "https://API.OPENAI.COM:443/v1",
      "not-a-url",
      "ftp://127.0.0.1:8000/v1",
    ]) {
      expect(
        resolveOpenAiModelsTarget({
          persisted: emptyPersisted,
          env: { OPENAI_API_KEY: "sk-host" },
          input: { siteId: "dictation.stt", baseUrl },
        }),
      ).toBeNull();
    }

    expect(() =>
      resolveOpenAiModelsTarget({
        persisted: emptyPersisted,
        env: {},
        input: { siteId: "unknown.site" },
      }),
    ).toThrow("Unknown speech site: unknown.site");
  });

  test("normalizes base URLs and isolates credentials by origin", () => {
    const persisted = PersistedConfigSchema.parse({
      features: {
        dictation: {
          stt: { provider: "openai", baseUrl: "http://127.0.0.1:18002/v1", apiKey: "sk-saved" },
        },
      },
    });
    const env = { OPENAI_API_KEY: "sk-host" };
    const resolve = (input: Parameters<typeof resolveOpenAiModelsTarget>[0]["input"]) =>
      resolveOpenAiModelsTarget({ persisted, env, input });

    // Same origin (with trailing slash) reuses saved key; clearApiKey suppresses it.
    expect(resolve({ siteId: "dictation.stt", baseUrl: "http://127.0.0.1:18002/v1/" })).toEqual({
      modelsUrl: "http://127.0.0.1:18002/v1/models",
      apiKey: "sk-saved",
    });
    expect(
      resolve({ siteId: "dictation.stt", baseUrl: "http://127.0.0.1:18002/v1", clearApiKey: true }),
    ).toEqual({
      modelsUrl: "http://127.0.0.1:18002/v1/models",
      apiKey: undefined,
    });
    // Different port/host never inherits saved or host env keys; explicit draft key wins.
    expect(resolve({ siteId: "dictation.stt", baseUrl: "http://127.0.0.1:19999" })).toEqual({
      modelsUrl: "http://127.0.0.1:19999/models",
      apiKey: undefined,
    });
    expect(
      resolve({
        siteId: "dictation.stt",
        baseUrl: "https://other.example/v1",
        apiKey: "sk-typed",
      }),
    ).toEqual({
      modelsUrl: "https://other.example/v1/models",
      apiKey: "sk-typed",
    });
  });

  test("falls back to paired env credentials when draft baseUrl is empty and isolates overrides", () => {
    const env = {
      OPENAI_TTS_BASE_URL: "http://127.0.0.1:8880/v1",
      OPENAI_TTS_API_KEY: "sk-tts-env",
    };
    const savedOtherHost = PersistedConfigSchema.parse({
      features: {
        voiceMode: {
          tts: { provider: "openai", baseUrl: "http://127.0.0.1:7777/v1", apiKey: "sk-old" },
        },
      },
    });

    // Clearing a saved custom baseUrl falls back to the env endpoint and its paired env key.
    expect(
      resolveOpenAiModelsTarget({
        persisted: savedOtherHost,
        env,
        input: { siteId: "voiceMode.tts", baseUrl: "" },
      }),
    ).toEqual({
      modelsUrl: "http://127.0.0.1:8880/v1/models",
      apiKey: "sk-tts-env",
    });
    // Typing a different custom host never inherits OPENAI_TTS_API_KEY.
    expect(
      resolveOpenAiModelsTarget({
        persisted: emptyPersisted,
        env,
        input: { siteId: "voiceMode.tts", baseUrl: "http://127.0.0.1:9999/v1" },
      }),
    ).toEqual({
      modelsUrl: "http://127.0.0.1:9999/v1/models",
      apiKey: undefined,
    });
  });
});

describe("listOpenAiSpeechModels", () => {
  test("fetches /models with origin-scoped auth and trims/deduplicates IDs", async () => {
    const calls: Array<{ url: string; auth: string | undefined }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ url: String(input), auth: headers?.Authorization });
      return new Response(
        JSON.stringify({
          object: "list",
          data: [
            { id: " voxtral-small-transcribe-3-1 " },
            { id: "grok-voice-transcribe-2.0" },
            { id: "voxtral-small-transcribe-3-1" },
            { id: "" },
            { id: 123 },
            null,
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const persisted = PersistedConfigSchema.parse({
      features: {
        dictation: {
          stt: { provider: "openai", baseUrl: "http://127.0.0.1:18002/v1", apiKey: "sk-secret" },
        },
      },
    });

    await expect(
      listOpenAiSpeechModels({
        persisted,
        env: {},
        input: { siteId: "dictation.stt", baseUrl: "http://127.0.0.1:18002/v1" },
        fetchImpl,
      }),
    ).resolves.toEqual(["voxtral-small-transcribe-3-1", "grok-voice-transcribe-2.0"]);

    await expect(
      listOpenAiSpeechModels({
        persisted,
        env: {},
        input: { siteId: "dictation.stt", baseUrl: "http://127.0.0.1:18002/v1", clearApiKey: true },
        fetchImpl,
      }),
    ).resolves.toEqual(["voxtral-small-transcribe-3-1", "grok-voice-transcribe-2.0"]);

    expect(calls).toEqual([
      { url: "http://127.0.0.1:18002/v1/models", auth: "Bearer sk-secret" },
      { url: "http://127.0.0.1:18002/v1/models", auth: undefined },
    ]);
  });

  test("rejects HTTP errors, invalid JSON, unexpected shapes, and oversized bodies", async () => {
    const run = (response: Response, maxResponseBytes?: number) =>
      listOpenAiSpeechModels({
        persisted: emptyPersisted,
        env: {},
        input: { siteId: "dictation.stt", baseUrl: "http://127.0.0.1:18002/v1" },
        fetchImpl: async () => response,
        maxResponseBytes,
      });

    await expect(run(new Response("Not Found", { status: 404 }))).rejects.toThrow("HTTP 404");
    await expect(run(new Response("<html>not json</html>", { status: 200 }))).rejects.toThrow(
      "Models endpoint did not return valid JSON",
    );
    await expect(
      run(new Response(JSON.stringify({ error: "nope" }), { status: 200 })),
    ).rejects.toThrow("Unexpected models response format");
    await expect(run(new Response("x".repeat(4096), { status: 200 }), 1024)).rejects.toThrow(
      "Models response exceeded size limit",
    );
  });
});
