import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { PaseoToolConfig, PaseoToolResult } from "../agent/tools/types.js";
import { resolveBreezeblueConfig } from "../persisted-config.js";
import {
  BREEZEBLUE_CHUNK_CHAR_LIMIT,
  BreezeblueError,
  BreezeblueMissingApiKeyError,
  breezeblueClientFromConfig,
  buildTalkcraftTiming,
  buildTalkcraftTimestamps,
  listBreezeblueModels,
  listBreezeblueVoices,
  splitBreezeblueText,
  synthesizeBreezeblueSpeech,
  type BreezeblueClient,
  type BreezeblueWordTimestamp,
} from "./breezeblue.js";
import { registerVideoTools } from "./tools.js";
import type { VideoBinaryResolution, VideoToolName } from "./types.js";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

interface RecordedCommand {
  command: string;
  args: string[];
}

const spawnMock = vi.hoisted(() => ({
  execCommand: vi.fn(),
}));

vi.mock("../../utils/spawn.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/spawn.js")>();
  return { ...actual, execCommand: spawnMock.execCommand };
});

const CLIENT: BreezeblueClient = { apiKey: "bb-test-key", baseUrl: "https://api.breeze.blue" };
const BINARIES: VideoBinaryResolution = {
  ffmpegPath: "/usr/bin/ffmpeg",
  ffprobePath: "/usr/bin/ffprobe",
  chromiumExecutablePath: "/usr/bin/chromium",
};

const tempDirs: string[] = [];

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "paseo-breezeblue-"));
  tempDirs.push(directory);
  return directory;
}

afterEach(() => {
  vi.unstubAllGlobals();
  spawnMock.execCommand.mockReset();
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function audioResponse(bytes: number[]): Response {
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: { "content-type": "audio/mpeg" },
  });
}

function recordingFetch(handler: (request: RecordedRequest) => Response | Promise<Response>): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request: RecordedRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(request);
    return handler(request);
  }) as typeof fetch;
  return { fetch: fetchImpl, requests };
}

function timestampsResponse(
  words: Array<{ word: string; start: number; end: number }>,
  audio = [1, 2, 3],
): Response {
  return jsonResponse({
    audio_base64: Buffer.from(audio).toString("base64"),
    content_type: "audio/mpeg",
    word_timestamps: words.map((word, index) => ({ index, ...word })),
  });
}

describe("default dependencies", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", async () => new Response("unexpected", { status: 500 }));
  });

  test("an injected fetch wins over the global one", async () => {
    const dir = tempDir();
    const { fetch } = recordingFetch(() => timestampsResponse([]));
    await synthesizeBreezeblueSpeech(
      CLIENT,
      { text: "Hi.", voiceId: "v", outPath: join(dir, "a.mp3") },
      { probeDurationMs: async () => 100, fetch },
    );
    vi.stubGlobal("fetch", async () => new Response("from the global fetch", { status: 401 }));
    await expect(
      synthesizeBreezeblueSpeech(CLIENT, {
        text: "Hi.",
        voiceId: "v",
        outPath: join(dir, "b.mp3"),
      }),
    ).rejects.toThrow(/from the global fetch/);
  });

  test("falls back to the WAV header for a chunk's duration when ffprobe cannot read it", async () => {
    const dir = tempDir();
    const outPath = join(dir, "chunk.wav");
    // 44-byte RIFF header, no samples, 44100 bytes/second.
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0, "ascii");
    wav.write("WAVE", 8, "ascii");
    wav.writeUInt32LE(44_100, 28);
    spawnMock.execCommand.mockImplementation(async (command: string, args: string[]) => {
      if (command.endsWith("ffprobe")) {
        throw new Error("ffprobe could not read the file");
      }
      // The join step must not need sample data for the timing math under test.
      expect(args).toContain("[0:a][1:a]concat=n=2:v=0:a=1[out]");
      writeFileSync(args.at(-1) as string, Buffer.from([0]));
      return { stdout: "", stderr: "" };
    });
    const { fetch } = recordingFetch(() => new Response(wav, { status: 200 }));
    const text = `${"a".repeat(800)}. ${"b".repeat(800)}.`;

    const result = await synthesizeBreezeblueSpeech(
      CLIENT,
      {
        text,
        voiceId: "v",
        outputFormat: "wav",
        withTimestamps: false,
        outPath,
      },
      { fetch, resolveBinaries: async () => BINARIES },
    );

    expect(result.chunkCount).toBe(2);
    expect(result.durationSeconds).toBe(0);
  });
});

