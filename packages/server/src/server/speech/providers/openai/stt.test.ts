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

import { parsePcm16MonoWav } from "../../audio.js";
import { APIConnectionError } from "openai";
import { OpenAISTT } from "./stt.js";

function makePcm16(samples: number[]): Buffer {
  const int16 = Int16Array.from(samples);
  return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

async function readUploadStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.once("error", reject);
    stream.once("end", resolve);
  });
  return Buffer.concat(chunks);
}

function stubReadableTranscription(reply: unknown): Buffer[] {
  const uploaded: Buffer[] = [];
  transcriptionsCreateMock.mockImplementation(async (request: { file: NodeJS.ReadableStream }) => {
    uploaded.push(await readUploadStream(request.file));
    return reply;
  });
  return uploaded;
}

async function runSingleCommit(
  provider: OpenAISTT,
  options: { language?: string; prompt?: string; pcm16?: Buffer } = {},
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
  session.appendPcm16(options.pcm16 ?? Buffer.from([0, 0, 0, 0]));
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

  test.each([
    { language: "pt-BR", prompt: "Only transcribe the speaker.", expectedLanguage: "pt" },
    { language: undefined, prompt: "", expectedLanguage: undefined },
  ])(
    "sends only configured transcription hints on official gpt-transcribe: %o",
    async ({ language, prompt, expectedLanguage }) => {
      stubReadableTranscription({ text: "hello" });

      const provider = new OpenAISTT(
        { apiKey: "sk-test", model: "gpt-4o-transcribe" },
        pino({ level: "silent" }),
      );
      const result = await runSingleCommit(provider, { language, prompt });

      expect(result.transcript).toBe("hello");
      expect(transcriptionsCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "gpt-transcribe",
          response_format: "json",
          include: ["logprobs"],
        }),
        expect.anything(),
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

  test("declares 16 kHz sample rate and 600s batch auto-commit window", () => {
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    expect(session.requiredSampleRate).toBe(16000);
    expect(session.preferredAutoCommitSeconds).toBe(600);
  });

  test("peak-gain normalizes quiet speech before WAV upload and keeps 16 kHz WAV header", async () => {
    const uploaded = stubReadableTranscription({ text: "quiet hello" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: makePcm16([600, -300, 0]) });

    expect(uploaded).toHaveLength(1);
    const { sampleRate, pcm16 } = parsePcm16MonoWav(uploaded[0]!);
    expect(sampleRate).toBe(16000);
    const samples = Array.from(
      new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2),
    );
    expect(samples[0]).toBeGreaterThanOrEqual(19660);
    expect(samples[0]).toBeLessThanOrEqual(19662);
    expect(samples[1]).toBeLessThan(-9800);
    expect(samples[2]).toBe(0);
  });

  test("does not amplify below-threshold noise before WAV upload", async () => {
    const uploaded = stubReadableTranscription({ text: "" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: makePcm16([1, 2, -100]) });

    expect(uploaded).toHaveLength(1);
    const { sampleRate, pcm16 } = parsePcm16MonoWav(uploaded[0]!);
    expect(sampleRate).toBe(16000);
    const samples = Array.from(
      new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2),
    );
    expect(samples).toEqual([1, 2, -100]);
  });

  test("accumulates multiple appended chunks in order before commit", async () => {
    const uploaded = stubReadableTranscription({ text: "chunks" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    const result = new Promise<void>((resolve, reject) => {
      session.on("transcript", (event) => {
        if (event.isFinal) resolve();
      });
      session.on("error", (err) => reject(err instanceof Error ? err : new Error(String(err))));
    });

    await session.connect();
    session.appendPcm16(makePcm16([10, 20]));
    session.appendPcm16(makePcm16([30, 40]));
    session.commit();
    await result;

    expect(uploaded).toHaveLength(1);
    const { pcm16 } = parsePcm16MonoWav(uploaded[0]!);
    const samples = Array.from(
      new Int16Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength / 2),
    );
    expect(samples).toEqual([10, 20, 30, 40]);
  });

  test.each([
    "400 Audio file is too short. Minimum audio length is 0.1 seconds.",
    "Audio length does not meet minimum audio length",
  ])("finalizes the exact segment with empty text on too-short error: %s", async (errorMessage) => {
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({
      logger: pino({ level: "silent" }),
      language: "en",
    });

    const firstDeferred = Promise.withResolvers<{ text: string }>();
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        const { pcm16 } = parsePcm16MonoWav(await readUploadStream(request.file));
        if (pcm16.length === 4) {
          return firstDeferred.promise;
        }
        throw new Error(errorMessage);
      },
    );

    const committed: string[] = [];
    const transcripts: Array<{
      segmentId: string;
      transcript: string;
      isFinal: boolean;
      isLowConfidence?: boolean;
    }> = [];
    const errors: unknown[] = [];

    session.on("committed", ({ segmentId }) => committed.push(segmentId));
    session.on("transcript", (event) => transcripts.push(event));
    session.on("error", (err) => errors.push(err));

    await session.connect();
    session.appendPcm16(makePcm16([600, -600]));
    session.commit();
    session.appendPcm16(makePcm16([600]));
    session.commit();

    // Second (too-short) upload finishes before the first upload completes
    await expect.poll(() => transcripts.length, { timeout: 5_000 }).toBe(1);
    expect(errors).toEqual([]);
    expect(transcripts[0]).toEqual({
      segmentId: committed[1],
      transcript: "",
      isFinal: true,
      language: "en",
      isLowConfidence: true,
    });

    firstDeferred.resolve({ text: "hello world" });
    await expect.poll(() => transcripts.length, { timeout: 5_000 }).toBe(2);
    expect(errors).toEqual([]);
    expect(transcripts[1]).toEqual(
      expect.objectContaining({
        segmentId: committed[0],
        transcript: "hello world",
        isFinal: true,
      }),
    );
  });

  test("bounds each transcription request by the audio length and does not retry it", async () => {
    stubReadableTranscription({ text: "hello" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: Buffer.alloc(320_000, 1) });

    expect(transcriptionsCreateMock).toHaveBeenCalledWith(expect.anything(), {
      timeout: 70_002,
      maxRetries: 0,
    });
  });

  test("asks again with the same audio while the server is unreachable", async () => {
    vi.useFakeTimers();
    try {
      stubReadableTranscription({ text: "hello" });
      transcriptionsCreateMock.mockImplementationOnce(
        async (request: { file: NodeJS.ReadableStream }) => {
          await readUploadStream(request.file);
          throw new APIConnectionError({ message: "refused" });
        },
      );
      const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
      const transcript = runSingleCommit(provider);

      await vi.waitFor(() => expect(transcriptionsCreateMock).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(transcript).resolves.toMatchObject({ transcript: "hello" });
      expect(transcriptionsCreateMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
