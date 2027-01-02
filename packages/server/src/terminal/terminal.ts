import { createTerminalId } from "@getpaseo/protocol/terminal-id";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createExternalProcessEnv } from "../server/paseo-env.js";
import {
  resolveExternalProcessPath,
  resolvePaseoCliBinDir,
  resolvePaseoCliExecutablePath,
} from "./paseo-cli-path.js";
import { writePrivateFileAtomicSync } from "../server/private-files.js";
import {
  createHeadlessTerminalEmulator,
  type TerminalCommandFinishedInfo,
} from "./headless-terminal.js";
import {
  type CaptureTerminalLinesOptions,
  type CaptureTerminalLinesResult,
} from "./terminal-capture.js";
import type { TerminalReplayOptions, TerminalReplayMetadata } from "./terminal-replay.js";
import type { TerminalDefaultColors } from "@getpaseo/protocol/messages";
import { TerminalActivityTracker } from "./activity/terminal-activity-tracker.js";
import { resolveDefaultTerminalShell } from "./default-terminal-shell.js";
import type { TerminalActivity, TerminalActivityState } from "@getpaseo/protocol/terminal-activity";
import { resolveTerminalPalette } from "./terminal-palette.js";
import type { Pty, PtyBackend, PtyExit } from "./pty/index.js";
import { resolveTerminalCommand, TerminalCommandNotFoundError } from "./terminal-command.js";

const TERMINAL_TITLE_DEBOUNCE_MS = 150;
const TERMINAL_EXIT_OUTPUT_LINE_LIMIT = 12;
const TERMINAL_EXIT_OUTPUT_CHAR_LIMIT = 16000;
const PTY_START_WAIT_MS = 5000;

export { TerminalCommandNotFoundError };
export type { TerminalCommandFinishedInfo };

export interface TerminalExitInfo {
  exitCode: number | null;
  signal: number | null;
  lastOutputLines: string[];
}

export type ClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; rows: number; cols: number }
  | { type: "mouse"; row: number; col: number; button: number; action: "down" | "up" | "move" }
  | { type: "palette"; defaultColors: TerminalDefaultColors };

export type ServerMessage =
  | { type: "output"; data: string; revision?: number }
  | { type: "snapshotReady"; revision?: number; replayPreamble?: string }
  | { type: "titleChange"; title?: string };

export interface TerminalActivityTransition {
  activity: TerminalActivity | null;
  previous: TerminalActivity | null;
}

export interface TerminalSession {
  /** Absent on terminal workers started before creation timestamps were tracked. */
  createdAt?: string;
  id: string;
  name: string;
  cwd: string;
  workspaceId: string;
  send(msg: ClientMessage): void;
  subscribe(listener: (msg: ServerMessage) => void): () => void;
  onExit(listener: (info: TerminalExitInfo) => void): () => void;
  onCommandFinished(listener: (info: TerminalCommandFinishedInfo) => void): () => void;
  onTitleChange(listener: (title?: string) => void): () => void;
  onActivityChange(listener: (transition: TerminalActivityTransition) => void): () => void;
  getSize(): { rows: number; cols: number };
  getDefaultColors?(): TerminalDefaultColors | undefined;
  hasOutput(): boolean;
  getReplayPreamble(): string;
  getTitle(): string | undefined;
  getActivity(): TerminalActivity | null;
  setActivity(state: TerminalActivityState): void;
  clearActivityAttention(): boolean;
  getExitInfo(): TerminalExitInfo | null;
  kill(): void;
  killAndWait(options?: { gracefulTimeoutMs?: number; forceTimeoutMs?: number }): Promise<void>;
}

/** A session that owns its PTY in this process, so it knows the program's pid. */
export interface LocalTerminalSession extends TerminalSession {
  setTitle(title: string): void;
  /** Positive OS pid of the terminal's program, or null until it starts. Never 0. */
  readonly pid: number | null;
  /** True once kill() or killAndWait() has been requested, or the session has exited. */
  readonly isClosing: boolean;
  /**
   * Resolves once startup settles: the terminal's program has started with a positive pid,
   * exited, or startup monitoring reached its bounded cutoff (leaving `pid` as `null`).
   */
  readonly started: Promise<void>;
  serializeReplay(options?: TerminalReplayOptions): {
    metadata: TerminalReplayMetadata;
    data: Uint8Array;
  };
  captureLines(options?: CaptureTerminalLinesOptions): CaptureTerminalLinesResult;
}

