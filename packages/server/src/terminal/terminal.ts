import * as pty from "node-pty";
import { createTerminalId } from "@getpaseo/protocol/terminal-id";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  isWindowsCommandScript,
  windowsCommandLine,
  windowsCommandShell,
} from "@getpaseo/plugin/internal/windows-command";
import { createExternalProcessEnv } from "../server/paseo-env.js";
import {
  resolveExternalProcessPath,
  resolvePaseoCliBinDir,
  resolvePaseoCliExecutablePath,
} from "./paseo-cli-path.js";
import { writePrivateFileAtomicSync } from "../server/private-files.js";
import {
  findExecutable,
  findExecutableWithoutProbing,
} from "../executable-resolution/executable-resolution.js";
import { signalProcessTree } from "../utils/tree-kill.js";
import {
  createHeadlessTerminalEmulator,
  type TerminalCommandFinishedInfo,
} from "./headless-terminal.js";
import {
  lastOutputLines,
  type CaptureTerminalLinesOptions,
  type CaptureTerminalLinesResult,
} from "./terminal-capture.js";
import type { TerminalReplayOptions, TerminalReplayMetadata } from "./terminal-replay.js";
import type { TerminalDefaultColors } from "@getpaseo/protocol/messages";
import { TerminalActivityTracker } from "./activity/terminal-activity-tracker.js";
import { resolveDefaultTerminalShell } from "./default-terminal-shell.js";
import type { TerminalActivity, TerminalActivityState } from "@getpaseo/protocol/terminal-activity";
import { resolveTerminalPalette } from "./terminal-palette.js";

const require = createRequire(import.meta.url);
let nodePtySpawnHelperChecked = false;
const TERMINAL_TITLE_DEBOUNCE_MS = 150;
const TERMINAL_EXIT_OUTPUT_LINE_LIMIT = 12;
const TERMINAL_EXIT_OUTPUT_CHAR_LIMIT = 16000;
const WINDOWS_PTY_START_WAIT_MS = 5000;
const WINDOWS_PTY_START_POLL_MS = 10;
// Slightly above node-pty's patched 30s Windows ConPTY connection timeout so a permanently
// wedged spawn whose error bypassed onExit cannot poll forever.
const WINDOWS_PTY_START_MAX_POLL_MS = 35_000;

export type { TerminalCommandFinishedInfo };

export interface TerminalExitInfo {
  exitCode: number | null;
  signal: number | null;
  lastOutputLines: string[];
}

// The field is assigned explicitly rather than declared as a constructor
// parameter property: the terminal worker loads this module under
// --experimental-strip-types, which erases types but cannot emit the
// assignment a parameter property implies.
export class TerminalCommandNotFoundError extends Error {
  readonly command: string;

  constructor(command: string) {
    super(`${command}: command not found`);
    this.name = "TerminalCommandNotFoundError";
    this.command = command;
  }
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
  /** Positive OS pid of the terminal's program, or null until Windows reports it. Never 0. */
  readonly pid: number | null;
  /** True once kill() or killAndWait() has been requested, or the session has exited. */
  readonly isClosing: boolean;
  /** Resolves once the terminal's program has started with a positive pid or exited. */
  readonly started: Promise<void>;
  serializeReplay(options?: TerminalReplayOptions): {
    metadata: TerminalReplayMetadata;
    data: Uint8Array;
  };
  captureLines(options?: CaptureTerminalLinesOptions): CaptureTerminalLinesResult;
}

