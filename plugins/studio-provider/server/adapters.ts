import { execCommand } from "@getpaseo/plugin/server";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";

export type StudioJsonValue =
  | string
  | number
  | boolean
  | null
  | StudioJsonValue[]
  | { [key: string]: StudioJsonValue };

export type StudioAdapterKind = "script-runner" | "http-agent" | "breezeblue-tts";

/** One selectable studio model: a built-in adapter or a definition from studio-agents.json. */
export interface StudioAgentDefinition {
  id: string;
  label: string;
  description: string;
  adapter: StudioAdapterKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeoutMs?: number;
  endpoint?: string;
  headers?: Record<string, string>;
  /** breezeblue-tts only: voice and model used when the turn does not pass them. */
  voiceId?: string;
  modelId?: string;
}

const STUDIO_AGENT_MODEL_PREFIX = "studio:";

export function encodeStudioModelId(agentId: string): string {
  return `${STUDIO_AGENT_MODEL_PREFIX}${agentId}`;
}

/** Maps each catalog model ID to the studio agent definition it represents. */
export type StudioAgentSelection = ReadonlyMap<string, StudioAgentDefinition>;

export interface StudioTurnResult {
  summary: string;
  artifacts: string[];
}

export type StudioTaskInput =
  | { type: "message"; text: string }
  | { type: "command"; name: string; arguments: string };

export interface StudioTaskContext {
  sessionId: string;
  turnId: string;
  taskId: string;
  cwd: string;
  systemPrompt?: string;
  input: StudioTaskInput;
  options: Readonly<Record<string, unknown>>;
  env: Readonly<Record<string, string>>;
  signal: AbortSignal;
  emitStatus(status: string): void;
}

export const StudioAgentDefinitionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  adapter: z.enum(["script-runner", "http-agent", "breezeblue-tts"]),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  endpoint: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  voiceId: z.string().min(1).optional(),
  modelId: z.string().min(1).optional(),
});

export const StudioAgentsFileSchema = z.object({
  agents: z.array(StudioAgentDefinitionSchema),
});

export const StudioTaskResultSchema = z.object({
  status: z.enum(["completed", "failed"]),
  summary: z.string(),
  artifacts: z.array(z.string()).optional(),
  error: z.string().optional(),
});

export type StudioTaskResult = z.infer<typeof StudioTaskResultSchema>;

const HttpResponseFileSchema = z.object({
  path: z.string().min(1),
  data: z.string(),
  encoding: z.enum(["utf8", "base64"]).optional(),
});

export const HttpResponseBodySchema = z.object({
  status: z.enum(["completed", "failed"]).optional(),
  text: z.string().optional(),
  summary: z.string().optional(),
  artifacts: z.array(z.string()).optional(),
  files: z.array(HttpResponseFileSchema).optional(),
});

export type HttpResponseBody = z.infer<typeof HttpResponseBodySchema>;
export type HttpResponseFile = z.infer<typeof HttpResponseFileSchema>;

export interface StudioTaskPayload {
  version: 1;
  sessionId: string;
  turnId: string;
  taskId: string;
  input: StudioTaskInput;
  systemPrompt: string | null;
  cwd: string;
  options: StudioJsonValue;
}

/** The JSON payload placed in `PASEO_STUDIO_TASK_JSON` and POSTed to http-agent. */
export function buildStudioTaskPayload(context: StudioTaskContext): StudioTaskPayload {
  return {
    version: 1,
    sessionId: context.sessionId,
    turnId: context.turnId,
    taskId: context.taskId,
    input: context.input,
    systemPrompt: context.systemPrompt ?? null,
    cwd: context.cwd,
    options: toJsonValue(context.options),
  };
}

export async function runScriptAgent(
  definition: StudioAgentDefinition,
  context: StudioTaskContext,
): Promise<StudioTurnResult> {
  const command = definition.command?.trim();
  if (!command) {
    throw new Error(
      `script-runner agent "${definition.id}" has no command. ` +
        "Set its command in studio-agents.json or configure agents.studio-provider.command.",
    );
  }
  const payloadJson = JSON.stringify(buildStudioTaskPayload(context));
  const result = await execCommand(command, definition.args ?? [], {
    cwd: context.cwd,
    env: {
      ...context.env,
      ...definition.env,
      PASEO_STUDIO_TASK_JSON: payloadJson,
    },
    signal: context.signal,
    timeout: definition.timeoutMs,
    shell: !definition.args,
  });
  const parsed = parseScriptOutput(result.stdout, result.stderr);
  if (parsed.status === "failed") {
    throw new Error(parsed.error ?? parsed.summary);
  }
  return { summary: parsed.summary, artifacts: parsed.artifacts ?? [] };
}

