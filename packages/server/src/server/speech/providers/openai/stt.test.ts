import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openAiConstructorOptionsMock, transcriptionsCreateMock } = vi.hoisted(() => ({
  openAiConstructorOptionsMock: vi.fn(),
  transcriptionsCreateMock: vi.fn(),
}));

vi.mock("openai", () => ({
  OpenAI: vi.fn(function OpenAI(options: unknown) {
    openAiConstructorOptionsMock(options);
    return {
      audio: {
        transcriptions: {
          create: transcriptionsCreateMock,
        },
      },
    };
  }),
}));

import { OpenAISTT } from "./stt.js";

function stubReadableTranscription(reply: unknown) {
  transcriptionsCreateMock.mockImplementation(async (request: { file: NodeJS.ReadableStream }) => {
    await new Promise<void>((resolve, reject) => {
      request.file.once("error", reject);
      request.file.once("end", resolve);
      request.file.resume();
    });
    return reply;
  });
}

async function runSingleCommit(
  provider: OpenAISTT,
  options: { language?: string; prompt?: string } = {},
) {
  const session = provider.createSession({
    logger: pino({ level: "silent" }),
    language: options.language,
    prompt: options.prompt,
  });

  const event = new Promise<{
    transcript: string;
    language?: string;
    logprobs?: unknown;
    avgLogprob?: number;
    isLowConfidence?: boolean;
  }>((resolve, reject) => {
    session.on("transcript", (payload) => {
      if (payload.isFinal) {
        resolve(payload);
      }
    });
    session.on("error", (error) => {
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });

  await session.connect();
  session.appendPcm16(Buffer.from([0, 0, 0, 0]));
  session.commit();
  return event;
}

describe("OpenAISTT", () => {
  afterEach(() => {
    openAiConstructorOptionsMock.mockReset();
    transcriptionsCreateMock.mockReset();
  });

  test("passes configured custom baseUrl with org and project isolation", () => {
    const provider = new OpenAISTT(
      { apiKey: "sk-test", baseUrl: "https://speech.example.com/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.id).toBe("openai");
    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "sk-test",
      baseURL: "https://speech.example.com/v1",
      organization: null,
      project: null,
    });
  });

  test("suppresses Authorization, org, and project headers for keyless custom baseUrl", () => {
    const provider = new OpenAISTT(
      { baseUrl: "http://127.0.0.1:8000/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.id).toBe("openai");

    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "unused",
      baseURL: "http://127.0.0.1:8000/v1",
      defaultHeaders: { Authorization: null },
      organization: null,
      project: null,
    });
  });

  test.each([
    { language: "pt-BR", prompt: "Only transcribe the speaker.", expectedLanguage: "pt" },
    { language: "auto", prompt: "", expectedLanguage: undefined },
    { language: undefined, prompt: "", expectedLanguage: undefined },
  ])(
    "defaults official OpenAI to gpt-transcribe and sends normalized languages[]: %o",
    async ({ language, prompt, expectedLanguage }) => {
      stubReadableTranscription({
        text: "hello",
        languages: [{ code: "pt" }],
        language: "en",
      });

      const provider = new OpenAISTT(
        { apiKey: "sk-test", model: "gpt-4o-transcribe" },
        pino({ level: "silent" }),
      );
      const result = await runSingleCommit(provider, { language, prompt });

      expect(result.transcript).toBe("hello");
      expect(result.language).toBe("pt");
      expect(transcriptionsCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "gpt-transcribe",
          response_format: "json",
          include: ["logprobs"],
        }),
      );
      const request = transcriptionsCreateMock.mock.calls[0][0];
      expect(request).not.toHaveProperty("language");
      if (expectedLanguage) {
        expect(request.languages).toEqual([expectedLanguage]);
        expect(request.prompt).toBe(prompt);
      } else {
        expect(request).not.toHaveProperty("languages");
        expect(request).not.toHaveProperty("prompt");
      }
    },
  );

  test("preserves gpt-4o-transcribe with singular language and logprobs on custom baseUrl", async () => {
    stubReadableTranscription({
      text: "ola",
      languages: [],
      language: "pt",
    });

    const provider = new OpenAISTT(
      { apiKey: "sk-custom", baseUrl: "https://speech.example.com/v1", model: "gpt-4o-transcribe" },
      pino({ level: "silent" }),
    );
    const result = await runSingleCommit(provider, { language: "pt_BR" });

    expect(result.language).toBe("pt");
    const request = transcriptionsCreateMock.mock.calls[0][0];
    expect(request.model).toBe("gpt-4o-transcribe");
    expect(request.language).toBe("pt");
    expect(request.include).toEqual(["logprobs"]);
    expect(request).not.toHaveProperty("languages");
  });
});
