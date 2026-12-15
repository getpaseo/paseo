/**
 * Breezeblue Developer API v1 client for the video tools: model and voice listing, and speech
 * synthesis that is safe for narration longer than the API's single-request text limit.
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { execCommand } from "../../utils/spawn.js";
import type { BreezeblueConfig } from "../persisted-config.js";
import { resolveVideoBinaries } from "./binaries.js";
import type { VideoBinaryPaths } from "./types.js";

/** The API documents a 1000-character request limit; stay under it with room for trimming. */
export const BREEZEBLUE_CHUNK_CHAR_LIMIT = 900;
const DEFAULT_BASE_URL = "https://api.breeze.blue";
const REQUEST_TIMEOUT_MS = 120_000;
const ERROR_BODY_LIMIT = 2_000;

export type BreezeblueOutputFormat = "mp3" | "wav" | "opus" | "pcm" | "ulaw";

const FFMpegEncoderForFormat: Record<BreezeblueOutputFormat, string[]> = {
  mp3: ["-c:a", "libmp3lame", "-b:a", "192k"],
  wav: ["-c:a", "pcm_s16le"],
  opus: ["-c:a", "libopus", "-b:a", "96k"],
  pcm: ["-c:a", "pcm_s16le"],
  ulaw: ["-c:a", "pcm_mulaw"],
};

export class BreezeblueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BreezeblueError";
  }
}

export class BreezeblueMissingApiKeyError extends BreezeblueError {
  constructor() {
    super(
      "Breezeblue has no API key. Set one in Settings → Tools → Breezeblue TTS, or export BREEZE_API_KEY for the daemon.",
    );
    this.name = "BreezeblueMissingApiKeyError";
  }
}

export interface BreezeblueModel {
  modelId: string;
  name?: string;
  description?: string;
  languages?: string[];
}

export interface BreezeblueVoice {
  voiceId: string;
  name?: string;
  languageCode?: string;
  gender?: string;
  age?: string;
  tone?: string;
  accent?: string;
  [key: string]: unknown;
}

export interface BreezeblueVoiceList {
  voices: BreezeblueVoice[];
  hasMore: boolean;
  nextPageToken?: string;
}

export interface BreezeblueListVoicesOptions {
  voiceType?: "default" | "personal";
  languageCode?: string;
  search?: string;
  pageSize?: number;
  nextPageToken?: string;
  signal?: AbortSignal;
  /** Overrides the global fetch. */
  fetch?: typeof fetch;
}

export interface BreezeblueWordTimestamp {
  index?: number;
  word: string;
  start: number;
  end: number;
}

export interface BreezeblueVoiceSettings {
  speed?: number;
  volume?: number;
  guidanceScale?: number;
  useSpeakerBoost?: boolean;
}

export interface BreezeblueSynthesisRequest {
  text: string;
  voiceId: string;
  modelId?: string;
  languageCode?: string;
  instructions?: string;
  outputFormat?: BreezeblueOutputFormat;
  voiceSettings?: BreezeblueVoiceSettings;
  withTimestamps?: boolean;
  outPath: string;
  timestampsOutPath?: string;
  timingOutPath?: string;
  signal?: AbortSignal;
}

export interface BreezeblueSynthesisResult {
  outPath: string;
  timestampsPath?: string;
  timingPath?: string;
  voiceId: string;
  modelId: string;
  chunkCount: number;
  durationSeconds: number;
  wordCount: number;
  bytes: number;
}

export interface BreezeblueTalkcraftToken {
  text: string;
  start: number;
  end: number;
}

export interface BreezeblueTalkcraftSentence {
  i: number;
  text: string;
  start: number;
  end: number;
  match: 1;
  ok: true;
  words: BreezeblueTalkcraftToken[];
}

/** The `timestamps.json` shape video-talkcraft reads for word-level caption timing. */
export interface BreezeblueTalkcraftTimestamps {
  sr: number;
  total: number;
  sentences: BreezeblueTalkcraftSentence[];
  word_timestamps: BreezeblueTalkcraftToken[];
}

export interface BreezeblueTalkcraftTiming {
  total: number;
  sentences: BreezeblueTalkcraftToken[];
}

export interface BreezeblueClient {
  baseUrl: string;
  apiKey: string;
}