export interface CreateTerminalOptions {
  ptyBackend: PtyBackend;
  id?: string;
  cwd: string;
  workspaceId: string;
  defaultColors?: TerminalDefaultColors;
  shell?: string;
  env?: Record<string, string>;
  rows?: number;
  cols?: number;
  name?: string;
  title?: string;
  command?: string;
  args?: string[];
  // Environment the terminal starts from instead of this process's own. A detached terminal
  // worker outlives the daemon that launched it, so each create carries the controlling
  // daemon's environment and its resolved Paseo CLI path.
  baseEnv?: Record<string, string>;
  paseoCliPath?: string | null;
}

function toTerminalActivity(snapshot: {
  state: TerminalActivityState | null;
  attentionReason?: TerminalActivity["attentionReason"];
  changedAt: number;
}): TerminalActivity | null {
  if (!snapshot.state) {
    return null;
  }
  return {
    state: snapshot.state,
    ...(snapshot.attentionReason ? { attentionReason: snapshot.attentionReason } : {}),
    changedAt: snapshot.changedAt,
  };
}

function resolveInitialTitleMode(presetTitle: string | undefined): "auto" | "manual" {
  return presetTitle?.trim() ? "manual" : "auto";
}

// A standalone Ctrl-C or Escape clears a working state when the agent emits no completion status
// on interrupt. The exact match leaves out escape sequences and pasted text.
function isTerminalActivityInterruptInput(data: string): boolean {
  return data === "\x03" || data === "\x1b";
}

interface BuildTerminalEnvironmentInput {
  shell: string;
  env: Record<string, string>;
  baseEnv?: Record<string, string>;
  zshShellIntegrationDir?: string;
  paseoCliBinDir?: string | null;
}

async function waitForStartedWithBudget(started: Promise<void>, budgetMs: number): Promise<void> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      started,
      new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, budgetMs);
      }),
    ]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

export { resolvePaseoCliBinDir, resolvePaseoCliExecutablePath };

export function resolveZshShellIntegrationDir(): string {
  return fileURLToPath(new URL("./shell-integration/zsh", import.meta.url));
}

function resolveZshShellIntegrationRuntimeDir(): string {
  let username = "unknown";
  try {
    username = userInfo().username || username;
  } catch {
    // keep fallback
  }
  return join(tmpdir(), `${username}-paseo-zsh-${process.pid}`);
}

function prepareZshShellIntegrationRuntimeDir(sourceDir = resolveZshShellIntegrationDir()): string {
  const readableSourceDir = resolveExternalProcessPath(sourceDir);
  const runtimeDir = resolveZshShellIntegrationRuntimeDir();
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  chmodSync(runtimeDir, 0o700);
  writePrivateFileAtomicSync(
    join(runtimeDir, ".zshenv"),
    readFileSync(join(readableSourceDir, ".zshenv")),
  );
  writePrivateFileAtomicSync(
    join(runtimeDir, "paseo-integration.zsh"),
    readFileSync(join(readableSourceDir, "paseo-integration.zsh")),
  );
  return runtimeDir;
}

function stripInheritedEnvKeys(
  env: Record<string, string | undefined>,
  blockedKeys: readonly string[],
): Record<string, string | undefined> {
  const blockedLowerCaseKeys = new Set(blockedKeys.map((key) => key.toLowerCase()));
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!blockedLowerCaseKeys.has(key.toLowerCase())) {
      result[key] = value;
    }
  }
  return result;
}

// A daemon started from a non-interactive service or another terminal may inherit NO_COLOR or
// COLORFGBG, neither of which reflects the active Paseo client unless explicitly passed in
// input.env.
const STRIPPED_INHERITED_TERMINAL_ENV_KEYS = ["NO_COLOR", "COLORFGBG"] as const;

