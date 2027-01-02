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
interface RankedSessionFile {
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

const MAX_POOLED_BUFFERS = 8;
const headBufferPool: Buffer[] = [];
const tailBufferPool: Buffer[] = [];
const EMPTY_BUFFER = Buffer.alloc(0);

const NEEDLE_SESSION = Buffer.from('"session"');
const NEEDLE_SESSION_INFO = Buffer.from('"session_info"');
const NEEDLE_TITLE = Buffer.from('"title"');
const NEEDLE_MODEL_CHANGE = Buffer.from('"model_change"');
const NEEDLE_THINKING_LEVEL_CHANGE = Buffer.from('"thinking_level_change"');
const NEEDLE_PROVIDER = Buffer.from('"provider"');
const NEEDLE_TIMESTAMP = Buffer.from('"timestamp"');
const NEEDLE_KEY_ROLE = Buffer.from('"role"');
const NEEDLE_VAL_USER = Buffer.from('"user"');
const NEEDLE_MESSAGE = Buffer.from('"message"');

function acquireBuffer(pool: Buffer[], size: number): Buffer {
  return pool.pop() ?? Buffer.allocUnsafe(size);
}

function releaseBuffer(pool: Buffer[], buffer: Buffer): void {
  if (pool.length < MAX_POOLED_BUFFERS) {
    pool.push(buffer);
  }
}

function isAsciiWhitespace(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0d ||
    byte === 0x0a ||
    byte === 0x0b ||
    byte === 0x0c
  );
}

function hasJsonStringField(lineBuf: Buffer, keyNeedle: Buffer, valueNeedle: Buffer): boolean {
  const len = lineBuf.length;
  const keyLen = keyNeedle.length;
  const valLen = valueNeedle.length;
  let pos = 0;
  while (pos < len) {
    const idx = lineBuf.indexOf(keyNeedle, pos);
    if (idx === -1) return false;
    let cursor = idx + keyLen;
    while (cursor < len && isAsciiWhitespace(lineBuf[cursor]!)) {
      cursor += 1;
    }
    if (cursor < len && lineBuf[cursor] === 0x3a /* : */) {
      cursor += 1;
      while (cursor < len && isAsciiWhitespace(lineBuf[cursor]!)) {
        cursor += 1;
      }
      if (
        cursor + valLen <= len &&
        lineBuf.compare(valueNeedle, 0, valLen, cursor, cursor + valLen) === 0
      ) {
        return true;
      }
    }
    pos = idx + keyLen;
  }
  return false;
}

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
  const ranked = await rankSessionFilesByMtime(files);
  const candidateLimit = Math.min(
    options.scanLimit ?? Math.max(limit * IMPORT_CANDIDATE_OVERSCAN, IMPORT_CANDIDATE_MIN),
    500,
  );
  const candidates =
    options.scanLimit === undefined && matchesCwd ? ranked : ranked.slice(0, candidateLimit);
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
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return false;
  const headBuf = acquireBuffer(headBufferPool, HEAD_BYTES);
  try {
    const { bytesRead } = await handle.read(headBuf, 0, HEAD_BYTES, 0);
    if (bytesRead <= 0) return false;
    return parseSessionHeaderFromBuffer(headBuf.subarray(0, bytesRead))?.sessionId === sessionId;
  } finally {
    releaseBuffer(headBufferPool, headBuf);
    await handle.close().catch(() => undefined);
  }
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

async function rankSessionFilesByMtime(files: string[]): Promise<RankedSessionFile[]> {
  const ranked = await Promise.all(
    files.map(async (file) => {
      const mtime = await readFileMtime(file);
      return mtime ? { file, mtime } : null;
    }),
  );
  return ranked
    .filter((entry): entry is RankedSessionFile => entry !== null)
    .sort((left, right) => right.mtime.getTime() - left.mtime.getTime());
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
  reader,
  matchesCwd,
}: OmpSessionDescriptorReadOptions): Promise<OmpSessionDescriptor | null> {
  if (reader) {
    return readOmpSessionDescriptorWithReader(filePath, reader, matchesCwd);
  }
  return readOmpSessionDescriptorFromFile(filePath, matchesCwd);
}