export interface BreezeblueFfmpegDependencies {
  resolveBinaries?: () => Promise<Pick<VideoBinaryPaths, "ffmpegPath" | "ffprobePath">>;
  /** Measures a chunk's playable length; defaults to ffprobe, then the WAV header. */
  probeDurationMs?: (path: string, audio: Buffer) => Promise<number>;
  /** Overrides the global fetch. */
  fetch?: typeof fetch;
}

export interface AudioProbe {
  durationMs: number;
  sampleRate: number;
}

// ---------------------------------------------------------------------------------------------
// HTTP

/** Builds the request client from resolved credentials; throws the actionable error without a key. */
export function breezeblueClientFromConfig(config: BreezeblueConfig): BreezeblueClient {
  if (!config.apiKey) {
    throw new BreezeblueMissingApiKeyError();
  }
  return { apiKey: config.apiKey, baseUrl: normalizeBaseUrl(config.baseUrl) };
}

export function normalizeBaseUrl(baseUrl: string | undefined): string {
  const trimmed = baseUrl?.trim().replace(/\/+$/, "");
  return trimmed ? trimmed : DEFAULT_BASE_URL;
}

export async function listBreezeblueModels(
  client: BreezeblueClient,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<BreezeblueModel[]> {
  const body = await requestJson(client, "/v1/models", { fetchImpl });
  const list = readListBody(body, "models");
  if (!Array.isArray(list)) {
    throw new BreezeblueError("Breezeblue /v1/models returned an unexpected shape");
  }
  return list.flatMap((entry): BreezeblueModel[] => {
    if (!isRecord(entry)) return [];
    const modelId =
      readString(entry, "model_id") ?? readString(entry, "modelId") ?? readString(entry, "id");
    if (!modelId) return [];
    const languages = Array.isArray(entry.languages)
      ? entry.languages.filter((item): item is string => typeof item === "string")
      : undefined;
    return [
      {
        modelId,
        ...optional("name", readString(entry, "name")),
        ...optional("description", readString(entry, "description")),
        ...(languages ? { languages } : {}),
      },
    ];
  });
}

export async function listBreezeblueVoices(
  client: BreezeblueClient,
  options: BreezeblueListVoicesOptions = {},
): Promise<BreezeblueVoiceList> {
  const query = new URLSearchParams();
  if (options.voiceType) query.set("voice_type", options.voiceType);
  if (options.languageCode) query.set("language_code", options.languageCode);
  if (options.search) query.set("search", options.search);
  if (options.pageSize !== undefined) query.set("page_size", String(options.pageSize));
  if (options.nextPageToken) query.set("next_page_token", options.nextPageToken);
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  const body = await requestJson(client, `/v1/voices${suffix}`, {
    fetchImpl: options.fetch ?? globalThis.fetch,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const list = readListBody(body, "voices");
  if (!Array.isArray(list)) {
    throw new BreezeblueError("Breezeblue /v1/voices returned an unexpected shape");
  }
  const voices = list.flatMap((entry): BreezeblueVoice[] => {
    if (!isRecord(entry)) return [];
    const voiceId =
      readString(entry, "voice_id") ?? readString(entry, "voiceId") ?? readString(entry, "id");
    if (!voiceId) return [];
    return [
      {
        ...entry,
        voiceId,
        ...optional("name", readString(entry, "name")),
        ...optional("languageCode", readString(entry, "language_code")),
        ...optional("gender", readString(entry, "gender")),
        ...optional("age", readString(entry, "age")),
        ...optional("tone", readString(entry, "tone")),
        ...optional("accent", readString(entry, "accent")),
      },
    ];
  });
  const hasMore = isRecord(body) ? body.has_more === true || Boolean(body.next_page_token) : false;
  const nextPageToken = isRecord(body) ? readString(body, "next_page_token") : undefined;
  return { voices, hasMore, ...(nextPageToken ? { nextPageToken } : {}) };
}

function readListBody(body: unknown, key: "models" | "voices"): unknown {
  if (Array.isArray(body)) return body;
  if (!isRecord(body)) return [];
  return body[key] ?? body.data;
}

async function requestJson(
  client: BreezeblueClient,
  path: string,
  options: { fetchImpl: typeof fetch; signal?: AbortSignal },
): Promise<unknown> {
  const response = await sendRequest(client, options.fetchImpl, path, {
    method: "GET",
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const text = await response.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BreezeblueError(
      `Breezeblue ${path} returned ${response.status} with a non-JSON body: ${clip(text)}`,
    );
  }
}

async function sendRequest(
  client: BreezeblueClient,
  fetchImpl: typeof fetch,
  path: string,
  init: { method: "GET" | "POST"; body?: string; signal?: AbortSignal },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  init.signal?.addEventListener("abort", onAbort, { once: true });
  let response: Response;
  try {
    response = await fetchImpl(`${normalizeBaseUrl(client.baseUrl)}${path}`, {
      method: init.method,
      headers: {
        "xi-api-key": client.apiKey,
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      ...(init.body ? { body: init.body } : {}),
      signal: controller.signal,
    });
  } catch (error) {
    if (init.signal?.aborted) throw abortError(init.signal.reason);
    if (controller.signal.aborted) {
      throw new BreezeblueError(`Breezeblue ${path} timed out after ${REQUEST_TIMEOUT_MS}ms`);
    }
    throw new BreezeblueError(
      `Could not reach Breezeblue at ${client.baseUrl}: ${(error as Error).message}`,
    );
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    throw await describeHttpFailure(response, path);
  }
  return response;
}

async function describeHttpFailure(response: Response, path: string): Promise<BreezeblueError> {
  const detail = clip(await response.text().catch(() => ""));
  const where = `Breezeblue ${path} failed with HTTP ${response.status}`;
  switch (response.status) {
    case 401:
    case 403:
      return new BreezeblueError(
        `${where}: the API key was rejected. Set a valid key in Settings → Tools → Breezeblue TTS, or update BREEZE_API_KEY.${detailSuffix(detail)}`,
      );
    case 402:
      return new BreezeblueError(
        `${where}: the Breezeblue account is out of credits. Top up the account or pick another key.${detailSuffix(detail)}`,
      );
    case 404:
      return new BreezeblueError(
        `${where}: the voice or model was not found. Call video_tts_list_voices to get a valid voiceId.${detailSuffix(detail)}`,
      );
    case 422:
      return new BreezeblueError(
        `${where}: the request was rejected as invalid. Check text, voiceId, modelId, and voiceSettings.${detailSuffix(detail)}`,
      );
    case 429:
      return new BreezeblueError(
        `${where}: rate limited. Wait a few seconds and retry.${detailSuffix(detail)}`,
      );
    case 503:
      return new BreezeblueError(
        `${where}: Breezeblue is temporarily unavailable. Retry shortly.${detailSuffix(detail)}`,
      );
    default:
      return new BreezeblueError(`${where}.${detailSuffix(detail)}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Synthesis

/**
 * Synthesizes speech into `outPath`. Text over the chunk limit is split at sentence boundaries,
 * synthesized per chunk, concatenated with FFmpeg, and word timestamps shift by each chunk's
 * measured duration.
 */
export async function synthesizeBreezeblueSpeech(
  client: BreezeblueClient,
  request: BreezeblueSynthesisRequest,
  dependencies: BreezeblueFfmpegDependencies = {},
): Promise<BreezeblueSynthesisResult> {
  const text = request.text.trim();
  if (!text) {
    throw new BreezeblueError("text is empty; pass the narration to speak.");
  }
  if (!request.voiceId.trim()) {
    throw new BreezeblueError(
      "No voiceId was given and no default voice is configured. Call video_tts_list_voices to list voices, then pass voiceId or set Default Voice ID in Settings → Tools → Breezeblue TTS.",
    );
  }
  const fetchImpl = dependencies.fetch ?? globalThis.fetch;
  const outputFormat = request.outputFormat ?? "mp3";
  const withTimestamps = request.withTimestamps ?? true;
  const chunks = splitBreezeblueText(text, BREEZEBLUE_CHUNK_CHAR_LIMIT);
  const workDir = `${request.outPath}.breezeblue-chunks`;
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await mkdir(dirname(resolve(request.outPath)), { recursive: true });

  try {
    const chunkFiles: string[] = [];
    const wordTimestamps: BreezeblueWordTimestamp[] = [];
    let offsetMs = 0;
    let totalDurationMs = 0;
    for (const [index, chunk] of chunks.entries()) {
      if (request.signal?.aborted) throw abortError(request.signal.reason);
      const chunkPath = join(workDir, `chunk-${String(index).padStart(3, "0")}.${outputFormat}`);
      const synthesized = await synthesizeChunk(client, fetchImpl, dependencies, {
        ...request,
        text: chunk,
        outputFormat,
        withTimestamps,
        outPath: chunkPath,
      });
      const chunkDurationMs = synthesized.durationMs;
      for (const word of synthesized.wordTimestamps) {
        wordTimestamps.push({
          index: wordTimestamps.length,
          word: word.word,
          start: roundSeconds((offsetMs + word.start * 1000) / 1000),
          end: roundSeconds((offsetMs + word.end * 1000) / 1000),
        });
      }
      offsetMs += chunkDurationMs;
      totalDurationMs += chunkDurationMs;
      chunkFiles.push(chunkPath);
    }

    const binaries =
      chunks.length === 1
        ? undefined
        : await (dependencies.resolveBinaries ?? resolveVideoBinaries)();
    if (chunks.length === 1 && chunkFiles[0]) {
      await writeFile(request.outPath, await readFile(chunkFiles[0]));
    } else if (binaries) {
      await concatAudioFiles({
        ffmpegPath: binaries.ffmpegPath,
        inputs: chunkFiles,
        outPath: request.outPath,
        outputFormat,
        signal: request.signal,
      });
    }

    const result: BreezeblueSynthesisResult = {
      outPath: request.outPath,
      voiceId: request.voiceId,
      modelId: request.modelId ?? "",
      chunkCount: chunks.length,
      durationSeconds: roundSeconds(totalDurationMs / 1000),
      wordCount: wordTimestamps.length,
      bytes: 0,
    };
    if (withTimestamps) {
      const sampleRate = 44_100;
      const timestamps = buildTalkcraftTimestamps({
        text,
        wordTimestamps,
        totalSeconds: result.durationSeconds,
        sampleRate,
      });
      if (request.timestampsOutPath) {
        await writeJson(request.timestampsOutPath, timestamps);
        result.timestampsPath = request.timestampsOutPath;
      }
      if (request.timingOutPath) {
        await writeJson(request.timingOutPath, buildTalkcraftTiming(timestamps));
        result.timingPath = request.timingOutPath;
      }
    }
    result.bytes = (await readFile(request.outPath)).byteLength;
    return result;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface ChunkSynthesisResult {
  durationMs: number;
  wordTimestamps: BreezeblueWordTimestamp[];
}

async function synthesizeChunk(
  client: BreezeblueClient,
  fetchImpl: typeof fetch,
  dependencies: BreezeblueFfmpegDependencies,
  request: BreezeblueSynthesisRequest & { outputFormat: BreezeblueOutputFormat },
): Promise<ChunkSynthesisResult> {
  const probeDuration = dependencies.probeDurationMs ?? defaultProbeDurationMs;
  const body: Record<string, unknown> = { text: request.text };
  if (request.modelId) body.model_id = request.modelId;
  if (request.languageCode) body.language_code = request.languageCode;
  if (request.instructions) body.instructions = request.instructions;
  if (request.voiceSettings) {
    const settings: Record<string, unknown> = {};
    if (request.voiceSettings.guidanceScale !== undefined) {
      settings.guidance_scale = request.voiceSettings.guidanceScale;
    }
    if (request.voiceSettings.speed !== undefined) settings.speed = request.voiceSettings.speed;
    if (request.voiceSettings.volume !== undefined) settings.volume = request.voiceSettings.volume;
    if (request.voiceSettings.useSpeakerBoost !== undefined) {
      settings.use_speaker_boost = request.voiceSettings.useSpeakerBoost;
    }
    if (Object.keys(settings).length > 0) body.voice_settings = settings;
  }
  const voicePath = `/v1/text-to-speech/${encodeURIComponent(request.voiceId)}`;
  const query = `?output_format=${request.outputFormat}`;

  if (!request.withTimestamps) {
    const response = await sendRequest(client, fetchImpl, `${voicePath}${query}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: request.signal,
    });
    const audio = Buffer.from(await response.arrayBuffer());
    await writeFile(request.outPath, audio);
    return { durationMs: await probeDuration(request.outPath, audio), wordTimestamps: [] };
  }

  const response = await sendRequest(client, fetchImpl, `${voicePath}/with-timestamps${query}`, {
    method: "POST",
    body: JSON.stringify(body),
    signal: request.signal,
  });
  const payload = parseTimestampResponse(await response.json());
  const audio = Buffer.from(payload.audioBase64, "base64");
  await writeFile(request.outPath, audio);
  const timestampEnd = payload.wordTimestamps.reduce((max, word) => Math.max(max, word.end), 0);
  return {
    durationMs: Math.max(timestampEnd * 1000, await probeDuration(request.outPath, audio)),
    wordTimestamps: payload.wordTimestamps,
  };
}

function parseTimestampResponse(body: unknown): {
  audioBase64: string;
  wordTimestamps: BreezeblueWordTimestamp[];
} {
  if (!isRecord(body) || typeof body.audio_base64 !== "string") {
    throw new BreezeblueError(
      "Breezeblue /with-timestamps returned no audio_base64 in its JSON body",
    );
  }
  const rawWords = Array.isArray(body.word_timestamps) ? body.word_timestamps : [];
  const wordTimestamps = rawWords.flatMap((entry, index): BreezeblueWordTimestamp[] => {
    if (!isRecord(entry) || typeof entry.word !== "string") return [];
    const start = Number(entry.start);
    const end = Number(entry.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
    return [
      {
        index: typeof entry.index === "number" ? entry.index : index,
        word: entry.word,
        start,
        end,
      },
    ];
  });
  return { audioBase64: body.audio_base64, wordTimestamps };
}

/**
 * Duration of a synthesized chunk. Prefers ffprobe because the API's text limit means a second
 * request must not overlap the first. The WAV header, then the last word timestamp, are fallbacks.
 */
async function defaultProbeDurationMs(path: string, audio: Buffer): Promise<number> {
  try {
    return (await probeAudioWithFfprobe(await resolveVideoBinaries(), path)).durationMs;
  } catch {
    if (extname(path).toLowerCase() === ".wav" && audio.length >= 44) {
      const byteRate = audio.readUInt32LE(28);
      if (byteRate > 0) return ((audio.length - 44) / byteRate) * 1000;
    }
    return 0;
  }
}

/**
 * Splits narration into chunks no longer than `limit` characters. Prefers sentence-ending
 * punctuation, then clause punctuation, then whitespace; never splits a word unless a single word
 * exceeds the limit.
 */
export function splitBreezeblueText(text: string, limit = BREEZEBLUE_CHUNK_CHAR_LIMIT): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= limit) return normalized ? [normalized] : [];
  const sentences = normalized.match(/[^.!?。！？…]+[.!?。！？…]+["'”’)\]]*|\S+\s*$/g) ?? [
    normalized,
  ];
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = "";
  };
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if (piece.length > limit) {
      flush();
      chunks.push(...splitLongPiece(piece, limit));
      continue;
    }
    if ((current ? `${current} ${piece}` : piece).length <= limit) {
      current = current ? `${current} ${piece}` : piece;
    } else {
      flush();
      current = piece;
    }
  }
  flush();
  return chunks;
}

function splitLongPiece(piece: string, limit: number): string[] {
  const pieces: string[] = [];
  let remaining = piece;
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit);
    const clause = Math.max(
      window.lastIndexOf(", "),
      window.lastIndexOf("; "),
      window.lastIndexOf("，"),
      window.lastIndexOf("、"),
    );
    const space = window.lastIndexOf(" ");
    const cut = Math.max(clause + 1, space + 1);
    const next = cut > 0 ? remaining.slice(0, cut).trim() : window;
    pieces.push(next);
    remaining = remaining.slice(cut > 0 ? cut : window.length).trim();
  }
  if (remaining) pieces.push(remaining);
  return pieces;
}