export function buildTerminalEnvironment(
  input: BuildTerminalEnvironmentInput,
): Record<string, string> {
  const inheritedEnv = stripInheritedEnvKeys(
    input.baseEnv ?? process.env,
    STRIPPED_INHERITED_TERMINAL_ENV_KEYS,
  );
  const hasExplicitColorTerm = [input.env, inheritedEnv].some((env) =>
    Object.keys(env).some((key) => key.toLowerCase() === "colorterm" && env[key] !== undefined),
  );
  const terminalOverrides: Record<string, string> = {
    TERM: "xterm-256color",
    TERM_PROGRAM: "paseo",
    ...(hasExplicitColorTerm ? {} : { COLORTERM: "truecolor" }),
  };
  const baseEnv: Record<string, string> = createExternalProcessEnv(
    inheritedEnv,
    input.env,
    terminalOverrides,
  );
  const envWithPaseoCli = prependPaseoCliToPath(
    baseEnv,
    input.paseoCliBinDir === undefined ? resolvePaseoCliBinDir() : input.paseoCliBinDir,
  );

  if (basename(input.shell) !== "zsh") {
    return envWithPaseoCli;
  }

  const originalZdotdir = envWithPaseoCli.ZDOTDIR ?? "";
  return {
    ...envWithPaseoCli,
    PASEO_ZSH_ZDOTDIR: originalZdotdir,
    ZDOTDIR: prepareZshShellIntegrationRuntimeDir(input.zshShellIntegrationDir),
  };
}

// The environment and CLI path a terminal starts from: the caller's when it sends them (the
// daemon controlling a detached worker does), this process's otherwise.
function resolveTerminalEnvironmentSource(
  input: Pick<CreateTerminalOptions, "baseEnv" | "paseoCliPath">,
): Pick<BuildTerminalEnvironmentInput, "baseEnv" | "paseoCliBinDir"> {
  const source: Pick<BuildTerminalEnvironmentInput, "baseEnv" | "paseoCliBinDir"> = {};
  if (input.baseEnv) source.baseEnv = input.baseEnv;
  if (input.paseoCliPath !== undefined) {
    source.paseoCliBinDir = input.paseoCliPath ? dirname(input.paseoCliPath) : null;
  }
  return source;
}

function prependPaseoCliToPath(
  env: Record<string, string>,
  cliBinDir: string | null,
): Record<string, string> {
  if (!cliBinDir) {
    return env;
  }

  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey] ?? "";
  return {
    ...env,
    [pathKey]: prependPathEntry(currentPath, cliBinDir),
  };
}

function getPathEnvKey(env: Record<string, string>): string {
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

function prependPathEntry(currentPath: string, entry: string): string {
  const entries = currentPath.split(delimiter).filter((value) => value && value !== entry);
  return [entry, ...entries].join(delimiter);
}

function normalizeProcessToken(token: string): string {
  if (token.length === 0) {
    return token;
  }

  let quote: "'" | '"' | "";
  if (token.startsWith('"') && token.endsWith('"')) {
    quote = '"';
  } else if (token.startsWith("'") && token.endsWith("'")) {
    quote = "'";
  } else {
    quote = "";
  }
  const rawToken = quote ? token.slice(1, -1) : token;
  if (rawToken.length === 0) {
    return token;
  }

  const assignmentMatch = rawToken.match(/^([A-Za-z_][A-Za-z0-9_]*=)(.+)$/);
  const prefix = assignmentMatch ? assignmentMatch[1] : "";
  const value = assignmentMatch ? assignmentMatch[2] : rawToken;
  if (!value.includes("/")) {
    return token;
  }

  const normalized = `${prefix}${basename(value)}`;
  return quote ? `${quote}${normalized}${quote}` : normalized;
}

export function normalizeProcessTitle(processTitle: string): string | undefined {
  const trimmed = processTitle.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0) {
    return undefined;
  }

  const normalized = trimmed
    .split(" ")
    .map((token) => normalizeProcessToken(token))
    .join(" ")
    .trim();
  return normalized.length > 0 ? normalized : undefined;
}

const PROCESS_INTERPRETERS = new Set([
  "bash",
  "bun",
  "deno",
  "node",
  "nodejs",
  "python",
  "python3",
  "ruby",
  "sh",
  "tsx",
  "zsh",
]);

const PACKAGE_MANAGER_SCRIPT_NAMES = new Map<string, string>([
  ["bun.js", "bun"],
  ["npm-cli.js", "npm"],
  ["npx-cli.js", "npx"],
  ["pnpm.cjs", "pnpm"],
  ["pnpm.js", "pnpm"],
  ["yarn.cjs", "yarn"],
  ["yarn.js", "yarn"],
]);

