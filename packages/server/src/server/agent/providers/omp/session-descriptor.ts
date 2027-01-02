import type { Dirent } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { existsSync } from "node:fs";

import type {
  ImportableProviderSession,
  ListImportableSessionsOptions,
} from "../../agent-sdk-types.js";
import { resolveOmpProfile } from "./provider-config.js";
import type { ProviderRuntimeSettings } from "../../provider-launch-config.js";
import { createRealpathAwarePathMatcher } from "../../../../utils/path.js";

const OMP_CONFIG_DIR_NAME = ".omp";
const OMP_SESSION_DIR_ENV = "PI_CODING_AGENT_SESSION_DIR";
// Import listing intentionally bounds header parsing to this window. Sessions
// with unusually large preambles may omit their first-prompt preview.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const FULL_SCAN_LINE_LIMIT = 2_000;
// Rank all discovered files cheaply, then parse only a bounded recent window.
// OMP keeps nested completed-subagent transcripts importable, so discovery
// remains recursive rather than applying Pi's historical parent-only depth cap.
const IMPORT_CANDIDATE_OVERSCAN = 40;
const IMPORT_CANDIDATE_MIN = 400;

export interface OmpSessionDescriptorOptions extends ListImportableSessionsOptions {
  sessionDir?: string;
  runtimeSettings?: ProviderRuntimeSettings;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  reader?: OmpSessionFileReader;
}

interface OmpSessionHeader {
  sessionId: string;
  cwd: string;
  createdAt: Date | null;
}