async function concatAudioFiles(params: {
  ffmpegPath: string;
  inputs: readonly string[];
  outPath: string;
  outputFormat: BreezeblueOutputFormat;
  signal?: AbortSignal;
}): Promise<void> {
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const input of params.inputs) args.push("-i", input);
  args.push(
    "-filter_complex",
    `${params.inputs.map((_input, index) => `[${index}:a]`).join("")}concat=n=${params.inputs.length}:v=0:a=1[out]`,
    "-map",
    "[out]",
    "-ar",
    "44100",
    ...FFMpegEncoderForFormat[params.outputFormat],
    params.outPath,
  );
  try {
    await execCommand(params.ffmpegPath, args, {
      timeout: 300_000,
      maxBuffer: 4 * 1024 * 1024,
      ...(params.signal ? { signal: params.signal } : {}),
    });
  } catch (error) {
    throw new BreezeblueError(
      `Could not join ${params.inputs.length} Breezeblue audio chunks with FFmpeg: ${(error as Error).message}`,
    );
  }
}

export async function probeAudioWithFfprobe(
  binaries: Pick<VideoBinaryPaths, "ffprobePath">,
  path: string,
): Promise<AudioProbe> {
  const { stdout } = await execCommand(
    binaries.ffprobePath,
    ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path],
    { timeout: 30_000 },
  );
  return parseAudioProbe(stdout);
}

