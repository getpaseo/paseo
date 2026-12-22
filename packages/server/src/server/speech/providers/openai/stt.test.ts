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

describe("OpenAISTT", () => {
  afterEach(() => {
    openAiConstructorOptionsMock.mockReset();
    transcriptionsCreateMock.mockReset();
  });

  test("passes configured baseUrl to the OpenAI client", () => {
    const provider = new OpenAISTT(
      { apiKey: "sk-test", baseUrl: "https://speech.example.com/v1" },
      pino({ level: "silent" }),
    );

    expect(provider.id).toBe("openai");
    expect(openAiConstructorOptionsMock).toHaveBeenCalledWith({
      apiKey: "sk-test",
      baseURL: "https://speech.example.com/v1",
    });
  });

  test.each([
    { language: "pt", prompt: "Only transcribe the speaker." },
    { language: undefined, prompt: "" },
  ])("sends only configured transcription hints: %o", async ({ language, prompt }) => {
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        await new Promise<void>((resolve, reject) => {
          request.file.once("error", reject);
          request.file.once("end", resolve);
          request.file.resume();
        });
        return { text: "hello" };
      },
    );

    const provider = new OpenAISTT(
      { apiKey: "sk-test", model: "gpt-4o-transcribe" },
      pino({ level: "silent" }),
    );
    const session = provider.createSession({
      logger: pino({ level: "silent" }),
      language,
      prompt,
    });

    const transcript = new Promise<string>((resolve, reject) => {
      session.on("transcript", (event) => {
        if (event.isFinal) {
          resolve(event.transcript);
        }
      });
      session.on("error", (error) => {
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });

    await session.connect();
    session.appendPcm16(Buffer.from([0, 0, 0, 0]));
    session.commit();

    await expect(transcript).resolves.toBe("hello");
    expect(transcriptionsCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-4o-transcribe",
        response_format: "json",
      }),
      expect.objectContaining({ timeout: expect.any(Number), maxRetries: 0 }),
    );
    const request = transcriptionsCreateMock.mock.calls[0][0];
    if (language) {
      expect(request.language).toBe(language);
      expect(request.prompt).toBe(prompt);
    } else {
      expect(request).not.toHaveProperty("language");
      expect(request).not.toHaveProperty("prompt");
    }
  });
});

async function transcribeOnce(): Promise<void> {
  transcriptionsCreateMock.mockImplementation(async (request: { file: NodeJS.ReadableStream }) => {
    await new Promise<void>((resolve, reject) => {
      request.file.once("error", reject);
      request.file.once("end", resolve);
      request.file.resume();
    });
    return { text: "hello" };
  });
  const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
  const session = provider.createSession({ logger: pino({ level: "silent" }) });
  const done = new Promise<void>((resolve, reject) => {
    session.on("transcript", (event) => {
      if (event.isFinal) resolve();
    });
    session.on("error", (error) => reject(error instanceof Error ? error : new Error(String(error))));
  });
  await session.connect();
  session.appendPcm16(Buffer.from([0, 0, 0, 0]));
  session.commit();
  await done;
}

describe("OpenAISTT request options", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    transcriptionsCreateMock.mockReset();
  });

  test("every transcription request has a client-side timeout and no retries", async () => {
    await transcribeOnce();
    expect(transcriptionsCreateMock).toHaveBeenCalledTimes(1);
    expect(transcriptionsCreateMock.mock.calls[0][1]).toEqual({ timeout: 60_000, maxRetries: 0 });
  });

  test("PASEO_VOICE_STT_TIMEOUT_MS overrides the default", async () => {
    vi.stubEnv("PASEO_VOICE_STT_TIMEOUT_MS", "15000");
    await transcribeOnce();
    expect(transcriptionsCreateMock.mock.calls[0][1]).toEqual({ timeout: 15_000, maxRetries: 0 });
  });
});