interface OmpSessionTail {
  title: string | null;
  lastActivityAt: Date | null;
  lastUserMessage: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

interface OmpSessionHead {
  title: string | null;
  firstUserMessage: string | null;
  model: string | null;
  thinkingOptionId: string | null;
}

interface OmpSessionDescriptor {
  cwd: string;
  explicitTitle: string | null;
  title: string | null;
  firstUserMessage: string | null;
  lastUserMessage: string | null;
  lastActivityAt: Date;
  model: string | null;
  thinkingOptionId: string | null;
}
export interface RankedSessionFile {
  file: string;
  mtime: Date;
}

interface OmpSessionFileReader {
  readHead(filePath: string): Promise<string | null>;
  readTail(filePath: string): Promise<string>;
}

interface OmpSessionDescriptorReadOptions {
  filePath: string;
  reader?: OmpSessionFileReader;
  matchesCwd?: ((cwd: string) => boolean) | null;
}

const sessionFileReader: OmpSessionFileReader = { readHead: readHeadChunk, readTail };

export interface OmpImportSessionConfig {
  title?: string;
  model?: string;
  thinkingOptionId?: string;
}

export async function listOmpImportableSessions(
  options: OmpSessionDescriptorOptions = {},
): Promise<ImportableProviderSession[]> {
  const sessionsDir = await resolveOmpSessionsDir(options);
  const files = await walkJsonlFiles(sessionsDir);
  const matchesCwd = options.cwd ? createRealpathAwarePathMatcher(options.cwd) : null;
  const limit = options.limit ?? 20;
  const candidateLimit =
    options.scanLimit === undefined && matchesCwd
      ? undefined
      : Math.min(
          options.scanLimit ?? Math.max(limit * IMPORT_CANDIDATE_OVERSCAN, IMPORT_CANDIDATE_MIN),
          500,
        );
  const candidates = await rankSessionFilesByMtime(files, candidateLimit);
  const sessions: ImportableProviderSession[] = [];

  for (const entry of candidates) {
    const session = await readOmpImportableSession({
      filePath: entry.file,
      reader: options.reader,
      matchesCwd,
    });
    if (!session) continue;
    sessions.push(session);
    if (sessions.length >= limit) {
      break;
    }
  }

  return sessions.sort(
    (left, right) => right.lastActivityAt.getTime() - left.lastActivityAt.getTime(),
  );
}

/**
 * Reads the model/thinking config of an OMP session for import.
 *
 * `handle` is either an absolute path to the session `.jsonl` (what the
 * importable-sessions list hands back) or a bare OMP session id (what
 * `paseo import <id>` supplies). Ids are resolved against the configured
 * sessions directory; an unresolvable handle yields `{}`.
 */
export async function readOmpImportSessionConfig(
  handle: string,
  options: OmpSessionDescriptorOptions = {},
): Promise<OmpImportSessionConfig> {
  const filePath = await resolveOmpSessionFile(handle, options);
  if (!filePath) return {};
  const descriptor = await readOmpSessionDescriptor({ filePath });
  if (!descriptor) return {};
  return toOmpImportSessionConfig(descriptor);
}

/**
 * Resolves an import handle to a session file path. Returns the handle itself
 * when it already names a readable file; otherwise searches the sessions
 * directory for a file whose header `id` matches. Rewind writes a new session
 * file, so the newest file is not authoritative.
 */
export async function resolveOmpSessionFile(
  handle: string,
  options: OmpSessionDescriptorOptions = {},
): Promise<string | null> {
  const trimmed = handle.trim();
  if (!trimmed) return null;
  if (await isReadableFile(trimmed)) return trimmed;

  const sessionsDir = await resolveOmpSessionsDir(options);
  const files = await walkJsonlFiles(sessionsDir);
  // OMP names session files `<timestamp>_<id>.jsonl`; try those first so the
  // common case opens a single file instead of scanning the directory.
  const nameSuffix = `_${trimmed}.jsonl`;
  const byName = files.filter((file) => path.basename(file).endsWith(nameSuffix));
  for (const file of byName) {
    if (await headerSessionIdMatches(file, trimmed)) return file;
  }
  const rest = byName.length > 0 ? files.filter((file) => !byName.includes(file)) : files;
  for (const file of rest) {
    if (await headerSessionIdMatches(file, trimmed)) return file;
  }
  return null;
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function headerSessionIdMatches(filePath: string, sessionId: string): Promise<boolean> {
  const headChunk = await readHeadChunk(filePath);
  if (!headChunk) return false;
  return parseSessionHeaderFromChunk(headChunk)?.sessionId === sessionId;
}

async function resolveOmpSessionsDir(options: OmpSessionDescriptorOptions): Promise<string> {
  const env = { ...(options.env ?? process.env), ...options.runtimeSettings?.env };
  const homeDir = options.homeDir ?? homedir();
  const baseDir = options.cwd ?? process.cwd();

  if (options.sessionDir?.trim()) {
    return resolveConfigPath(options.sessionDir, { baseDir, homeDir });
  }

  const agentDir = resolveOmpAgentDir({ env, homeDir });

  const envSessionDir = env[OMP_SESSION_DIR_ENV];
  if (envSessionDir?.trim()) {
    return resolveConfigPath(envSessionDir, { baseDir, homeDir });
  }

  const settingsSessionDir = await readConfiguredSessionDir({
    agentDir,
    cwd: options.cwd,
  });
  if (settingsSessionDir?.trim()) {
    return resolveConfigPath(settingsSessionDir, { baseDir, homeDir });
  }

  return resolveOmpDefaultSessionsDir(env, agentDir);
}

function resolveOmpDefaultSessionsDir(env: NodeJS.ProcessEnv, agentDir: string): string {
  const profile = resolveOmpProfile(env);
  const xdgDataHome = env.XDG_DATA_HOME;
  if (
    xdgDataHome &&
    (process.platform === "linux" || process.platform === "darwin") &&
    (profile || !env.PI_CODING_AGENT_DIR?.trim())
  ) {
    const xdgRoot = path.join(xdgDataHome, "omp", ...(profile ? ["profiles", profile] : []));
    if (existsSync(xdgRoot)) return path.join(xdgRoot, "sessions");
  }
  return path.join(agentDir, "sessions");
}

function resolveOmpAgentDir(input: { env: NodeJS.ProcessEnv; homeDir: string }): string {
  const env = input.env;
  const profile = resolveOmpProfile(env);
  if (!profile) {
    const configured = env.PI_CODING_AGENT_DIR;
    if (configured?.trim()) {
      return resolveConfigPath(configured, { baseDir: process.cwd(), homeDir: input.homeDir });
    }
  }
  const configRoot = path.join(input.homeDir, env.PI_CONFIG_DIR || OMP_CONFIG_DIR_NAME);
  const profileRoot = profile ? path.join(configRoot, "profiles", profile) : configRoot;
  return path.join(profileRoot, "agent");
}

async function readConfiguredSessionDir(input: {
  agentDir: string;
  cwd: string | undefined;
}): Promise<string | null> {
  const values = await Promise.all([
    readSessionDirFromSettings(path.join(input.agentDir, "settings.json")),
    input.cwd
      ? readSessionDirFromSettings(path.join(input.cwd, OMP_CONFIG_DIR_NAME, "settings.json"))
      : null,
  ]);
  return values[1] ?? values[0] ?? null;
}

async function readSessionDirFromSettings(settingsPath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(settingsPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const sessionDir = Reflect.get(parsed, "sessionDir");
    return typeof sessionDir === "string" && sessionDir.trim() ? sessionDir : null;
  } catch {
    return null;
  }
}

function resolveConfigPath(value: string, options: { baseDir: string; homeDir: string }): string {
  if (value === "~") {
    return options.homeDir;
  }
  if (value.startsWith("~/")) {
    return path.join(options.homeDir, value.slice(2));
  }
  return path.isAbsolute(value) ? value : path.resolve(options.baseDir, value);
}

async function walkJsonlFiles(root: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const files = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return await walkJsonlFiles(entryPath);
      }
      return entry.isFile() && entry.name.endsWith(".jsonl") ? [entryPath] : [];
    }),
  );
  return files.flat();
}

