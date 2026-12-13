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

async function readStreamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(parts);
}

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

  test("produces byte-for-byte identical WAV output across 1, interleaved empty, and 4,000 chunks", async () => {
    const capturedWavs: Buffer[] = [];
    transcriptionsCreateMock.mockImplementation(
      async (request: { file: NodeJS.ReadableStream }) => {
        capturedWavs.push(await readStreamToBuffer(request.file));
        return { text: "ok" };
      },
    );

    const buildExpectedWav = (pcm: Buffer, sampleRate = 24000): Buffer => {
      const wav = Buffer.alloc(44 + pcm.length);
      wav.write("RIFF", 0);
      wav.writeUInt32LE(36 + pcm.length, 4);
      wav.write("WAVE", 8);
      wav.write("fmt ", 12);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(sampleRate, 24);
      wav.writeUInt32LE(sampleRate * 2, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36);
      wav.writeUInt32LE(pcm.length, 40);
      pcm.copy(wav, 44);
      return wav;
    };

    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    await session.connect();

    const waitForFinal = () =>
      new Promise<void>((resolve, reject) => {
        const onTranscript = (event: { isFinal: boolean }) => {
          if (event.isFinal) {
            resolve();
          }
        };
        session.on("transcript", onTranscript);
        session.on("error", (err) => reject(err));
      });

    // 1 chunk
    const single = Buffer.from([1, 2, 3, 4, 5, 6]);
    let done = waitForFinal();
    session.appendPcm16(single);
    session.commit();
    await done;
    expect(capturedWavs[0]?.equals(buildExpectedWav(single))).toBe(true);

    // Interleaved empty chunks
    const mixedChunks = [
      Buffer.alloc(0),
      Buffer.from([10, 20]),
      Buffer.alloc(0),
      Buffer.from([30, 40, 50, 60]),
      Buffer.alloc(0),
    ];
    done = waitForFinal();
    for (const chunk of mixedChunks) {
      session.appendPcm16(chunk);
    }
    session.commit();
    await done;
    expect(capturedWavs[1]?.equals(buildExpectedWav(Buffer.concat(mixedChunks)))).toBe(true);

    // 4,000 x 640-byte chunks
    const manyChunks: Buffer[] = [];
    for (let i = 0; i < 4000; i++) {
      const buf = Buffer.allocUnsafe(640);
      buf.fill((i * 31 + 7) & 0xff);
      buf.writeUInt16LE(i & 0xffff, 0);
      manyChunks.push(buf);
    }
    done = waitForFinal();
    for (const chunk of manyChunks) {
      session.appendPcm16(chunk);
    }
    session.commit();
    await done;
    expect(capturedWavs[2]?.equals(buildExpectedWav(Buffer.concat(manyChunks)))).toBe(true);
  });

  test("handles empty chunks, clear, close, and disconnected errors", async () => {
    const provider = new OpenAISTT({ apiKey: "sk-test" }, pino({ level: "silent" }));
    const session = provider.createSession({ logger: pino({ level: "silent" }), language: "es" });

    const errors: Error[] = [];
    const transcripts: Array<{ transcript: string; isLowConfidence?: boolean; language?: string }> =
      [];
    session.on("error", (err) => errors.push(err));
    session.on("transcript", (event) => transcripts.push(event));

    session.appendPcm16(Buffer.from([1, 2]));
    session.commit();
    expect(errors).toHaveLength(2);

    await session.connect();

    // Empty-only chunks commit emits empty transcript without calling OpenAI
    session.appendPcm16(Buffer.alloc(0));
    session.appendPcm16(Buffer.alloc(0));
    session.commit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    expect(transcripts[0]).toEqual(
      expect.objectContaining({ transcript: "", isLowConfidence: true, language: "es" }),
    );

    // clear() drops buffered audio
    session.appendPcm16(Buffer.from([1, 2, 3, 4]));
    session.clear();
    session.commit();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transcriptionsCreateMock).not.toHaveBeenCalled();
    expect(transcripts).toHaveLength(2);

    // close() disconnects and clears buffered audio
    session.appendPcm16(Buffer.from([5, 6, 7, 8]));
    session.close();
    session.appendPcm16(Buffer.from([9, 10]));
    expect(errors).toHaveLength(3);
  });
});
