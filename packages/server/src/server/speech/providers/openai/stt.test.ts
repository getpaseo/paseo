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

function makePcm16(samples: number[]): Buffer {
  const int16 = Int16Array.from(samples);
  return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

function captureUploadedWav(reply: unknown): Buffer[] {
  const uploaded: Buffer[] = [];
  transcriptionsCreateMock.mockImplementation(async (request: { file: NodeJS.ReadableStream }) => {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      request.file.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      request.file.once("error", reject);
      request.file.once("end", resolve);
    });
    uploaded.push(Buffer.concat(chunks));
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
    const uploaded = captureUploadedWav({ text: "quiet hello" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: makePcm16([600, -300, 0]) });

    expect(uploaded).toHaveLength(1);
    const wav = uploaded[0]!;
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(16000);
    const pcm = wav.subarray(44, 44 + wav.readUInt32LE(40));
    const samples = Array.from(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2));
    expect(samples[0]).toBeGreaterThanOrEqual(19660);
    expect(samples[0]).toBeLessThanOrEqual(19662);
    expect(samples[1]).toBeLessThan(-9800);
    expect(samples[2]).toBe(0);
  });

  test("does not amplify below-threshold noise before WAV upload", async () => {
    const uploaded = captureUploadedWav({ text: "" });
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));

    await runSingleCommit(provider, { pcm16: makePcm16([1, 2, -100]) });

    expect(uploaded).toHaveLength(1);
    const wav = uploaded[0]!;
    const pcm = wav.subarray(44, 44 + wav.readUInt32LE(40));
    const samples = Array.from(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2));
    expect(samples).toEqual([1, 2, -100]);
  });
});