function sortRankedSessionFilesFallback(
  entries: readonly RankedSessionFile[],
  limit?: number,
): RankedSessionFile[] {
  const sorted = entries
    .slice()
    .sort((left, right) => right.mtime.getTime() - left.mtime.getTime());
  return limit === undefined ? sorted : sorted.slice(0, limit);
}

function siftDownRankedSessionHeap(
  heapTimes: Float64Array,
  heapIndices: Uint32Array,
  size: number,
  startPos: number,
  time: number,
  index: number,
): void {
  let pos = startPos;
  const half = size >>> 1;
  while (pos < half) {
    let child = (pos << 1) + 1;
    let childTime = heapTimes[child]!;
    let childIndex = heapIndices[child]!;
    const right = child + 1;
    if (right < size) {
      const rightTime = heapTimes[right]!;
      const rightIndex = heapIndices[right]!;
      if (rightTime < childTime || (rightTime === childTime && rightIndex > childIndex)) {
        child = right;
        childTime = rightTime;
        childIndex = rightIndex;
      }
    }
    if (time < childTime || (time === childTime && index > childIndex)) {
      break;
    }
    heapTimes[pos] = childTime;
    heapIndices[pos] = childIndex;
    pos = child;
  }
  heapTimes[pos] = time;
  heapIndices[pos] = index;
}

function selectTopOneRankedSessionFile(entries: readonly RankedSessionFile[]): RankedSessionFile[] {
  let bestIndex = 0;
  let bestTime = entries[0]!.mtime.getTime();
  if (Number.isNaN(bestTime)) {
    return sortRankedSessionFilesFallback(entries, 1);
  }
  for (let i = 1; i < entries.length; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (time <= bestTime) continue;
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, 1);
    }
    bestTime = time;
    bestIndex = i;
  }
  return [entries[bestIndex]!];
}

function selectTopKRankedSessionFilesHeap(
  entries: readonly RankedSessionFile[],
  k: number,
): RankedSessionFile[] {
  const heapTimes = new Float64Array(k);
  const heapIndices = new Uint32Array(k);
  for (let i = 0; i < k; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, k);
    }
    heapTimes[i] = time;
    heapIndices[i] = i;
  }
  for (let i = (k >>> 1) - 1; i >= 0; i -= 1) {
    siftDownRankedSessionHeap(heapTimes, heapIndices, k, i, heapTimes[i]!, heapIndices[i]!);
  }
  let rootTime = heapTimes[0]!;
  for (let i = k; i < entries.length; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (time <= rootTime) continue;
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, k);
    }
    siftDownRankedSessionHeap(heapTimes, heapIndices, k, 0, time, i);
    rootTime = heapTimes[0]!;
  }
  const result: RankedSessionFile[] = [];
  for (let pos = k - 1; pos > 0; pos -= 1) {
    result.push(entries[heapIndices[0]!]!);
    siftDownRankedSessionHeap(heapTimes, heapIndices, pos, 0, heapTimes[pos]!, heapIndices[pos]!);
  }
  result.push(entries[heapIndices[0]!]!);
  result.reverse();
  return result;
}

function selectTopKRankedSessionFilesFull(
  entries: readonly RankedSessionFile[],
  k: number,
): RankedSessionFile[] {
  const len = entries.length;
  const times = new Float64Array(len);
  const indices = new Uint32Array(len);
  for (let i = 0; i < len; i += 1) {
    const time = entries[i]!.mtime.getTime();
    if (Number.isNaN(time)) {
      return sortRankedSessionFilesFallback(entries, k);
    }
    times[i] = time;
    indices[i] = i;
  }
  indices.sort((left, right) => times[right]! - times[left]! || left - right);
  const result: RankedSessionFile[] = [];
  for (let i = 0; i < k; i += 1) {
    result.push(entries[indices[i]!]!);
  }
  return result;
}