/** Reads `{ status, summary, artifacts }` from stdout (or stderr), falling back to plain text. */
export function parseScriptOutput(stdout: string, stderr: string): StudioTaskResult {
  const structured = tryParseStructuredScriptOutput(stdout.trim());
  if (structured) return structured;
  const summary = stdout.trim() || stderr.trim();
  if (!summary) {
    throw new Error("The studio script produced no output");
  }
  return { status: "completed", summary };
}

function tryParseStructuredScriptOutput(candidate: string): StudioTaskResult | null {
  if (!candidate) return null;
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(candidate);
  } catch {
    return null;
  }
  const parsed = StudioTaskResultSchema.safeParse(parsedValue);
  return parsed.success ? parsed.data : null;
}

export async function runHttpAgent(
  definition: StudioAgentDefinition,
  context: StudioTaskContext,
): Promise<StudioTurnResult> {
  const endpoint = definition.endpoint?.trim();
  if (!endpoint) {
    throw new Error(
      `http-agent "${definition.id}" has no endpoint. ` +
        "Set a URL in studio-agents.json or pass agents.studio-provider.options.endpoint.",
    );
  }
  const timeoutMs = definition.timeoutMs ?? 30_000;
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref();
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...definition.headers },
      body: JSON.stringify(buildStudioTaskPayload(context)),
      signal: controller.signal,
    });
  } catch (error) {
    if (context.signal.aborted) throw new TurnAbortedError();
    if (timedOut) {
      throw new Error(`The studio HTTP agent timed out after ${timeoutMs}ms`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    throw new Error(`The studio HTTP agent returned HTTP ${response.status}`);
  }
  const body = parseHttpResponseBody(await response.json());
  if (body.status === "failed") {
    throw new Error(body.summary ?? "The studio HTTP agent reported failure");
  }
  const files = body.files ?? [];
  const written = await writeHttpFiles(context.cwd, files);
  return {
    summary: body.text ?? body.summary ?? "",
    artifacts: [...(body.artifacts ?? []), ...written],
  };
}

export function parseHttpResponseBody(rawBody: unknown): HttpResponseBody {
  const parsed = HttpResponseBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new Error(`The studio HTTP agent returned invalid JSON: ${parsed.error.message}`);
  }
  return parsed.data;
}

export class TurnAbortedError extends Error {
  constructor() {
    super("The turn was interrupted");
    this.name = "TurnAbortedError";
  }
}

/** Writes response files into the workspace and rejects paths outside it. */
export async function writeHttpFiles(
  cwd: string,
  files: ReadonlyArray<HttpResponseFile>,
): Promise<string[]> {
  const root = resolve(cwd);
  const written: string[] = [];
  for (const file of files) {
    const target = resolveFilePath(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(file.data, file.encoding === "base64" ? "base64" : "utf8"));
    written.push(target);
  }
  return written;
}

export function resolveFilePath(root: string, requestedPath: string): string {
  const target = isAbsolute(requestedPath) ? resolve(requestedPath) : resolve(root, requestedPath);
  const relativePath = relative(root, target);
  if (!relativePath || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error(`The studio HTTP agent returned an unsafe file path: ${requestedPath}`);
  }
  return target;
}

function toJsonValue(value: unknown): StudioJsonValue {
  return JSON.parse(JSON.stringify(value)) as StudioJsonValue;
}

// ---------------------------------------------------------------------------------------------
// Breezeblue TTS

const BREEZEBLUE_DEFAULT_BASE_URL = "https://api.breeze.blue";
const BREEZEBLUE_DEFAULT_MODEL_ID = "breeze-tts-2-multilingual";
/** The API documents a 1000-character request limit; stay under it. */
const BREEZEBLUE_CHUNK_LIMIT = 900;
const BREEZEBLUE_TIMEOUT_MS = 120_000;

export interface BreezeblueCredentials {
  apiKey?: string;
  defaultVoiceId?: string;
  defaultModelId?: string;
  baseUrl: string;
}

interface BreezeblueWord {
  text: string;
  start: number;
  end: number;
}

interface BreezeblueSynthesis {
  audio: Buffer;
  durationSeconds: number;
  words: BreezeblueWord[];
}