async function readOmpSessionDescriptorWithReader(
  filePath: string,
  reader: OmpSessionFileReader,
  matchesCwd?: ((cwd: string) => boolean) | null,
): Promise<OmpSessionDescriptor | null> {
  // OMP may emit title/session_info lines before the session header.
  const headChunk = await reader.readHead(filePath);
  if (!headChunk) return null;
  const headBuf = Buffer.from(headChunk, "utf8");
  const header = parseSessionHeaderFromBuffer(headBuf);
  if (!header) return null;
  // Workspace misses need only the header, even when the match is an older file.
  if (matchesCwd && !matchesCwd(header.cwd)) return null;

  const tail = await reader.readTail(filePath).catch(() => "");
  const tailInfo = parseSessionTailFromBuffer(tail ? Buffer.from(tail, "utf8") : EMPTY_BUFFER);
  const headInfo =
    tailInfo.title && tailInfo.model && tailInfo.thinkingOptionId
      ? {
          title: null,
          firstUserMessage: parseFirstUserMessageFromBuffer(headBuf),
          model: null,
          thinkingOptionId: null,
        }
      : parseSessionHeadFromBuffer(headBuf);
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

function extractJsonObjectLine(buf: Buffer, rawStart: number, rawEnd: number): Buffer | null {
  let start = rawStart;
  let end = rawEnd;
  while (start < end && isAsciiWhitespace(buf[start]!)) start += 1;
  while (end > start && isAsciiWhitespace(buf[end - 1]!)) end -= 1;
  if (start >= end) return null;
  const first = buf[start]!;
  const last = buf[end - 1]!;
  if ((first < 0x80 && first !== 0x7b) || (last < 0x80 && last !== 0x7d)) {
    return null;
  }
  return buf.subarray(start, end);
}

function resolveOmpHeadInfo(
  headSlice: Buffer,
  tailInfo: OmpSessionTail,
  wholeFileInHead: boolean,
): OmpSessionHead {
  if (wholeFileInHead) {
    return {
      title: null,
      firstUserMessage: tailInfo.lastUserMessage
        ? parseFirstUserMessageFromBuffer(headSlice)
        : null,
      model: null,
      thinkingOptionId: null,
    };
  }
  if (tailInfo.title && tailInfo.model && tailInfo.thinkingOptionId) {
    return {
      title: null,
      firstUserMessage: parseFirstUserMessageFromBuffer(headSlice),
      model: null,
      thinkingOptionId: null,
    };
  }
  return parseSessionHeadFromBuffer(headSlice);
}

async function readTailSliceFromHandle(
  handle: Awaited<ReturnType<typeof open>>,
  fileSize: number,
  tailBuf: Buffer,
): Promise<Buffer> {
  const tailStart = Math.max(0, fileSize - TAIL_BYTES);
  const tailLength = fileSize - tailStart;
  const tailRead = await handle.read(tailBuf, 0, tailLength, tailStart).catch(() => null);
  return tailRead && tailRead.bytesRead > 0
    ? tailBuf.subarray(0, tailRead.bytesRead)
    : EMPTY_BUFFER;
}

async function resolveLastActivityAt(
  tailLastActivityAt: Date | null,
  fileStats: Awaited<ReturnType<Awaited<ReturnType<typeof open>>["stat"]>> | null,
  handle: Awaited<ReturnType<typeof open>>,
  createdAt: Date | null,
): Promise<Date> {
  if (tailLastActivityAt) return tailLastActivityAt;
  const stats = fileStats ?? (await handle.stat().catch(() => null));
  return stats?.mtime ?? createdAt ?? new Date(0);
}

async function readOmpSessionDescriptorFromFile(
  filePath: string,
  matchesCwd?: ((cwd: string) => boolean) | null,
): Promise<OmpSessionDescriptor | null> {
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return null;

  const headBuf = acquireBuffer(headBufferPool, HEAD_BYTES);
  let tailBuf: Buffer | null = null;
  try {
    const headRead = await handle.read(headBuf, 0, HEAD_BYTES, 0);
    if (headRead.bytesRead <= 0) return null;
    const headSlice = headBuf.subarray(0, headRead.bytesRead);

    // OMP may emit title/session_info lines before the session header.
    const header = parseSessionHeaderFromBuffer(headSlice);
    if (!header) return null;
    // Workspace misses need only the header, even when the match is an older file.
    if (matchesCwd && !matchesCwd(header.cwd)) return null;

    let fileStats: Awaited<ReturnType<typeof handle.stat>> | null = null;
    let wholeFileInHead = headRead.bytesRead < HEAD_BYTES;
    let tailSlice = headSlice;

    if (!wholeFileInHead) {
      fileStats = await handle.stat().catch(() => null);
      if (fileStats && fileStats.size <= HEAD_BYTES && headRead.bytesRead === fileStats.size) {
        wholeFileInHead = true;
      } else if (fileStats) {
        tailBuf = acquireBuffer(tailBufferPool, TAIL_BYTES);
        tailSlice = await readTailSliceFromHandle(handle, fileStats.size, tailBuf);
      } else {
        tailSlice = EMPTY_BUFFER;
      }
    }

    const tailInfo = parseSessionTailFromBuffer(tailSlice);
    const headInfo = resolveOmpHeadInfo(headSlice, tailInfo, wholeFileInHead);
    const lastActivityAt = await resolveLastActivityAt(
      tailInfo.lastActivityAt,
      fileStats,
      handle,
      header.createdAt,
    );

    const explicitTitle = tailInfo.title ?? headInfo.title;
    return {
      cwd: header.cwd,
      title:
        explicitTitle ?? readReadableSessionTitleFromPath(filePath) ?? headInfo.firstUserMessage,
      explicitTitle,
      firstUserMessage: headInfo.firstUserMessage,
      lastUserMessage: tailInfo.lastUserMessage,
      lastActivityAt,
      model: tailInfo.model ?? headInfo.model,
      thinkingOptionId: tailInfo.thinkingOptionId ?? headInfo.thinkingOptionId,
    };
  } finally {
    releaseBuffer(headBufferPool, headBuf);
    if (tailBuf) {
      releaseBuffer(tailBufferPool, tailBuf);
    }
    await handle.close().catch(() => undefined);
  }
}

function toOmpImportSessionConfig(descriptor: OmpSessionDescriptor): OmpImportSessionConfig {
  return {
    ...(descriptor.explicitTitle ? { title: descriptor.explicitTitle } : {}),
    ...(descriptor.model ? { model: descriptor.model } : {}),
    ...(descriptor.thinkingOptionId ? { thinkingOptionId: descriptor.thinkingOptionId } : {}),
  };
}

function parseSessionHeaderFromBuffer(head: Buffer): OmpSessionHeader | null {
  let lineStart = 0;
  const len = head.length;
  while (lineStart < len) {
    const nl = head.indexOf(0x0a, lineStart);
    const end = nl === -1 ? len : nl;
    const lineBuf = extractJsonObjectLine(head, lineStart, end);
    lineStart = nl === -1 ? len : nl + 1;
    if (!lineBuf || !lineBuf.includes(NEEDLE_SESSION)) continue;

    const header = parseSessionHeader(lineBuf.toString("utf8").trim());
    if (header) return header;
  }
  return null;
}

function parseFirstUserMessageFromBuffer(head: Buffer): string | null {
  let lineStart = 0;
  const len = head.length;
  while (lineStart < len) {
    const nl = head.indexOf(0x0a, lineStart);
    const end = nl === -1 ? len : nl;
    const lineBuf = extractJsonObjectLine(head, lineStart, end);
    lineStart = nl === -1 ? len : nl + 1;
    if (!lineBuf) continue;
    if (
      !lineBuf.includes(NEEDLE_VAL_USER) ||
      !hasJsonStringField(lineBuf, NEEDLE_KEY_ROLE, NEEDLE_VAL_USER)
    ) {
      continue;
    }

    const entry = parseJsonRecord(lineBuf.toString("utf8").trim());
    if (
      entry &&
      entry.type === "message" &&
      isRecord(entry.message) &&
      entry.message.role === "user"
    ) {
      const text = extractMessageText(entry.message.content);
      if (text) return text;
    }
  }
  return null;
}

function mightMatchHeadLine(lineBuf: Buffer, needFirstUserMessage: boolean): boolean {
  return (
    lineBuf.includes(NEEDLE_SESSION_INFO) ||
    lineBuf.includes(NEEDLE_TITLE) ||
    lineBuf.includes(NEEDLE_MODEL_CHANGE) ||
    lineBuf.includes(NEEDLE_THINKING_LEVEL_CHANGE) ||
    lineBuf.includes(NEEDLE_PROVIDER) ||
    (needFirstUserMessage &&
      lineBuf.includes(NEEDLE_VAL_USER) &&
      hasJsonStringField(lineBuf, NEEDLE_KEY_ROLE, NEEDLE_VAL_USER))
  );
}

function applyHeadEntry(state: OmpSessionHead, entry: Record<string, unknown>): boolean {
  if (entry.type === "session_info") {
    state.title = readNonEmptyString(entry.name) ?? state.title;
  }
  if (entry.type === "title") {
    state.title = readNonEmptyString(entry.title) ?? state.title;
  }

  state.model = extractModel(entry) ?? state.model;
  state.thinkingOptionId = extractThinkingOptionId(entry) ?? state.thinkingOptionId;

  if (
    !state.firstUserMessage &&
    entry.type === "message" &&
    isRecord(entry.message) &&
    entry.message.role === "user"
  ) {
    state.firstUserMessage = extractMessageText(entry.message.content);
  }

  return Boolean(state.title && state.firstUserMessage && state.model && state.thinkingOptionId);
}

function parseSessionHeadFromBuffer(head: Buffer): OmpSessionHead {
  const state: OmpSessionHead = {
    title: null,
    firstUserMessage: null,
    model: null,
    thinkingOptionId: null,
  };
  let lineCount = 0;
  let lineStart = 0;
  const len = head.length;

  while (lineStart < len) {
    const nl = head.indexOf(0x0a, lineStart);
    const end = nl === -1 ? len : nl;
    const lineBuf = extractJsonObjectLine(head, lineStart, end);
    lineStart = nl === -1 ? len : nl + 1;
    lineCount += 1;
    if (!lineBuf) continue;

    if (mightMatchHeadLine(lineBuf, !state.firstUserMessage)) {
      const entry = parseJsonRecord(lineBuf.toString("utf8").trim());
      if (!entry) continue;
      if (applyHeadEntry(state, entry)) break;
    }

    if (lineCount >= FULL_SCAN_LINE_LIMIT && state.firstUserMessage) {
      break;
    }
  }

  return state;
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

interface OmpTailScanState extends OmpSessionTail {
  fallbackTimestamp: Date | null;
}

function mightMatchTailLine(lineBuf: Buffer, state: OmpTailScanState): boolean {
  if (!state.title && (lineBuf.includes(NEEDLE_SESSION_INFO) || lineBuf.includes(NEEDLE_TITLE))) {
    return true;
  }
  if (!state.thinkingOptionId && lineBuf.includes(NEEDLE_THINKING_LEVEL_CHANGE)) return true;
  if (
    !state.model &&
    (lineBuf.includes(NEEDLE_MODEL_CHANGE) || lineBuf.includes(NEEDLE_PROVIDER))
  ) {
    return true;
  }
  if (
    !state.lastActivityAt &&
    lineBuf.includes(NEEDLE_TIMESTAMP) &&
    (!state.fallbackTimestamp || lineBuf.includes(NEEDLE_MESSAGE))
  ) {
    return true;
  }
  return (
    !state.lastUserMessage &&
    lineBuf.includes(NEEDLE_VAL_USER) &&
    hasJsonStringField(lineBuf, NEEDLE_KEY_ROLE, NEEDLE_VAL_USER)
  );
}

function applyTailEntry(state: OmpTailScanState, entry: Record<string, unknown>): boolean {
  if (!state.title && entry.type === "session_info") {
    state.title = readNonEmptyString(entry.name);
  }
  if (!state.title && entry.type === "title") {
    state.title = readNonEmptyString(entry.title);
  }
  if (!state.model) {
    state.model = extractModel(entry);
  }
  if (!state.thinkingOptionId) {
    state.thinkingOptionId = extractThinkingOptionId(entry);
  }

  const entryTimestamp = !state.lastActivityAt ? parseDate(entry.timestamp) : null;
  if (!state.fallbackTimestamp && entryTimestamp) {
    state.fallbackTimestamp = entryTimestamp;
  }

  if (entry.type === "message") {
    if (!state.lastActivityAt && entryTimestamp) {
      state.lastActivityAt = entryTimestamp;
    }
    if (!state.lastUserMessage && isRecord(entry.message) && entry.message.role === "user") {
      state.lastUserMessage = extractMessageText(entry.message.content);
    }
  }

  return Boolean(
    state.title &&
    state.lastActivityAt &&
    state.lastUserMessage &&
    state.model &&
    state.thinkingOptionId,
  );
}

function parseSessionTailFromBuffer(tail: Buffer): OmpSessionTail {
  const state: OmpTailScanState = {
    title: null,
    lastActivityAt: null,
    fallbackTimestamp: null,
    lastUserMessage: null,
    model: null,
    thinkingOptionId: null,
  };

  let lineEnd = tail.length;
  while (lineEnd > 0) {
    const nl = tail.lastIndexOf(0x0a, lineEnd - 1);
    const lineBuf = extractJsonObjectLine(tail, nl === -1 ? 0 : nl + 1, lineEnd);
    lineEnd = nl;

    if (lineBuf && mightMatchTailLine(lineBuf, state)) {
      const entry = parseJsonRecord(lineBuf.toString("utf8").trim());
      if (entry && applyTailEntry(state, entry)) {
        break;
      }
    }

    if (nl === -1) break;
  }

  return {
    title: state.title,
    lastActivityAt: state.lastActivityAt ?? state.fallbackTimestamp,
    lastUserMessage: state.lastUserMessage,
    model: state.model,
    thinkingOptionId: state.thinkingOptionId,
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