export function selectTopRankedOmpSessionFiles(
  entries: readonly RankedSessionFile[],
  limit?: number,
): RankedSessionFile[] {
  const len = entries.length;
  if (len === 0) {
    return [];
  }
  let k: number;
  if (limit === undefined) {
    k = len;
  } else {
    const maxResults = Math.floor(limit);
    if (!(maxResults > 0)) {
      return [];
    }
    k = maxResults < len ? maxResults : len;
  }
  if (len === 1) {
    return [entries[0]!];
  }
  if (k === 1) {
    return selectTopOneRankedSessionFile(entries);
  }
  if (k < len && k <= len >>> 1) {
    return selectTopKRankedSessionFilesHeap(entries, k);
  }
  return selectTopKRankedSessionFilesFull(entries, k);
}

async function rankSessionFilesByMtime(
  files: string[],
  limit?: number,
): Promise<RankedSessionFile[]> {
  if (files.length === 0 || (limit !== undefined && !(Math.floor(limit) > 0))) {
    return [];
  }
  const ranked = await Promise.all(
    files.map(async (file) => {
      const mtime = await readFileMtime(file);
      return mtime ? { file, mtime } : null;
    }),
  );
  const valid: RankedSessionFile[] = [];
  for (const entry of ranked) {
    if (entry !== null) {
      valid.push(entry);
    }
  }
  return selectTopRankedOmpSessionFiles(valid, limit);
}

async function readOmpImportableSession(
  options: OmpSessionDescriptorReadOptions,
): Promise<ImportableProviderSession | null> {
  const descriptor = await readOmpSessionDescriptor(options);
  if (!descriptor) return null;

  return {
    providerHandleId: options.filePath,
    cwd: descriptor.cwd,
    title: descriptor.title,
    firstPromptPreview: normalizePromptPreview(descriptor.firstUserMessage),
    lastPromptPreview: normalizePromptPreview(
      descriptor.lastUserMessage ?? descriptor.firstUserMessage,
    ),
    lastActivityAt: descriptor.lastActivityAt,
  };
}

async function readOmpSessionDescriptor({
  filePath,
  reader = sessionFileReader,
  matchesCwd,
}: OmpSessionDescriptorReadOptions): Promise<OmpSessionDescriptor | null> {
  // OMP may emit title/session_info lines before the session header.
  const headChunk = await reader.readHead(filePath);
  if (!headChunk) return null;
  const header = parseSessionHeaderFromChunk(headChunk);
  if (!header) return null;
  // Workspace misses need only the header, even when the match is an older file.
  if (matchesCwd && !matchesCwd(header.cwd)) return null;

  const tail = await reader.readTail(filePath).catch(() => "");
  const tailInfo = parseSessionTail(tail);
  const headInfo = parseSessionHeadFromChunk(headChunk);
  const explicitTitle = tailInfo.title ?? headInfo.title;
  const title =
    explicitTitle ?? readReadableSessionTitleFromPath(filePath) ?? headInfo.firstUserMessage;
  const model = tailInfo.model ?? headInfo.model;
  const thinkingOptionId = tailInfo.thinkingOptionId ?? headInfo.thinkingOptionId;
  const lastActivityAt =
    tailInfo.lastActivityAt ?? (await readFileMtime(filePath)) ?? header.createdAt ?? new Date(0);

  return {
    cwd: header.cwd,
    explicitTitle,
    title,
    firstUserMessage: headInfo.firstUserMessage,
    lastUserMessage: tailInfo.lastUserMessage,
    lastActivityAt,
    model,
    thinkingOptionId,
  };
}

function toOmpImportSessionConfig(descriptor: OmpSessionDescriptor): OmpImportSessionConfig {
  return {
    ...(descriptor.explicitTitle ? { title: descriptor.explicitTitle } : {}),
    ...(descriptor.model ? { model: descriptor.model } : {}),
    ...(descriptor.thinkingOptionId ? { thinkingOptionId: descriptor.thinkingOptionId } : {}),
  };
}

async function readHeadChunk(filePath: string): Promise<string | null> {
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead <= 0) return null;
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function parseSessionHeaderFromChunk(chunk: string): OmpSessionHeader | null {
  for (const line of chunk.split(/\r?\n/u)) {
    const header = parseSessionHeader(line.trim());
    if (header) return header;
  }
  return null;
}