describe("splitBreezeblueText", () => {
  test("keeps short text as a single chunk", () => {
    expect(splitBreezeblueText("Hello there.", 900)).toEqual(["Hello there."]);
  });

  test("packs sentences up to the limit without breaking words", () => {
    const sentence = `${"word ".repeat(9).trim()}.`; // 46 characters
    const text = `${sentence} `.repeat(60);
    const chunks = splitBreezeblueText(text, 200);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200);
      expect(chunk.endsWith(".")).toBe(true);
    }
    expect(chunks.join(" ")).toBe(text.trim());
  });

  test("splits a single over-long sentence at clause punctuation", () => {
    const clause = `${"alpha ".repeat(10).trim()}, `;
    const chunks = splitBreezeblueText(`${clause.repeat(30)}end.`, 300);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(300);
    }
    expect(chunks.join(" ").replace(/\s+/g, " ")).toContain("alpha alpha");
  });

  test("defaults to the 900 character request limit", () => {
    expect(BREEZEBLUE_CHUNK_CHAR_LIMIT).toBe(900);
    const text = "This is a sentence. ".repeat(80);
    for (const chunk of splitBreezeblueText(text)) {
      expect(chunk.length).toBeLessThanOrEqual(900);
    }
  });
});

describe("Breezeblue client and listings", () => {
  test("requires an API key with a pointer to Settings and BREEZE_API_KEY", () => {
    expect(() => breezeblueClientFromConfig({ baseUrl: "https://api.breeze.blue" })).toThrow(
      BreezeblueMissingApiKeyError,
    );
    expect(() => breezeblueClientFromConfig({ baseUrl: "https://api.breeze.blue" })).toThrow(
      /Settings → Tools → Breezeblue TTS.*BREEZE_API_KEY/,
    );
  });

  test("lists models and voices with the xi-api-key header and normalized fields", async () => {
    const { fetch, requests } = recordingFetch((request) => {
      if (request.url.endsWith("/v1/models")) {
        return jsonResponse([
          {
            model_id: "breeze-tts-2",
            name: "Breezeblue TTS 2",
            description: "Fast",
            languages: ["en", "zh"],
          },
          { model_id: "breeze-tts-2-multilingual", name: "Multilingual" },
        ]);
      }
      return jsonResponse({
        voices: [
          {
            voice_id: "voice-1",
            name: "Nova",
            language_code: "en",
            gender: "female",
            tone: "warm",
            accent: "american",
          },
        ],
        has_more: true,
        next_page_token: "page-2",
      });
    });
    await expect(listBreezeblueModels(CLIENT, fetch)).resolves.toEqual([
      {
        modelId: "breeze-tts-2",
        name: "Breezeblue TTS 2",
        description: "Fast",
        languages: ["en", "zh"],
      },
      { modelId: "breeze-tts-2-multilingual", name: "Multilingual" },
    ]);

    await expect(
      listBreezeblueVoices(CLIENT, {
        fetch,
        voiceType: "personal",
        languageCode: "zh",
        search: "nova",
        pageSize: 10,
      }),
    ).resolves.toEqual({
      voices: [
        expect.objectContaining({
          voiceId: "voice-1",
          name: "Nova",
          languageCode: "en",
          gender: "female",
          tone: "warm",
          accent: "american",
        }),
      ],
      hasMore: true,
      nextPageToken: "page-2",
    });

    expect(requests[1]?.url).toBe(
      "https://api.breeze.blue/v1/voices?voice_type=personal&language_code=zh&search=nova&page_size=10",
    );
    expect(requests[1]?.headers["xi-api-key"]).toBe("bb-test-key");
  });

  test.each([
    [401, /API key was rejected/],
    [403, /API key was rejected/],
    [422, /rejected as invalid/],
    [429, /rate limited/],
    [503, /temporarily unavailable/],
  ])("explains HTTP %i", async (status, message) => {
    const response = async () => jsonResponse({ detail: "nope" }, status);
    await expect(listBreezeblueModels(CLIENT, response)).rejects.toThrow(message);
    await expect(listBreezeblueModels(CLIENT, response)).rejects.toThrow(/nope/);
  });

  test("names the base URL when it cannot be reached", async () => {
    const unreachable = async () => {
      throw new Error("ECONNREFUSED");
    };
    await expect(listBreezeblueVoices(CLIENT, { fetch: unreachable })).rejects.toThrow(
      /Could not reach Breezeblue at https:\/\/api\.breeze\.blue.*ECONNREFUSED/,
    );
  });
});