export interface CreateTerminalOptions {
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

interface EnsureNodePtySpawnHelperExecutableOptions {
  packageRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  force?: boolean;
}

interface WindowsPtyProcessReadiness {
  _agent?: { innerPid?: number };
}

function readPositivePtyPid(ptyProcess: pty.IPty): number | null {
  if (ptyProcess.pid > 0) {
    return ptyProcess.pid;
  }
  const innerPid = (ptyProcess as unknown as WindowsPtyProcessReadiness)._agent?.innerPid;
  return typeof innerPid === "number" && innerPid > 0 ? innerPid : null;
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

function resolveNodePtyPackageRoot(): string | null {
  try {
    const packageJsonPath = require.resolve("node-pty/package.json");
    return dirname(packageJsonPath);
  } catch {
    return null;
  }
}

function ensureExecutableBit(path: string): void {
  if (!existsSync(path)) {
    return;
  }
  const stat = statSync(path);
  if (!stat.isFile()) {
    return;
  }
  // node-pty 1.1.0 shipped darwin prebuild spawn-helper without execute bit.
  if ((stat.mode & 0o111) === 0o111) {
    return;
  }
  chmodSync(path, stat.mode | 0o111);
}

export function ensureNodePtySpawnHelperExecutableForCurrentPlatform(
  options: EnsureNodePtySpawnHelperExecutableOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return;
  }
  if (nodePtySpawnHelperChecked && !options.force) {
    return;
  }

  const packageRoot = options.packageRoot ?? resolveNodePtyPackageRoot();
  if (!packageRoot) {
    return;
  }
  const arch = options.arch ?? process.arch;

  const candidates = [
    join(packageRoot, "build", "Release", "spawn-helper"),
    join(packageRoot, "build", "Debug", "spawn-helper"),
    join(packageRoot, "prebuilds", `darwin-${arch}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    try {
      ensureExecutableBit(candidate);
    } catch {
      // best-effort hardening only
    }
  }

  if (!options.force) {
    nodePtySpawnHelperChecked = true;
  }
}

export interface ResolvedTerminalCommand {
  command: string;
  // `.cmd`/`.bat` targets resolve to a single pre-escaped `cmd.exe` command
  // line (string) instead of an argv array. node-pty's own array-quoting
  // (see `argsToCommandLine` in its `windowsPtyAgent.js`) only produces
  // MSVCRT/CommandLineToArgvW-safe quoting; cmd.exe re-parses that whole
  // line itself afterwards and needs a different, cmd.exe-metachar-aware
  // escape. Building that line ourselves and passing it as a string is the
  // node-pty-documented way to bypass its array quoting for exactly this
  // case (see the `spawn` jsdoc in node-pty's typings).
  args: string[] | string;
}

export interface ResolveTerminalSpawnCommandOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  resolveExecutable?: (name: string) => Promise<string | null>;
}

// cmd.exe ends a command at a line break whatever the quoting, so the shared line builder refuses
// one. A terminal agent's initial prompt arrives as an argument and often spans lines; it still
// starts, with each line break as a space.
function joinPromptLines(argument: string): string {
  return argument.replace(/\r\n|\r|\n/g, " ");
}

/**
 * Resolve a terminal profile command (e.g. `claude`) into something node-pty's
 * conpty backend can actually launch on Windows.
 *
 * On Windows, conpty's underlying `CreateProcess` does not apply `PATHEXT`, so a
 * bare `claude` (installed by npm as `claude.cmd`) fails with `error code: 2`
 * (`ERROR_FILE_NOT_FOUND`). Worse, conpty completes the spawn asynchronously on
 * its own conout worker thread, so that failure surfaces as an uncaught
 * exception that takes down the whole terminal worker process. Resolving the
 * real path up front — and routing `.cmd`/`.bat` shims through `cmd.exe /c`
 * (node-pty has no `shell` option) — keeps the profile launchable.
 *
 * Non-Windows and the default-shell path (no explicit command) are unchanged.
 */
export async function resolveTerminalSpawnCommand(
  command: string,
  args: string[],
  options: ResolveTerminalSpawnCommandOptions = {},
): Promise<ResolvedTerminalCommand> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { command, args };
  }

  const resolveExecutable = options.resolveExecutable ?? findExecutable;
  const resolved = await resolveExecutable(command);
  if (!resolved) {
    // Leave the command as-is so the terminal itself surfaces the "not found"
    // error to the user instead of silently doing nothing.
    return { command, args };
  }

  // `.cmd`/`.bat` shims are batch scripts that conpty's CreateProcess cannot
  // launch directly; they must run through cmd.exe (node-pty has no `shell`
  // option, so build the `cmd /c` invocation ourselves).
  if (isWindowsCommandScript(resolved, platform)) {
    // node-pty quotes an argv array for a program's own parser, which cmd.exe does not use, so the
    // `/c` line goes to it as one string that the shared cmd.exe dialect has already quoted.
    const line = windowsCommandLine(resolved, args.map(joinPromptLines), { commandScript: true });
    return {
      command: windowsCommandShell(options.env ?? process.env),
      args: `/d /s /c ${line}`,
    };
  }

  return { command: resolved, args };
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

function logicalLinesOfOutput(text: string): string[] {
  const normalized = stripAnsiSequences(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized.split("\n").map((line) => line.trimEnd());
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
  return lastOutputLines(logicalLinesOfOutput(input.recentOutput), input.limit);
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false;
    }
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface AssertTerminalCommandCanStartInput {
  command: string | undefined;
  // The terminal's own cwd and environment, not the daemon's: execve in the
  // child resolves against those, so anything else produces false negatives.
  cwd: string;
  env: Record<string, string>;
  platform?: NodeJS.Platform;
}

// node-pty spawns directly through execve on POSIX, with no shell, so a command
// that does not exist fails inside the spawn helper and surfaces as exit code 1
// with no output -- indistinguishable from `false` or any program that simply
// failed. Resolving it up front is the only signal that separates "cannot start"
// from "ran and exited non-zero", and it lets the create report the failure
// instead of handing back a terminal that dies immediately. Windows keeps
// resolving inside resolveTerminalSpawnCommand, which has its own shim handling
// and its own fallback for an unresolved command.
export async function assertTerminalCommandCanStart(
  input: AssertTerminalCommandCanStartInput,
): Promise<void> {
  const { command, cwd, env } = input;
  const platform = input.platform ?? process.platform;
  if (command === undefined || platform === "win32") {
    return;
  }

  // A path-ish command is resolved by execve against the child's cwd, never
  // through PATH and never against the daemon's working directory.
  if (command.includes("/")) {
    if (isExecutableFile(resolvePath(cwd, command))) {
      return;
    }
    throw new TerminalCommandNotFoundError(command);
  }

  const resolved = await findExecutableWithoutProbing(command, {
    path: env[getPathEnvKey(env)],
    cwd,
  });
  if (!resolved) {
    throw new TerminalCommandNotFoundError(command);
  }
}

export async function createTerminal(
  options: CreateTerminalOptions,
): Promise<LocalTerminalSession> {
  const {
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
  let ptyKillCalled = false;
  let closeRequested = false;
  let closedBeforeStart = false;
  let forceKilledPid: number | null = null;
  let inFlightForceKill: Promise<void> | null = null;
  let inFlightClose: Promise<void> | null = null;
  let startPollTimer: ReturnType<typeof setTimeout> | null = null;
  let startWatchDeadline = 0;
  let startedSettled = false;
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const processExitWaiters = new Set<() => void>();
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

  ensureNodePtySpawnHelperExecutableForCurrentPlatform();

  // Create PTY
  const { command: spawnCommand, args: spawnArgs } = command
    ? await resolveTerminalSpawnCommand(command, args)
    : { command: resolvedShell, args: [] as string[] };
  const terminalEnv = buildTerminalEnvironment({
    shell: spawnCommand,
    env: {
      ...env,
      PASEO_TERMINAL_ID: id,
      PASEO_WORKSPACE_ID: workspaceId,
    },
    ...resolveTerminalEnvironmentSource({ baseEnv, paseoCliPath }),
  });

  await assertTerminalCommandCanStart({ command, cwd, env: terminalEnv });

  const terminal = await createHeadlessTerminalEmulator({
    rows,
    cols,
    // ConPTY keeps its own screen buffer, so growing the screen must not pull history back in.
    resizePullScrollback: process.platform !== "win32",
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

  let ptyProcess: pty.IPty;
  try {
    ptyProcess = pty.spawn(spawnCommand, spawnArgs, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: terminalEnv,
      // Windows' inbox conhost.exe drops all inbound OSC sequences (including OSC 7501;? replies);
      // node-pty's bundled conpty.dll delivers them intact.
      ...(process.platform === "win32" ? { useConptyDll: true } : {}),
    });
  } catch (error) {
    terminal.dispose();
    throw error;
  }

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

  // Pipe PTY output to terminal emulator
  ptyProcess.onData((data) => {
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
  });

  function readLivePtyPid(): number | null {
    return readPositivePtyPid(ptyProcess);
  }

  function stopStartWatcher(): void {
    if (startPollTimer) {
      clearTimeout(startPollTimer);
      startPollTimer = null;
    }
  }

  function settleStarted(): void {
    if (startedSettled) {
      return;
    }
    startedSettled = true;
    stopStartWatcher();
    resolveStarted();
  }

  function markCloseRequested(): void {
    if (!closeRequested && readLivePtyPid() === null) {
      closedBeforeStart = true;
    }
    closeRequested = true;
  }

  function needsLateWindowsForceKill(): boolean {
    if (!closedBeforeStart) {
      return false;
    }
    const livePid = readLivePtyPid();
    return livePid !== null && (forceKilledPid !== livePid || inFlightForceKill !== null);
  }

  function triggerLateWindowsForceKillIfClosed(): void {
    if (process.platform !== "win32" || !closedBeforeStart) {
      return;
    }
    const livePid = readLivePtyPid();
    if (livePid === null || forceKilledPid === livePid) {
      return;
    }
    void forceKillPtyProcess().catch(() => {
      // process may already be gone
    });
  }

  function pollPtyProcessStart(): void {
    if (startedSettled) {
      return;
    }
    if (readLivePtyPid() !== null) {
      settleStarted();
      triggerLateWindowsForceKillIfClosed();
      return;
    }
    if (processExited || Date.now() >= startWatchDeadline) {
      settleStarted();
      return;
    }
    startPollTimer = setTimeout(() => {
      startPollTimer = null;
      pollPtyProcessStart();
    }, WINDOWS_PTY_START_POLL_MS);
    startPollTimer.unref();
  }

  ptyProcess.onExit((event) => {
    killed = true;
    processExited = true;
    settleStarted();
    // On Windows, if close arrived while the program was still starting and node-pty's deferred
    // kill closed ConPTY right after spawn, onExit can fire before the start poll sees the pid.
    // Force-kill the late-started tree so a stubborn program cannot survive the console close.
    triggerLateWindowsForceKillIfClosed();
    for (const waiter of Array.from(processExitWaiters)) {
      try {
        waiter();
      } catch {
        // no-op
      }
    }
    processExitWaiters.clear();
    emitExit(
      buildExitInfo({
        exitCode: event.exitCode,
        signal: event.signal,
      }),
    );
    disposeResources();
  });

  function beginStartWatcher(): void {
    if (process.platform !== "win32" || readLivePtyPid() !== null || processExited) {
      settleStarted();
      return;
    }
    startWatchDeadline = Date.now() + WINDOWS_PTY_START_MAX_POLL_MS;
    pollPtyProcessStart();
  }

  beginStartWatcher();

  async function waitForPtyProcessStart(): Promise<void> {
    if (process.platform !== "win32" || startedSettled) {
      return;
    }
    await waitForStartedWithBudget(started, WINDOWS_PTY_START_WAIT_MS);
  }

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
    markCloseRequested();
    if (!killed) {
      killed = true;
      if (!processExited) {
        killPtyProcess();
      }
      emitExit(buildExitInfo());
    }
    if (processExited) {
      disposeResources();
      return;
    }
    void waitForProcessExit(1000).finally(disposeResources);
  }

  // Calling node-pty's Windows kill() more than once (across overlapping closes or a
  // killAndWait timeout falling through to kill()) triggers 0xC0000374 heap corruption.
  function killPtyProcess(): void {
    if (ptyKillCalled || processExited) {
      return;
    }
    ptyKillCalled = true;
    ptyProcess.kill();
  }

  // On Windows, node-pty's kill closes the pseudoconsole at once and kills the console's
  // processes only after a helper process it forks reports them. Closing the pseudoconsole
  // closes the output pipe, and node-pty reports that as the program's exit. A worker that
  // exits right after killAndWait drops the helper's kill, and the program keeps running.
  // Kill the tree ourselves, never signaling a non-positive pid (pid 0 kills the worker itself
  // on Windows). On POSIX, only SIGKILL the terminal's own process so nohup children stay intact.
  async function forceKillPtyProcess(): Promise<void> {
    const pid = readLivePtyPid();
    if (pid === null || pid <= 0) {
      return;
    }
    if (process.platform !== "win32") {
      ptyProcess.kill("SIGKILL");
      return;
    }
    if (forceKilledPid === pid && inFlightForceKill) {
      await inFlightForceKill;
      return;
    }
    forceKilledPid = pid;
    const run = signalProcessTree(
      { pid, kill: (signal) => process.kill(pid, signal) },
      "SIGKILL",
    ).finally(() => {
      if (inFlightForceKill === run) {
        inFlightForceKill = null;
      }
    });
    inFlightForceKill = run;
    await run;
  }

  function waitForProcessExit(timeoutMs: number): Promise<boolean> {
    if (processExited) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let pendingResolve: ((value: boolean) => void) | null = resolve;
      const settle = (value: boolean) => {
        if (!pendingResolve) return;
        const fn = pendingResolve;
        pendingResolve = null;
        fn(value);
      };
      const waiter = (): void => {
        clearTimeout(timer);
        settle(true);
      };
      const timer = setTimeout(() => {
        processExitWaiters.delete(waiter);
        settle(false);
      }, timeoutMs);
      processExitWaiters.add(waiter);
    });
  }

  async function runKillAndWait(killOptions?: {
    gracefulTimeoutMs?: number;
    forceTimeoutMs?: number;
  }): Promise<void> {
    const gracefulTimeoutMs = killOptions?.gracefulTimeoutMs ?? 2000;
    const forceTimeoutMs = killOptions?.forceTimeoutMs ?? 1000;

    markCloseRequested();

    if (processExited) {
      if (process.platform === "win32" && needsLateWindowsForceKill()) {
        try {
          await forceKillPtyProcess();
        } catch {
          // process may already be gone
        }
      }
      kill();
      return;
    }

    try {
      // Windows has no graceful signal, and node-pty's exit event there does not prove the
      // program ended (see forceKillPtyProcess). End the tree before closing the console.
      if (process.platform === "win32") {
        await forceKillPtyProcess();
      }
      killPtyProcess();
    } catch {
      // process may already be gone
    }

    const exitedGracefully = await waitForProcessExit(gracefulTimeoutMs);
    if (!exitedGracefully) {
      try {
        await forceKillPtyProcess();
      } catch {
        // process may already be gone
      }
      await waitForProcessExit(forceTimeoutMs);
    }

    // On Windows, a slow-starting program can spawn during either the graceful or force wait
    // and report console exit while its tree kill is still pending or in flight. Join it
    // before resolving close.
    if (process.platform === "win32" && needsLateWindowsForceKill()) {
      try {
        await forceKillPtyProcess();
      } catch {
        // process may already be gone
      }
    }

    // Finalize bookkeeping (idempotent if ptyProcess.onExit already fired).
    kill();
  }

  function killAndWait(killOptions?: {
    gracefulTimeoutMs?: number;
    forceTimeoutMs?: number;
  }): Promise<void> {
    if (!inFlightClose) {
      inFlightClose = runKillAndWait(killOptions).finally(() => {
        inFlightClose = null;
      });
    }
    return inFlightClose;
  }

  await waitForPtyProcessStart();

  // Small delay to let shell initialize
  await new Promise((resolve) => setTimeout(resolve, 50));

  return {
    id,
    createdAt: new Date().toISOString(),
    get pid() {
      return readLivePtyPid();
    },
    get isClosing() {
      return closeRequested || killed || processExited;
    },
    started,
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