export function humanizeProcessTitle(processTitle: string): string | undefined {
  const normalized = normalizeProcessTitle(processTitle);
  if (!normalized) {
    return undefined;
  }

  const tokens = normalized.split(" ").filter(Boolean);
  if (tokens.length === 0) {
    return undefined;
  }

  while (tokens[0] === "env") {
    tokens.shift();
    while (tokens[0] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens.shift();
    }
  }

  if (tokens.length === 0) {
    return normalized;
  }

  const first = tokens[0];
  const second = tokens[1];
  if (PROCESS_INTERPRETERS.has(first) && second) {
    const packageManager = PACKAGE_MANAGER_SCRIPT_NAMES.get(second);
    if (packageManager) {
      return [packageManager, ...tokens.slice(2)].join(" ").trim() || packageManager;
    }

    if (!second.startsWith("-")) {
      return [second, ...tokens.slice(2)].join(" ").trim();
    }
  }

  return normalized;
}

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_SEQUENCE_PATTERN = new RegExp(
  `${ESC}(?:[@-Z\\\\-_]|\\[[0-?]*[ -/]*[@-~]|\\].*?(?:${BEL}|${ESC}\\\\))`,
  "g",
);

function stripAnsiSequences(input: string): string {
  return input.replace(ANSI_SEQUENCE_PATTERN, "");
}

export interface ExitOutputLinesInput {
  /** The emulator's last `limit` lines; it can throw when its engine trapped and was reset. */
  readEmulatorLines: (limit: number) => string[];
  recentOutput: string;
  limit: number;
}

/**
 * The last lines a terminal printed, for its exit event. The emulator's screen is preferred;
 * when it is empty or fails, the raw recent output stands in so the exit is still published.
 */
export function exitOutputLines(input: ExitOutputLinesInput): string[] {
  try {
    const lines = input.readEmulatorLines(input.limit);
    if (lines.length > 0) {
      return lines;
    }
  } catch {
    // The engine trapped while reading; it has already been rebuilt empty.
  }
  return extractLastOutputLinesFromText(input.recentOutput, input.limit);
}

function normalizeOutputLine(rawLine: string): string {
  const stripped = rawLine.includes(ESC) ? stripAnsiSequences(rawLine) : rawLine;
  return stripped.trimEnd();
}

interface ReverseTextCursor {
  end: number;
  crIdx: number;
  hasMore: boolean;
}

function readPreviousRawLine(text: string, cursor: ReverseTextCursor): string {
  const { end } = cursor;
  const nlIdx = end > 0 ? text.lastIndexOf("\n", end - 1) : -1;
  if (cursor.crIdx >= end) {
    cursor.crIdx = end > 0 ? text.lastIndexOf("\r", end - 1) : -1;
  }

  const sepIdx = nlIdx > cursor.crIdx ? nlIdx : cursor.crIdx;
  const rawLine = text.slice(sepIdx + 1, end);

  if (sepIdx === -1) {
    cursor.hasMore = false;
  } else if (sepIdx === nlIdx && nlIdx > 0 && text.charCodeAt(nlIdx - 1) === 0x0d) {
    cursor.end = nlIdx - 1;
  } else {
    cursor.end = sepIdx;
  }
  return rawLine;
}