export interface BreezeblueTtsDependencies {
  /** Replaces the global fetch. */
  fetch?: typeof fetch;
  /** Joins synthesized chunks; undefined skips joining (tests and single-chunk audio). */
  resolveBinaries?: () => Promise<{ ffmpegPath: string }>;
}

const StudioBreezeblueOptionsSchema = z
  .object({
    text: z.string().trim().min(1).optional(),
    voiceId: z.string().trim().min(1).optional(),
    modelId: z.string().trim().min(1).optional(),
    languageCode: z.string().trim().min(1).optional(),
    instructions: z.string().trim().min(1).optional(),
    outputFormat: z.enum(["mp3", "wav", "opus", "pcm", "ulaw"]).optional(),
    outPath: z.string().trim().min(1).optional(),
    withTimestamps: z.boolean().optional(),
    speed: z.number().positive().optional(),
  })
  .passthrough();

/**
 * Reads `<PASEO_HOME>/config.json` `daemon.breezeblue` with the BREEZE_API_KEY override. The key
 * is read here rather than passed through provider options so it never reaches the client.
 */
export async function readBreezeblueCredentials(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<BreezeblueCredentials> {
  let daemon: unknown;
  try {
    const parsed = JSON.parse(await readFile(join(home, "config.json"), "utf8")) as {
      daemon?: { breezeblue?: unknown };
    };
    daemon = parsed.daemon?.breezeblue;
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
  const saved = { ...(isPlainObject(daemon) ? daemon : {}) } as Record<string, unknown>;
  const read = (key: string): string | undefined => {
    const value = saved[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const apiKey = env.BREEZE_API_KEY?.trim() || read("apiKey");
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(read("defaultVoiceId") ? { defaultVoiceId: read("defaultVoiceId") } : {}),
    ...(read("defaultModelId") ? { defaultModelId: read("defaultModelId") } : {}),
    baseUrl: read("baseUrl") ?? BREEZEBLUE_DEFAULT_BASE_URL,
  };
}

interface BreezeblueTurnSettings {
  text: string;
  voiceId: string;
  modelId: string;
  outputFormat: "mp3" | "wav" | "opus" | "pcm" | "ulaw";
  withTimestamps: boolean;
  languageCode?: string;
  instructions?: string;
  speed?: number;
}

export async function runBreezeblueTtsAgent(
  definition: StudioAgentDefinition,
  context: StudioTaskContext,
  credentials: BreezeblueCredentials,
  dependencies: BreezeblueTtsDependencies = {},
): Promise<StudioTurnResult> {
  const options = StudioBreezeblueOptionsSchema.parse(context.options);
  assertBreezeblueTurnCanRun(options, context, credentials, definition);
  const settings = resolveBreezeblueTurnSettings(options, context, credentials, definition);
  const outPath = resolveFilePath(
    context.cwd,
    options.outPath ?? `audio/breezeblue-${Date.now()}.${settings.outputFormat}`,
  );
  await mkdir(dirname(outPath), { recursive: true });

  const chunks = splitBreezeblueChunks(settings.text);
  const workDir = `${outPath}.breezeblue-chunks`;
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  try {
    const synthesized = await synthesizeBreezeblueChunks(
      context,
      settings,
      credentials,
      chunks,
      workDir,
      dependencies.fetch,
    );
    await writeBreezeblueAudio(outPath, settings, synthesized.files, dependencies);
    const artifacts = [
      outPath,
      ...(await writeBreezeblueTrackFiles(
        outPath,
        settings,
        synthesized.words,
        synthesized.durationSeconds,
      )),
    ];
    return {
      summary: [
        `Narrated ${settings.text.length} characters with Breezeblue voice ${settings.voiceId} (${synthesized.durationSeconds.toFixed(2)}s, ${chunks.length} request${chunks.length === 1 ? "" : "s"}).`,
        `Audio: ${outPath}`,
        ...artifacts.slice(1).map((artifact) => `Track: ${artifact}`),
      ].join("\n"),
      artifacts,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

type StudioBreezeblueOptions = z.infer<typeof StudioBreezeblueOptionsSchema>;

function assertBreezeblueTurnCanRun(
  options: StudioBreezeblueOptions,
  context: StudioTaskContext,
  credentials: BreezeblueCredentials,
  definition: StudioAgentDefinition,
): void {
  if (!credentials.apiKey) {
    throw new Error(
      "Breezeblue has no API key. Add one in Settings → Tools → Breezeblue TTS, or export BREEZE_API_KEY for the daemon.",
    );
  }
  const text = options.text ?? (context.input.type === "message" ? context.input.text.trim() : "");
  if (!text) {
    throw new Error(
      "Breezeblue TTS needs text. Send a message with the narration, or set options.text.",
    );
  }
  if (!readVoiceId(options, credentials, definition)) {
    throw new Error(
      "Breezeblue TTS has no voice. Set Default Voice ID in Settings → Tools → Breezeblue TTS, or pass options.voiceId.",
    );
  }
}

function readVoiceId(
  options: Pick<StudioBreezeblueOptions, "voiceId">,
  credentials: BreezeblueCredentials,
  definition: StudioAgentDefinition,
): string | undefined {
  return options.voiceId ?? definition.voiceId ?? credentials.defaultVoiceId;
}

function resolveBreezeblueTurnSettings(
  options: StudioBreezeblueOptions,
  context: StudioTaskContext,
  credentials: BreezeblueCredentials,
  definition: StudioAgentDefinition,
): BreezeblueTurnSettings {
  return {
    text: options.text ?? (context.input.type === "message" ? context.input.text.trim() : ""),
    voiceId: readVoiceId(options, credentials, definition) ?? "",
    modelId:
      options.modelId ??
      definition.modelId ??
      credentials.defaultModelId ??
      BREEZEBLUE_DEFAULT_MODEL_ID,
    outputFormat: options.outputFormat ?? "mp3",
    withTimestamps: options.withTimestamps ?? true,
    ...(options.languageCode ? { languageCode: options.languageCode } : {}),
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.speed !== undefined ? { speed: options.speed } : {}),
  };
}

async function synthesizeBreezeblueChunks(
  context: StudioTaskContext,
  settings: BreezeblueTurnSettings,
  credentials: BreezeblueCredentials,
  chunks: readonly string[],
  workDir: string,
  fetchImpl: typeof fetch | undefined,
): Promise<{ files: string[]; words: BreezeblueWord[]; durationSeconds: number }> {
  const files: string[] = [];
  const words: BreezeblueWord[] = [];
  let offsetSeconds = 0;
  for (const [index, chunk] of chunks.entries()) {
    if (context.signal.aborted) throw new TurnAbortedError();
    context.emitStatus(
      chunks.length === 1
        ? "Synthesizing narration with Breezeblue"
        : `Synthesizing narration with Breezeblue (${index + 1}/${chunks.length})`,
    );
    const chunkPath = join(
      workDir,
      `chunk-${String(index).padStart(3, "0")}.${settings.outputFormat}`,
    );
    const synthesis = await synthesizeBreezeblueChunk({
      context,
      credentials,
      fetchImpl: fetchImpl ?? globalThis.fetch,
      voiceId: settings.voiceId,
      request: {
        text: chunk,
        modelId: settings.modelId,
        outputFormat: settings.outputFormat,
        withTimestamps: settings.withTimestamps,
        ...(settings.languageCode ? { languageCode: settings.languageCode } : {}),
        ...(settings.instructions ? { instructions: settings.instructions } : {}),
        ...(settings.speed !== undefined ? { speed: settings.speed } : {}),
      },
    });
    await writeFile(chunkPath, synthesis.audio);
    for (const word of synthesis.words) {
      words.push({
        text: word.text,
        start: roundSeconds(offsetSeconds + word.start),
        end: roundSeconds(offsetSeconds + word.end),
      });
    }
    offsetSeconds += synthesis.durationSeconds;
    files.push(chunkPath);
  }
  return { files, words, durationSeconds: offsetSeconds };
}

async function writeBreezeblueAudio(
  outPath: string,
  settings: BreezeblueTurnSettings,
  chunkPaths: readonly string[],
  dependencies: BreezeblueTtsDependencies,
): Promise<void> {
  if (chunkPaths.length === 1) {
    await writeFile(outPath, await readFile(chunkPaths[0] as string));
    return;
  }
  const binaries = await (dependencies.resolveBinaries ?? loadFfmpegBinaries)();
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const chunkPath of chunkPaths) args.push("-i", chunkPath);
  args.push(
    "-filter_complex",
    `${chunkPaths.map((_path, index) => `[${index}:a]`).join("")}concat=n=${chunkPaths.length}:v=0:a=1[out]`,
    "-map",
    "[out]",
    "-ar",
    "44100",
    ...breezeblueEncoderArgs(settings.outputFormat),
    outPath,
  );
  try {
    await execCommand(binaries.ffmpegPath, args, { timeout: 300_000 });
  } catch (error) {
    throw new Error(
      `Could not join the Breezeblue audio chunks with FFmpeg: ${errorMessage(error)}`,
      {
        cause: error,
      },
    );
  }
}

/** Writes video-talkcraft timestamps.json and timing.json next to the audio. */
async function writeBreezeblueTrackFiles(
  outPath: string,
  settings: BreezeblueTurnSettings,
  words: readonly BreezeblueWord[],
  durationSeconds: number,
): Promise<string[]> {
  if (!settings.withTimestamps) return [];
  const base = outPath.slice(0, outPath.length - extname(outPath).length);
  const timestamps = buildStudioTimestamps({ words, totalSeconds: durationSeconds });
  await writeFile(`${base}.timestamps.json`, `${JSON.stringify(timestamps, null, 2)}\n`);
  await writeFile(
    `${base}.timing.json`,
    `${JSON.stringify(
      {
        total: timestamps.total,
        sentences: timestamps.sentences.map((sentence) => ({
          text: sentence.text,
          start: sentence.start,
          end: sentence.end,
        })),
      },
      null,
      2,
    )}\n`,
  );
  return [`${base}.timestamps.json`, `${base}.timing.json`];
}

async function synthesizeBreezeblueChunk(params: {
  context: StudioTaskContext;
  credentials: BreezeblueCredentials;
  fetchImpl: typeof fetch;
  voiceId: string;
  request: {
    text: string;
    modelId: string;
    outputFormat: string;
    withTimestamps: boolean;
    languageCode?: string;
    instructions?: string;
    speed?: number;
  };
}): Promise<BreezeblueSynthesis> {
  const { context, credentials, fetchImpl, voiceId, request } = params;
  const body: Record<string, unknown> = { text: request.text, model_id: request.modelId };
  if (request.languageCode) body.language_code = request.languageCode;
  if (request.instructions) body.instructions = request.instructions;
  if (request.speed !== undefined) body.voice_settings = { speed: request.speed };
  const path = `/v1/text-to-speech/${encodeURIComponent(voiceId)}${request.withTimestamps ? "/with-timestamps" : ""}?output_format=${request.outputFormat}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BREEZEBLUE_TIMEOUT_MS);
  timer.unref();
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });
  let response: Response;
  try {
    response = await fetchImpl(`${credentials.baseUrl.replace(/\/+$/, "")}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "xi-api-key": credentials.apiKey ?? "" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (context.signal.aborted) throw new TurnAbortedError();
    throw new Error(`Could not reach Breezeblue: ${errorMessage(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
  if (!response.ok) {
    throw new Error(
      describeBreezeblueStatus(response.status, await response.text().catch(() => "")),
    );
  }
  if (!request.withTimestamps) {
    return { audio: Buffer.from(await response.arrayBuffer()), durationSeconds: 0, words: [] };
  }
  const parsed = (await response.json()) as {
    audio_base64?: unknown;
    word_timestamps?: Array<{ word?: unknown; start?: unknown; end?: unknown }>;
  };
  if (typeof parsed.audio_base64 !== "string") {
    throw new Error("Breezeblue returned no audio for the request");
  }
  const words = (Array.isArray(parsed.word_timestamps) ? parsed.word_timestamps : []).flatMap(
    (word): BreezeblueWord[] => {
      const start = Number(word.start);
      const end = Number(word.end);
      if (typeof word.word !== "string" || !Number.isFinite(start) || !Number.isFinite(end)) {
        return [];
      }
      return [{ text: word.word, start, end }];
    },
  );
  return {
    audio: Buffer.from(parsed.audio_base64, "base64"),
    durationSeconds: words.reduce((max, word) => Math.max(max, word.end), 0),
    words,
  };
}

export function describeBreezeblueStatus(status: number, detail: string): string {
  const suffix = detail ? ` ${detail.slice(0, 2_000)}` : "";
  switch (status) {
    case 401:
    case 403:
      return `Breezeblue rejected the API key (HTTP ${status}). Update it in Settings → Tools → Breezeblue TTS or BREEZE_API_KEY.${suffix}`;
    case 422:
      return `Breezeblue rejected the request as invalid (HTTP 422). Check the voice, model, and text.${suffix}`;
    case 429:
      return `Breezeblue is rate limiting this account (HTTP 429). Wait and retry.${suffix}`;
    case 503:
      return `Breezeblue is temporarily unavailable (HTTP 503). Retry shortly.${suffix}`;
    default:
      return `Breezeblue returned HTTP ${status}.${suffix}`;
  }
}

/** Splits narration at sentence boundaries so each request stays under the API text limit. */
export function splitBreezeblueChunks(text: string, limit = BREEZEBLUE_CHUNK_LIMIT): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= limit) return normalized ? [normalized] : [];
  const sentences = normalized.match(/[^.!?。！？…]+[.!?。！？…]+["'”’)\]]*|\S+\s*$/g) ?? [
    normalized,
  ];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    const piece = sentence.trim();
    if (!piece) continue;
    if (piece.length > limit) {
      if (current) chunks.push(current);
      current = "";
      chunks.push(...splitAtSpaces(piece, limit));
      continue;
    }
    if ((current ? `${current} ${piece}` : piece).length <= limit) {
      current = current ? `${current} ${piece}` : piece;
    } else {
      if (current) chunks.push(current);
      current = piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function splitAtSpaces(piece: string, limit: number): string[] {
  const pieces: string[] = [];
  let remaining = piece;
  while (remaining.length > limit) {
    const space = remaining.lastIndexOf(" ", limit);
    const cut = space > 0 ? space : limit;
    pieces.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) pieces.push(remaining);
  return pieces;
}

interface StudioTimestamps {
  sr: number;
  total: number;
  sentences: Array<{
    i: number;
    text: string;
    start: number;
    end: number;
    match: 1;
    ok: true;
    words: BreezeblueWord[];
  }>;
  word_timestamps: BreezeblueWord[];
}

export function buildStudioTimestamps(params: {
  words: readonly BreezeblueWord[];
  totalSeconds: number;
}): StudioTimestamps {
  const sentences: StudioTimestamps["sentences"] = [];
  let current: BreezeblueWord[] = [];
  const close = () => {
    if (current.length === 0) return;
    const first = current[0] as BreezeblueWord;
    const last = current[current.length - 1] as BreezeblueWord;
    sentences.push({
      i: sentences.length,
      text: current.map((word) => word.text).join(" "),
      start: first.start,
      end: last.end,
      match: 1,
      ok: true,
      words: current,
    });
    current = [];
  };
  for (const word of params.words) {
    current.push(word);
    if (/[.!?。！？…]["'”’)\]]*$/.test(word.text)) close();
  }
  close();
  const lastEnd = params.words.reduce((max, word) => Math.max(max, word.end), 0);
  return {
    sr: 44_100,
    total: roundSeconds(Math.max(params.totalSeconds, lastEnd)),
    sentences,
    word_timestamps: [...params.words],
  };
}

/**
 * Resolves FFmpeg from PASEO_FFMPEG, FFMPEG_PATH, or PATH without importing @getpaseo/server
 * across package boundaries (builtin plugins are copied into dist/server/builtin-plugins).
 */
async function loadFfmpegBinaries(): Promise<{ ffmpegPath: string }> {
  const envCandidate = process.env.PASEO_FFMPEG?.trim() || process.env.FFMPEG_PATH?.trim();
  if (envCandidate) {
    try {
      await access(envCandidate);
      return { ffmpegPath: envCandidate };
    } catch {
      throw new Error(
        `PASEO_FFMPEG/FFMPEG_PATH points to ${envCandidate}, which does not exist. Fix or unset it.`,
      );
    }
  }
  const locator = process.platform === "win32" ? "where" : "which";
  try {
    const result = await execCommand(locator, ["ffmpeg"]);
    const first = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean);
    if (first) return { ffmpegPath: first };
  } catch {
    // Fall through to common system paths.
  }
  for (const fallback of ["/usr/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]) {
    try {
      await access(fallback);
      return { ffmpegPath: fallback };
    } catch {
      continue;
    }
  }
  throw new Error(
    "No ffmpeg executable found on PATH to join narration chunks. Install FFmpeg or set PASEO_FFMPEG.",
  );
}

function breezeblueEncoderArgs(format: string): string[] {
  switch (format) {
    case "wav":
    case "pcm":
      return ["-c:a", "pcm_s16le"];
    case "opus":
      return ["-c:a", "libopus", "-b:a", "96k"];
    case "ulaw":
      return ["-c:a", "pcm_mulaw"];
    default:
      return ["-c:a", "libmp3lame", "-b:a", "192k"];
  }
}

function roundSeconds(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT";
}
