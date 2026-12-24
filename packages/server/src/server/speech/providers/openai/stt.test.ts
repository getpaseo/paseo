import pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";

const { openAiConstructorOptionsMock, transcriptionsCreateMock } = vi.hoisted(() => ({
  openAiConstructorOptionsMock: vi.fn(),
  transcriptionsCreateMock: vi.fn(),
}));

vi.mock("openai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openai")>()),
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

import { APIConnectionError } from "openai";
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

  test("bounds each transcription request and does not retry it", async () => {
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
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    const done = new Promise((resolve) => session.on("transcript", resolve));

    await session.connect();
    session.appendPcm16(Buffer.alloc(48_000, 1));
    session.commit();
    await done;

    expect(transcriptionsCreateMock).toHaveBeenCalledWith(expect.anything(), {
      timeout: 60_000,
      maxRetries: 0,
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
      expect.anything(),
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

  test("asks again with the same audio while the server is unreachable", async () => {
    vi.useFakeTimers();
    try {
      transcriptionsCreateMock
        .mockRejectedValueOnce(new APIConnectionError({ message: "refused" }))
        .mockResolvedValueOnce({ text: "hello" });
      const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
      const session = provider.createSession({ logger: pino({ level: "silent" }) });
      const transcript = new Promise<string>((resolve, reject) => {
        session.on("transcript", (event) => resolve(event.transcript));
        session.on("error", (error) => reject(error));
      });

      await session.connect();
      session.appendPcm16(Buffer.from([0, 0, 0, 0]));
      session.commit();
      await vi.waitFor(() => expect(transcriptionsCreateMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(transcript).resolves.toBe("hello");
      expect(transcriptionsCreateMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