describe("resolveBreezeblueConfig", () => {
  test("prefers BREEZE_API_KEY and defaults the base URL", () => {
    expect(
      resolveBreezeblueConfig(
        {
          daemon: {
            breezeblue: {
              apiKey: "saved-key",
              defaultVoiceId: "voice-1",
              defaultModelId: "breeze-tts-2",
            },
          },
        },
        { BREEZE_API_KEY: " env-key " },
      ),
    ).toEqual({
      apiKey: "env-key",
      defaultVoiceId: "voice-1",
      defaultModelId: "breeze-tts-2",
      baseUrl: "https://api.breeze.blue",
    });
  });

  test("falls back to the saved key and a custom base URL", () => {
    expect(
      resolveBreezeblueConfig(
        { daemon: { breezeblue: { apiKey: "saved-key", baseUrl: "https://proxy.example/v1" } } },
        {},
      ),
    ).toEqual({ apiKey: "saved-key", baseUrl: "https://proxy.example/v1" });
  });
});

describe("synthesizeBreezeblueSpeech", () => {
  test("writes binary audio and a video-talkcraft timestamps.json for a single request", async () => {
    const dir = tempDir();
    const outPath = join(dir, "assets", "narration.mp3");
    const { fetch, requests } = recordingFetch(() =>
      timestampsResponse([
        { word: "Hello", start: 0, end: 0.4 },
        { word: "world.", start: 0.4, end: 0.9 },
      ]),
    );

    const result = await synthesizeBreezeblueSpeech(
      CLIENT,
      {
        text: "Hello world.",
        voiceId: "voice-1",
        modelId: "breeze-tts-2-multilingual",
        languageCode: "en",
        instructions: "Calm narrator",
        voiceSettings: { speed: 1.1, guidanceScale: 2, useSpeakerBoost: true, volume: 0.9 },
        outPath,
        timestampsOutPath: join(dir, "assets", "narration.timestamps.json"),
        timingOutPath: join(dir, "assets", "narration.timing.json"),
      },
      { probeDurationMs: async () => 1000, fetch },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      "https://api.breeze.blue/v1/text-to-speech/voice-1/with-timestamps?output_format=mp3",
    );
    expect(requests[0]?.headers["xi-api-key"]).toBe("bb-test-key");
    expect(requests[0]?.body).toEqual({
      text: "Hello world.",
      model_id: "breeze-tts-2-multilingual",
      language_code: "en",
      instructions: "Calm narrator",
      voice_settings: { guidance_scale: 2, speed: 1.1, volume: 0.9, use_speaker_boost: true },
    });
    expect([...readFileSync(outPath)]).toEqual([1, 2, 3]);
    expect(result).toMatchObject({
      outPath,
      voiceId: "voice-1",
      chunkCount: 1,
      wordCount: 2,
      durationSeconds: 1,
      bytes: 3,
    });

    const timestamps = JSON.parse(readFileSync(result.timestampsPath as string, "utf8"));
    expect(timestamps.sr).toBe(44_100);
    expect(timestamps.total).toBe(1);
    expect(timestamps.word_timestamps).toEqual([
      { text: "Hello", start: 0, end: 0.4 },
      { text: "world.", start: 0.4, end: 0.9 },
    ]);
    expect(timestamps.sentences).toEqual([
      {
        i: 0,
        text: "Hello world.",
        start: 0,
        end: 0.9,
        match: 1,
        ok: true,
        words: [
          { text: "Hello", start: 0, end: 0.4 },
          { text: "world.", start: 0.4, end: 0.9 },
        ],
      },
    ]);
    expect(JSON.parse(readFileSync(result.timingPath as string, "utf8"))).toEqual({
      total: 1,
      sentences: [{ text: "Hello world.", start: 0, end: 0.9 }],
    });
    expect(existsSync(`${outPath}.breezeblue-chunks`)).toBe(false);
  });

  test("requests plain binary audio when timestamps are off", async () => {
    const dir = tempDir();
    const outPath = join(dir, "narration.wav");
    const { fetch, requests } = recordingFetch(() => audioResponse([9, 9]));

    const result = await synthesizeBreezeblueSpeech(
      CLIENT,
      { text: "Hi.", voiceId: "voice-1", outputFormat: "wav", withTimestamps: false, outPath },
      { probeDurationMs: async () => 250, fetch },
    );

    expect(requests[0]?.url).toBe(
      "https://api.breeze.blue/v1/text-to-speech/voice-1?output_format=wav",
    );
    expect(result).toMatchObject({ wordCount: 0, durationSeconds: 0.25 });
    expect(result.timestampsPath).toBeUndefined();
    expect([...readFileSync(outPath)]).toEqual([9, 9]);
  });

  test("splits long narration, joins chunks with FFmpeg, and shifts word timestamps", async () => {
    const dir = tempDir();
    const outPath = join(dir, "long.mp3");
    const sentenceA = `First sentence ${"a".repeat(800)}.`;
    const sentenceB = `Second sentence ${"b".repeat(800)}.`;
    const sentenceC = `Third sentence ${"c".repeat(800)}.`;
    const sentences = [sentenceA, sentenceB, sentenceC];
    let call = 0;
    const { fetch, requests } = recordingFetch(() => {
      const audio = [call + 1];
      call += 1;
      return timestampsResponse(
        [
          { word: "First", start: 0, end: 0.5 },
          { word: "end.", start: 1, end: 2 },
        ],
        audio,
      );
    });
    const commands: RecordedCommand[] = [];
    spawnMock.execCommand.mockImplementation(async (command: string, args: string[]) => {
      commands.push({ command, args });
      // Stand in for FFmpeg writing its output file.
      writeFileSync(args.at(-1) as string, Buffer.from([0]));
      return { stdout: "", stderr: "" };
    });

    const result = await synthesizeBreezeblueSpeech(
      CLIENT,
      {
        text: sentences.join(" "),
        voiceId: "voice-1",
        outPath,
        timestampsOutPath: join(dir, "long.timestamps.json"),
      },
      { resolveBinaries: async () => BINARIES, probeDurationMs: async () => 2000, fetch },
    );

    expect(requests).toHaveLength(3);
    for (const request of requests) {
      const text = (request.body as { text: string }).text;
      expect(text.length).toBeLessThanOrEqual(BREEZEBLUE_CHUNK_CHAR_LIMIT);
    }
    expect(requests.map((request) => (request.body as { text: string }).text)).toEqual(sentences);

    expect(commands).toHaveLength(1);
    const ffmpeg = commands[0];
    expect(ffmpeg?.command).toBe("/usr/bin/ffmpeg");
    const inputIndexes = (ffmpeg?.args ?? []).flatMap((arg, index) =>
      arg === "-i" ? [ffmpeg?.args[index + 1]] : [],
    );
    expect(inputIndexes).toHaveLength(3);
    expect(inputIndexes.every((input) => input?.includes(".breezeblue-chunks/chunk-"))).toBe(true);
    expect(ffmpeg?.args).toContain("[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]");
    expect(ffmpeg?.args.at(-1)).toBe(outPath);

    expect(result).toMatchObject({ chunkCount: 3, durationSeconds: 6 });
    const timestamps = JSON.parse(readFileSync(result.timestampsPath as string, "utf8"));
    expect(timestamps.word_timestamps.map((word: { start: number }) => word.start)).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
    expect(timestamps.total).toBe(6);
    expect(readdirSync(dir).filter((name) => name.includes("breezeblue-chunks"))).toEqual([]);
  });

  test("stops with a clear error when no voice is known", async () => {
    const dir = tempDir();
    const { requests } = recordingFetch(() => timestampsResponse([]));
    await expect(
      synthesizeBreezeblueSpeech(CLIENT, {
        text: "Hello.",
        voiceId: "",
        outPath: join(dir, "a.mp3"),
      }),
    ).rejects.toThrow(/video_tts_list_voices/);
    expect(requests).toHaveLength(0);
  });

  test("rejects a with-timestamps body without audio", async () => {
    const dir = tempDir();
    const { fetch } = recordingFetch(() => jsonResponse({ word_timestamps: [] }));
    await expect(
      synthesizeBreezeblueSpeech(
        CLIENT,
        {
          text: "Hello.",
          voiceId: "voice-1",
          outPath: join(dir, "a.mp3"),
        },
        { fetch },
      ),
    ).rejects.toBeInstanceOf(BreezeblueError);
  });
});