function hasEarlierNonBlankTextLine(text: string, cursor: ReverseTextCursor): boolean {
  while (cursor.hasMore) {
    if (normalizeOutputLine(readPreviousRawLine(text, cursor)).trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function extractLastOutputLinesFromText(text: string, limit: number): string[] {
  if (limit <= 0 || text.length === 0) {
    return [];
  }

  const collected: string[] = [];
  const cursor: ReverseTextCursor = {
    end: text.length,
    crIdx: text.lastIndexOf("\r"),
    hasMore: true,
  };

  while (cursor.hasMore) {
    const line = normalizeOutputLine(readPreviousRawLine(text, cursor));
    if (collected.length === 0 && line.trim().length === 0) {
      continue;
    }

    collected.push(line);
    if (collected.length === limit) {
      break;
    }
  }

  if (collected.length === 0) {
    return collected;
  }

  // If the oldest collected line is blank, keep it only when an earlier
  // non-blank line exists in the text (matching leading-blank stripping).
  if (
    collected[collected.length - 1]!.trim().length === 0 &&
    !hasEarlierNonBlankTextLine(text, cursor)
  ) {
    while (collected.length > 0 && collected[collected.length - 1]!.trim().length === 0) {
      collected.pop();
    }
  }

  collected.reverse();
  return collected;
}

async function prepareTerminalLaunch(input: {
  id: string;
  workspaceId: string;
  cwd: string;
  shell: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  baseEnv?: Record<string, string>;
  paseoCliPath?: string | null;
}): Promise<{
  terminalEnv: Record<string, string>;
  spawnCommand: string;
  spawnArgs: string[];
}> {
  const terminalEnv = buildTerminalEnvironment({
    shell: input.command ?? input.shell,
    env: {
      ...input.env,
      PASEO_TERMINAL_ID: input.id,
      PASEO_WORKSPACE_ID: input.workspaceId,
    },
    ...resolveTerminalEnvironmentSource({
      baseEnv: input.baseEnv,
      paseoCliPath: input.paseoCliPath,
    }),
  });
  const spawnCommand = input.command
    ? await resolveTerminalCommand({ command: input.command, cwd: input.cwd, env: terminalEnv })
    : input.shell;
  const spawnArgs = input.command ? input.args : [];
  return { terminalEnv, spawnCommand, spawnArgs };
}

export async function createTerminal(
  options: CreateTerminalOptions,
): Promise<LocalTerminalSession> {
  const {
    ptyBackend,
    cwd,
    workspaceId,
    defaultColors,
    shell,
    env = {},
    rows = 24,
    cols = 80,
    name = "Terminal",
    title: presetTitle,
    command,
    args = [],
    baseEnv,
    paseoCliPath,
  } = options;
  const resolvedShell = shell ?? resolveDefaultTerminalShell({ env: baseEnv });

  const id = options.id ?? createTerminalId();
  const initialPalette = resolveTerminalPalette(defaultColors);
  let activeDefaultColors: TerminalDefaultColors | undefined = initialPalette
    ? defaultColors
    : undefined;
  const listeners = new Set<(msg: ServerMessage) => void>();
  const exitListeners = new Set<(info: TerminalExitInfo) => void>();
  const commandFinishedListeners = new Set<(info: TerminalCommandFinishedInfo) => void>();
  const titleChangeListeners = new Set<(title?: string) => void>();
  let killed = false;
  let disposed = false;
  let exitEmitted = false;
  let processExited = false;
  let closeRequested = false;
  let disposeFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let exitInfo: TerminalExitInfo | null = null;
  // Recent output is retained as whole chunks plus a running char length so we
  // avoid reallocating a ~16KB string on every pty chunk. We keep enough whole
  // chunks that their join always contains at least the last
  // TERMINAL_EXIT_OUTPUT_CHAR_LIMIT chars; the exact tail is sliced at exit.
  const recentOutputChunks: string[] = [];
  let recentOutputLength = 0;
  let title: string | undefined;
  let titleMode = resolveInitialTitleMode(presetTitle);
  let pendingTitle: string | undefined;
  let titleDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingInput = "";
  let inputFlushImmediate: ReturnType<typeof setImmediate> | null = null;
  let stateRevision = 0;
  const activityTracker = new TerminalActivityTracker();
  const activityChangeListeners = new Set<(transition: TerminalActivityTransition) => void>();

  const { terminalEnv, spawnCommand, spawnArgs } = await prepareTerminalLaunch({
    id,
    workspaceId,
    cwd,
    shell: resolvedShell,
    command,
    args,
    env,
    baseEnv,
    paseoCliPath,
  });

  function emitTitleChange(nextTitle: string | undefined): void {
    if (title === nextTitle) {
      return;
    }
    title = nextTitle;
    for (const listener of Array.from(titleChangeListeners)) {
      try {
        listener(title);
      } catch {
        // no-op
      }
    }
    for (const listener of Array.from(listeners)) {
      try {
        listener({ type: "titleChange", title });
      } catch {
        // no-op
      }
    }
  }

  function clearPendingTitleChange(): void {
    pendingTitle = undefined;
    if (titleDebounceTimer) {
      clearTimeout(titleDebounceTimer);
      titleDebounceTimer = null;
    }
  }

  function setTitle(nextTitle: string): void {
    const manualTitle = nextTitle.trim();
    if (!manualTitle) {
      return;
    }

    titleMode = "manual";
    clearPendingTitleChange();
    emitTitleChange(manualTitle);
  }

  function handleTerminalTitleChange(nextTitle: string): void {
    if (titleMode !== "auto" || disposed || killed) {
      return;
    }
    pendingTitle = nextTitle.trim().length > 0 ? nextTitle : undefined;
    if (titleDebounceTimer) {
      clearTimeout(titleDebounceTimer);
    }
    titleDebounceTimer = setTimeout(() => {
      titleDebounceTimer = null;
      emitTitleChange(pendingTitle);
      pendingTitle = undefined;
    }, TERMINAL_TITLE_DEBOUNCE_MS);
  }

  function emitCommandFinished(info: TerminalCommandFinishedInfo): void {
    for (const listener of Array.from(commandFinishedListeners)) {
      try {
        listener(info);
      } catch {
        // no-op
      }
    }
  }

  function buildExitInfo(input?: {
    exitCode?: number | null;
    signal?: number | null;
  }): TerminalExitInfo {
    return {
      exitCode: input?.exitCode ?? null,
      signal: input?.signal && input.signal > 0 ? input.signal : null,
      lastOutputLines: exitOutputLines({
        readEmulatorLines: (limit) => terminal.extractLastOutputLines(limit),
        recentOutput: recentOutputChunks.join("").slice(-TERMINAL_EXIT_OUTPUT_CHAR_LIMIT),
        limit: TERMINAL_EXIT_OUTPUT_LINE_LIMIT,
      }),
    };
  }

  function emitExit(info: TerminalExitInfo): void {
    if (exitEmitted) {
      return;
    }
    exitEmitted = true;
    exitInfo = info;
    for (const listener of Array.from(exitListeners)) {
      try {
        listener(info);
      } catch {
        // no-op
      }
    }
    exitListeners.clear();
  }

  function disposeResources(): void {
    if (disposed) {
      return;
    }
    disposed = true;
    if (disposeFallbackTimer) {
      clearTimeout(disposeFallbackTimer);
      disposeFallbackTimer = null;
    }
    activityTracker.clear();
    pendingInput = "";
    recentOutputChunks.length = 0;
    recentOutputLength = 0;
    if (inputFlushImmediate) {
      clearImmediate(inputFlushImmediate);
      inputFlushImmediate = null;
    }
    clearPendingTitleChange();
    activityTracker.dispose();
    // The emulator stays readable: the worker still reads the exited session's size, output and
    // replay while it publishes the exit. It is reclaimed with the session.
    listeners.clear();
    exitListeners.clear();
    commandFinishedListeners.clear();
    titleChangeListeners.clear();
    activityChangeListeners.clear();
  }

  function writeOutputToHeadless(data: string): void {
    terminal.write(data);
    if (disposed || killed) {
      return;
    }
    // Commit protocol modes with the parsed bytes, so a replay cut cannot
    // combine an older screen with modes from queued future output.
    stateRevision += 1;
    for (const listener of listeners) {
      listener({ type: "output", data, revision: stateRevision });
    }
  }

  function handlePtyOutput(data: string): void {
    if (killed) return;
    recentOutputChunks.push(data);
    recentOutputLength += data.length;
    // Drop whole leading chunks while the rest still covers the char limit, so
    // the retained join always contains at least the last limit chars.
    while (
      recentOutputChunks.length > 1 &&
      recentOutputLength - recentOutputChunks[0].length >= TERMINAL_EXIT_OUTPUT_CHAR_LIMIT
    ) {
      recentOutputLength -= recentOutputChunks[0].length;
      recentOutputChunks.shift();
    }
    // We never drop the last chunk, so a single chunk larger than the cap would
    // grow the buffer unbounded; slice its tail to keep the cap hard.
    if (recentOutputChunks.length === 1 && recentOutputLength > TERMINAL_EXIT_OUTPUT_CHAR_LIMIT) {
      const tail = recentOutputChunks[0].slice(-TERMINAL_EXIT_OUTPUT_CHAR_LIMIT);
      recentOutputChunks[0] = tail;
      recentOutputLength = tail.length;
    }
    writeOutputToHeadless(data);
  }

  function handlePtyExit(event: PtyExit): void {
    killed = true;
    processExited = true;
    emitExit(
      buildExitInfo({
        exitCode: event.exitCode,
        signal: event.signal,
      }),
    );
    disposeResources();
  }

  let ptyProcess!: Pty;
  const terminal = await createHeadlessTerminalEmulator({
    rows,
    cols,
    // A PTY that keeps its own screen buffer (such as ConPTY) must not pull history back in on resize.
    resizePullScrollback: !ptyBackend.keepsOwnScreen,
    palette: initialPalette,
    callbacks: {
      onWritePty: (data) => ptyProcess.write(data),
      onTitleChange: handleTerminalTitleChange,
      onCommandFinished: (info) => {
        activityTracker.clear();
        emitCommandFinished(info);
      },
      onPromptStart: () => {
        activityTracker.clear();
      },
      onProgramStatus: (status) => {
        activityTracker.applyProgramStatus(status);
      },
    },
  });

  try {
    ptyProcess = ptyBackend.spawn({
      command: spawnCommand,
      args: spawnArgs,
      cwd,
      env: terminalEnv,
      cols,
      rows,
      onOutput: handlePtyOutput,
      onExit: handlePtyExit,
    });
  } catch (error) {
    terminal.dispose();
    if (command !== undefined && isErrnoCode(error, "ENOENT")) {
      throw new TerminalCommandNotFoundError(command);
    }
    throw error;
  }

  const initialManualTitle = presetTitle?.trim() || undefined;
  const processTitle = command ? [command, ...args].join(" ") : null;
  let initialTitle = initialManualTitle;
  if (!initialTitle && processTitle) {
    initialTitle = humanizeProcessTitle(processTitle) ?? normalizeProcessTitle(processTitle);
  }
  emitTitleChange(initialTitle);

  activityTracker.onChange((snapshot, previousSnapshot) => {
    if (disposed || killed) {
      return;
    }
    const transition: TerminalActivityTransition = {
      activity: toTerminalActivity(snapshot),
      previous: toTerminalActivity(previousSnapshot),
    };
    for (const listener of Array.from(activityChangeListeners)) {
      try {
        listener(transition);
      } catch {
        // no-op
      }
    }
  });

  function serializeReplay(replayOptions?: TerminalReplayOptions) {
    const metadata = {
      rows: terminal.rows,
      cols: terminal.cols,
      retainedHistoryLines: terminal.getRetainedHistoryLines(),
      revision: stateRevision,
      replayPreamble: getReplayPreamble(),
    };
    return { metadata, data: terminal.serializeReplay(replayOptions) };
  }

  function getSize(): { rows: number; cols: number } {
    return {
      rows: terminal.rows,
      cols: terminal.cols,
    };
  }

  function getReplayPreamble(): string {
    // A finished program's modes no longer apply, so an exited session replays none.
    return disposed ? "" : terminal.getInputModePreamble();
  }

  function writeInputToPty(data: string): void {
    ptyProcess.write(data);
  }

  function flushPendingInput(): void {
    if (inputFlushImmediate) {
      clearImmediate(inputFlushImmediate);
      inputFlushImmediate = null;
    }
    const data = pendingInput;
    pendingInput = "";
    if (!data || killed || disposed) {
      return;
    }
    writeInputToPty(data);
  }

  function scheduleInputFlush(): void {
    if (inputFlushImmediate) {
      return;
    }
    inputFlushImmediate = setImmediate(() => {
      inputFlushImmediate = null;
      flushPendingInput();
    });
  }

  function send(msg: ClientMessage): void {
    if (killed) return;

    switch (msg.type) {
      case "input": {
        if (isTerminalActivityInterruptInput(msg.data)) {
          activityTracker.interrupt();
        }
        pendingInput += msg.data;
        scheduleInputFlush();
        break;
      }
      case "resize":
        flushPendingInput();
        terminal.resize(msg.cols, msg.rows);
        ptyProcess.resize(msg.cols, msg.rows);
        stateRevision += 1;
        break;
      case "mouse":
        // Mouse events can be sent as escape sequences if terminal supports it
        // For now, we'll just ignore them - can be implemented later
        break;
      case "palette": {
        const nextPalette = resolveTerminalPalette(msg.defaultColors);
        if (!nextPalette) {
          break;
        }
        activeDefaultColors = msg.defaultColors;
        const { report } = terminal.setPalette(nextPalette);
        if (report && !disposed) {
          flushPendingInput();
          ptyProcess.write(report);
        }
        break;
      }
    }
  }

  function subscribe(listener: (msg: ServerMessage) => void): () => void {
    let active = true;
    const subscriptionListener = (msg: ServerMessage): void => {
      if (!active) {
        return;
      }
      listener(msg);
    };

    listeners.add(subscriptionListener);

    if (!disposed) {
      listener({
        type: "snapshotReady",
        revision: stateRevision,
        replayPreamble: getReplayPreamble(),
      });
    }

    return () => {
      active = false;
      listeners.delete(subscriptionListener);
    };
  }

  function onExit(listener: (info: TerminalExitInfo) => void): () => void {
    if (killed) {
      queueMicrotask(() => {
        try {
          listener(exitInfo ?? buildExitInfo());
        } catch {
          // no-op
        }
      });
      return () => {};
    }

    exitListeners.add(listener);
    return () => {
      exitListeners.delete(listener);
    };
  }

  function onCommandFinished(listener: (info: TerminalCommandFinishedInfo) => void): () => void {
    commandFinishedListeners.add(listener);
    return () => {
      commandFinishedListeners.delete(listener);
    };
  }

  function onTitleChange(listener: (title?: string) => void): () => void {
    titleChangeListeners.add(listener);
    if (title !== undefined) {
      queueMicrotask(() => {
        if (disposed || !titleChangeListeners.has(listener)) {
          return;
        }
        try {
          listener(title);
        } catch {
          // no-op
        }
      });
    }
    return () => {
      titleChangeListeners.delete(listener);
    };
  }

  function onActivityChange(
    listener: (transition: TerminalActivityTransition) => void,
  ): () => void {
    activityChangeListeners.add(listener);
    return () => {
      activityChangeListeners.delete(listener);
    };
  }

  function getTitle(): string | undefined {
    return title;
  }

  function getActivity(): TerminalActivity | null {
    return toTerminalActivity(activityTracker.getSnapshot());
  }

  function setActivity(state: TerminalActivityState): void {
    activityTracker.set(state);
  }

  function clearActivityAttention(): boolean {
    return activityTracker.clearAttention();
  }

  function getExitInfo(): TerminalExitInfo | null {
    return exitInfo;
  }

  function kill(): void {
    closeRequested = true;
    if (!killed) {
      killed = true;
      ptyProcess.hangUp();
      emitExit(buildExitInfo());
    }
    if (processExited) {
      disposeResources();
      return;
    }
    if (!disposed && !disposeFallbackTimer) {
      disposeFallbackTimer = setTimeout(() => {
        disposeFallbackTimer = null;
        disposeResources();
      }, 1000);
    }
  }

  async function killAndWait(killOptions?: {
    gracefulTimeoutMs?: number;
    forceTimeoutMs?: number;
  }): Promise<void> {
    closeRequested = true;
    try {
      await ptyProcess.close({
        gracefulTimeoutMs: killOptions?.gracefulTimeoutMs ?? 2000,
        forceTimeoutMs: killOptions?.forceTimeoutMs ?? 1000,
      });
    } catch {
      // process may already be gone
    }
    // Finalize bookkeeping (idempotent if onExit already fired).
    kill();
  }

  await waitForStartedWithBudget(ptyProcess.started, PTY_START_WAIT_MS);

  // Small delay to let shell initialize
  await new Promise((resolve) => setTimeout(resolve, 50));

  return {
    id,
    createdAt: new Date().toISOString(),
    get pid() {
      return ptyProcess.pid;
    },
    get isClosing() {
      return closeRequested || killed || processExited;
    },
    started: ptyProcess.started,
    name,
    cwd,
    workspaceId,
    send,
    subscribe,
    onExit,
    onCommandFinished,
    onTitleChange,
    onActivityChange,
    getSize,
    getDefaultColors: () => activeDefaultColors,
    serializeReplay,
    captureLines: (captureOptions) => terminal.captureLines(captureOptions),
    hasOutput: () => terminal.hasOutput(),
    getReplayPreamble,
    getTitle,
    getActivity,
    setActivity,
    clearActivityAttention,
    setTitle,
    getExitInfo,
    kill,
    killAndWait,
  };
}