export function parseAudioProbe(json: string): AudioProbe {
  const parsed = JSON.parse(json) as {
    streams?: Array<{ codec_type?: string; sample_rate?: string; duration?: string }>;
    format?: { duration?: string };
  };
  const audio = parsed.streams?.find((stream) => stream.codec_type === "audio");
  if (!audio) {
    throw new Error("ffprobe found no audio stream");
  }
  const durationSeconds = Number(parsed.format?.duration ?? audio.duration ?? "0");
  return {
    durationMs: Math.max(0, Math.round(durationSeconds * 1000)),
    sampleRate: Number(audio.sample_rate ?? "0") || 0,
  };
}

// ---------------------------------------------------------------------------------------------
// video-talkcraft artifacts

/**
 * Converts Breezeblue word timestamps into the `timestamps.json` video-talkcraft reads. Tokens are
 * grouped into sentences by trailing punctuation; a missing phrase timing copies the word timing.
 */
export function buildTalkcraftTimestamps(params: {
  text: string;
  wordTimestamps: readonly BreezeblueWordTimestamp[];
  totalSeconds: number;
  sampleRate?: number;
}): BreezeblueTalkcraftTimestamps {
  const wordTimestamps = params.wordTimestamps.map((word) => ({
    text: word.word,
    start: roundSeconds(word.start),
    end: roundSeconds(word.end),
  }));
  const sentences: BreezeblueTalkcraftSentence[] = [];
  let current: BreezeblueTalkcraftToken[] = [];
  const closeSentence = () => {
    if (current.length === 0) return;
    const first = current[0]!;
    const last = current[current.length - 1]!;
    sentences.push({
      i: sentences.length,
      text: current.map((token) => token.text).join(" "),
      start: first.start,
      end: last.end,
      match: 1,
      ok: true,
      words: current,
    });
    current = [];
  };
  for (const token of wordTimestamps) {
    current.push(token);
    if (/[.!?。！？…]["'”’)\]]*$/.test(token.text)) closeSentence();
  }
  closeSentence();
  const lastEnd = wordTimestamps.reduce((max, word) => Math.max(max, word.end), 0);
  return {
    sr: params.sampleRate ?? 44_100,
    total: roundSeconds(Math.max(params.totalSeconds, lastEnd)),
    sentences,
    word_timestamps: wordTimestamps,
  };
}

export function buildTalkcraftTiming(
  timestamps: BreezeblueTalkcraftTimestamps,
): BreezeblueTalkcraftTiming {
  return {
    total: timestamps.total,
    sentences: timestamps.sentences.map((sentence) => ({
      text: sentence.text,
      start: sentence.start,
      end: sentence.end,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Helpers

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(resolve(path)), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function roundSeconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function clip(value: string): string {
  return value.length > ERROR_BODY_LIMIT ? `${value.slice(0, ERROR_BODY_LIMIT)}…` : value;
}

function detailSuffix(detail: string): string {
  return detail ? ` ${detail}` : "";
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function abortError(cause?: unknown): Error {
  const error = new Error(
    "Breezeblue request aborted",
    cause === undefined ? undefined : { cause },
  );
  error.name = "AbortError";
  return error;
}