describe("talkcraft conversion", () => {
  test("groups words into sentences by punctuation and falls back to word totals", () => {
    const words: BreezeblueWordTimestamp[] = [
      { word: "One", start: 0, end: 0.2 },
      { word: "two.", start: 0.2, end: 0.5 },
      { word: "三", start: 0.5, end: 0.7 },
      { word: "四。", start: 0.7, end: 1.2 },
    ];
    const timestamps = buildTalkcraftTimestamps({
      text: "One two. 三四。",
      wordTimestamps: words,
      totalSeconds: 0,
      sampleRate: 24_000,
    });
    expect(timestamps.sr).toBe(24_000);
    expect(timestamps.total).toBe(1.2);
    expect(timestamps.sentences.map((sentence) => sentence.text)).toEqual(["One two.", "三 四。"]);
    expect(buildTalkcraftTiming(timestamps).sentences).toEqual([
      { text: "One two.", start: 0, end: 0.5 },
      { text: "三 四。", start: 0.5, end: 1.2 },
    ]);
  });
});

interface RegisteredTool {
  config: PaseoToolConfig;
  handler: (input: unknown, context: object) => Promise<PaseoToolResult>;
}

function createToolRegistry(options: {
  cwd: string;
  breezeblue: {
    apiKey?: string;
    defaultVoiceId?: string;
    defaultModelId?: string;
    baseUrl: string;
  };
  fetch: typeof fetch;
  probeDurationMs?: (path: string) => Promise<number>;
}): Map<VideoToolName, RegisteredTool> {
  const tools = new Map<VideoToolName, RegisteredTool>();
  const noop = () => undefined;
  registerVideoTools(
    {
      registerTool: (name, config, handler) => tools.set(name, { config, handler }),
      renderPool: {} as never,
      resolveCallerAgent: () => ({ id: "agent-1", cwd: options.cwd }),
      getBreezeblueConfig: () => options.breezeblue,
      logger: { info: noop, warn: noop, error: noop, debug: noop, child: () => undefined } as never,
    },
    {
      resolveBinaries: async () => BINARIES,
      probeDurationMs: async (path) => (options.probeDurationMs ?? (async () => 1000))(path),
      fetch: options.fetch,
    },
  );
  return tools;
}