function parseSessionHeadFromChunk(chunk: string): OmpSessionHead {
  let title: string | null = null;
  let firstUserMessage: string | null = null;
  let model: string | null = null;
  let thinkingOptionId: string | null = null;
  let lineCount = 0;

  for (const rawLine of chunk.split(/\r?\n/u)) {
    lineCount += 1;
    const entry = parseJsonRecord(rawLine.trim());
    if (!entry) continue;

    if (entry.type === "session_info") {
      title = readNonEmptyString(entry.name) ?? title;
    }
    if (entry.type === "title") {
      title = readNonEmptyString(entry.title) ?? title;
    }

    model = extractModel(entry) ?? model;
    thinkingOptionId = extractThinkingOptionId(entry) ?? thinkingOptionId;

    if (!firstUserMessage && entry.type === "message" && isRecord(entry.message)) {
      if (entry.message.role === "user") {
        firstUserMessage = extractMessageText(entry.message.content);
      }
    }

    if (title && firstUserMessage && model && thinkingOptionId) {
      break;
    }
    if (lineCount >= FULL_SCAN_LINE_LIMIT && firstUserMessage) {
      break;
    }
  }

  return { title, firstUserMessage, model, thinkingOptionId };
}

async function readTail(filePath: string): Promise<string> {
  const fileStats = await stat(filePath);
  const start = Math.max(0, fileStats.size - TAIL_BYTES);
  const length = fileStats.size - start;
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readFileMtime(filePath: string): Promise<Date | null> {
  try {
    return (await stat(filePath)).mtime;
  } catch {
    return null;
  }
}

function parseSessionHeader(firstLine: string): OmpSessionHeader | null {
  const entry = parseJsonRecord(firstLine);
  if (!entry || entry.type !== "session") return null;
  const sessionId = typeof entry.id === "string" ? entry.id : null;
  const cwd = typeof entry.cwd === "string" ? entry.cwd : null;
  if (!sessionId || !cwd) return null;
  const createdAt = parseDate(entry.timestamp);
  return { sessionId, cwd, createdAt };
}

function parseSessionTail(tail: string): OmpSessionTail {
  const lines = tail.split(/\r?\n/u);
  let title: string | null = null;
  let lastActivityAt: Date | null = null;
  let fallbackTimestamp: Date | null = null;
  let lastUserMessage: string | null = null;
  let model: string | null = null;
  let thinkingOptionId: string | null = null;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entry = parseJsonRecord(lines[index].trim());
    if (!entry) continue;

    if (!title && entry.type === "session_info") {
      title = readNonEmptyString(entry.name);
    }
    if (!title && entry.type === "title") {
      title = readNonEmptyString(entry.title);
    }

    if (!model) {
      model = extractModel(entry);
    }

    if (!thinkingOptionId) {
      thinkingOptionId = extractThinkingOptionId(entry);
    }

    const entryTimestamp = parseDate(entry.timestamp);
    if (!fallbackTimestamp && entryTimestamp) {
      fallbackTimestamp = entryTimestamp;
    }

    if (entry.type !== "message") continue;

    if (!lastActivityAt && entryTimestamp) {
      lastActivityAt = entryTimestamp;
    }

    if (!lastUserMessage && isRecord(entry.message) && entry.message.role === "user") {
      lastUserMessage = extractMessageText(entry.message.content);
    }
  }

  return {
    title,
    lastActivityAt: lastActivityAt ?? fallbackTimestamp,
    lastUserMessage,
    model,
    thinkingOptionId,
  };
}

function extractModel(entry: Record<string, unknown>): string | null {
  if (entry.type === "model_change") {
    // Pi records provider + modelId; OMP records a combined model string.
    return buildModelId(entry.provider, entry.modelId) ?? readNonEmptyString(entry.model);
  }

  if (entry.type === "message" && isRecord(entry.message)) {
    return buildModelId(entry.message.provider, entry.message.model);
  }

  return null;
}

function extractThinkingOptionId(entry: Record<string, unknown>): string | null {
  return entry.type === "thinking_level_change" ? readNonEmptyString(entry.thinkingLevel) : null;
}

function buildModelId(provider: unknown, modelId: unknown): string | null {
  const providerName = readNonEmptyString(provider);
  const modelName = readNonEmptyString(modelId);
  if (!providerName || !modelName) {
    return null;
  }
  return `${providerName}/${modelName}`;
}

function parseJsonRecord(line: string): Record<string, unknown> | null {
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizePromptPreview(text: string | null): string | null {
  const normalized = text?.trim().replace(/\s+/g, " ") ?? "";
  if (!normalized) return null;
  return normalized.length > 160 ? normalized.slice(0, 160) : normalized;
}

function readReadableSessionTitleFromPath(filePath: string): string | null {
  const stem = path.basename(filePath, ".jsonl").trim();
  if (!stem) {
    return null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}[-:]\d{2}[-:]\d{2}/u.test(stem)) {
    return null;
  }
  if (/^[0-9a-f]{8,}$/iu.test(stem)) {
    return null;
  }
  return stem;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") {
    return content.trim() || null;
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n\n")
    .trim();
  return text || null;
}