describe("video_tts_breezeblue tool", () => {
  test("falls back to the configured default voice and model and keeps outputs in the workspace", async () => {
    const workspace = tempDir();
    const { fetch, requests } = recordingFetch(() =>
      timestampsResponse([{ word: "Hi.", start: 0, end: 0.5 }]),
    );
    const tools = createToolRegistry({
      cwd: workspace,
      breezeblue: {
        apiKey: "bb-test-key",
        defaultVoiceId: "voice-default",
        defaultModelId: "breeze-tts-2",
        baseUrl: "https://api.breeze.blue",
      },
      fetch,
    });

    const result = await tools
      .get("video_tts_breezeblue")!
      .handler({ text: "Hi.", outPath: "audio/voiceover" }, {});

    expect(result.isError).toBeUndefined();
    const structured = result.structuredContent as {
      outPath: string;
      timestampsPath: string;
      timingPath: string;
      modelId: string;
    };
    expect(structured.outPath).toBe(join(workspace, "audio/voiceover.mp3"));
    expect(structured.timestampsPath).toBe(join(workspace, "audio/voiceover.timestamps.json"));
    expect(structured.timingPath).toBe(join(workspace, "audio/voiceover.timing.json"));
    expect(structured.modelId).toBe("breeze-tts-2");
    expect(existsSync(structured.timestampsPath)).toBe(true);
    expect(requests[0]?.body).toMatchObject({ model_id: "breeze-tts-2" });
    expect(result.content[0]?.text).toContain("Wrote 1.00s of speech");
  });

  test("defaults the model to the multilingual model", async () => {
    const workspace = tempDir();
    const { fetch, requests } = recordingFetch(() => timestampsResponse([]));
    const tools = createToolRegistry({
      cwd: workspace,
      breezeblue: { apiKey: "k", defaultVoiceId: "v", baseUrl: "https://api.breeze.blue" },
      fetch,
    });
    await tools.get("video_tts_breezeblue")!.handler({ text: "Hi.", outPath: "a.mp3" }, {});
    expect(requests[0]?.body).toMatchObject({ model_id: "breeze-tts-2-multilingual" });
  });

  test("asks for a voice when neither the call nor the config sets one", async () => {
    const workspace = tempDir();
    const { fetch, requests } = recordingFetch(() => timestampsResponse([]));
    const tools = createToolRegistry({
      cwd: workspace,
      breezeblue: { apiKey: "k", baseUrl: "https://api.breeze.blue" },
      fetch,
    });
    const result = await tools
      .get("video_tts_breezeblue")!
      .handler({ text: "Hi.", outPath: "a.mp3" }, {});
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("video_tts_list_voices");
    expect(requests).toHaveLength(0);
  });

  test("reports the missing API key as an error result", async () => {
    const workspace = tempDir();
    const tools = createToolRegistry({
      cwd: workspace,
      breezeblue: { defaultVoiceId: "v", baseUrl: "https://api.breeze.blue" },
      fetch: async () => timestampsResponse([]),
    });
    await expect(
      tools.get("video_tts_breezeblue")!.handler({ text: "Hi.", outPath: "a.mp3" }, {}),
    ).rejects.toThrow(/Settings → Tools → Breezeblue TTS/);
  });

  test("rejects output paths outside the workspace and mismatched extensions", async () => {
    const workspace = tempDir();
    const tools = createToolRegistry({
      cwd: workspace,
      breezeblue: { apiKey: "k", defaultVoiceId: "v", baseUrl: "https://api.breeze.blue" },
      fetch: async () => timestampsResponse([]),
    });
    const tool = tools.get("video_tts_breezeblue")!;
    await expect(tool.handler({ text: "Hi.", outPath: "../escape.mp3" }, {})).rejects.toThrow(
      /outside the caller workspace/,
    );
    await expect(
      tool.handler({ text: "Hi.", outPath: "a.mp3", timestampsOutPath: "/tmp/t.json" }, {}),
    ).rejects.toThrow(/outside the caller workspace/);
    await expect(tool.handler({ text: "Hi.", outPath: "a.wav" }, {})).rejects.toThrow(
      /outputFormat is mp3/,
    );
  });
});

describe("video_tts_list_voices tool", () => {
  test("lists voices and models, and reports a missing key", async () => {
    const workspace = tempDir();
    const { fetch, requests } = recordingFetch((request) =>
      request.url.endsWith("/v1/models")
        ? jsonResponse([{ model_id: "breeze-tts-2-multilingual", name: "Multilingual" }])
        : jsonResponse({
            voices: [{ voice_id: "voice-1", name: "Nova", language_code: "en", gender: "female" }],
          }),
    );
    const tools = createToolRegistry({
      cwd: workspace,
      breezeblue: { apiKey: "k", baseUrl: "https://api.breeze.blue" },
      fetch,
    });
    const result = await tools
      .get("video_tts_list_voices")!
      .handler({ voiceType: "default", search: "nova" }, {});
    expect(result.content[0]?.text).toContain("- voice-1: Nova (en, female)");
    expect(result.structuredContent).toMatchObject({
      voices: [expect.objectContaining({ voiceId: "voice-1" })],
      models: [{ modelId: "breeze-tts-2-multilingual", name: "Multilingual" }],
    });
    expect(requests[0]?.url).toBe(
      "https://api.breeze.blue/v1/voices?voice_type=default&search=nova",
    );

    const keyless = createToolRegistry({
      cwd: workspace,
      breezeblue: { baseUrl: "https://api.breeze.blue" },
      fetch,
    });
    await expect(keyless.get("video_tts_list_voices")!.handler({}, {})).rejects.toThrow(
      BreezeblueMissingApiKeyError,
    );
  });
});

test("breezeblue audio helpers create parent directories", async () => {
  const dir = tempDir();
  const nested = join(dir, "deep", "nested");
  const { fetch } = recordingFetch(() => timestampsResponse([], [4]));
  await synthesizeBreezeblueSpeech(
    CLIENT,
    {
      text: "Hi.",
      voiceId: "v",
      outPath: join(nested, "a.mp3"),
      timestampsOutPath: join(nested, "a.json"),
    },
    { probeDurationMs: async () => 100, fetch },
  );
  expect(existsSync(dirname(join(nested, "a.mp3")))).toBe(true);
  expect(existsSync(join(nested, "a.json"))).toBe(true);
});
