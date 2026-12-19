import { access } from "node:fs/promises";
import { z } from "zod";
import {
  findExecutable,
  invalidateExecutableCache,
} from "../executable-resolution/executable-resolution.js";
import { createRunGitCommand } from "../utils/run-git-command.js";
import { execCommand } from "../utils/spawn.js";

/**
 * Timeout for the per-host CLI auth probe (`gh`/`glab`/`tea` auth status) used
 * to detect a self-hosted forge. This intentionally has no anonymous HTTP
 * fallback: a remote-derived host is trusted only when the CLI already knows it.
 */
export const CLI_AUTH_PROBE_TIMEOUT_MS = 10_000;

interface CommandFailureLike {
  code?: string | number | null;
  killed?: boolean;
  stderr?: string | Buffer;
  stdout?: string | Buffer;
  message?: string;
}

interface CliCommandErrorShape extends Error {
  stderr: string;
}

interface NormalizeCliCommandErrorOptions {
  error: unknown;
  args: string[];
  cwd: string;
  commandName: string;
  timeoutMs?: number;
  isAlreadyClassified: (error: unknown) => boolean;
  isCommandError: (error: unknown) => error is CliCommandErrorShape;
  isAuthFailureText: (text: string) => boolean;
  createAuthError: (stderr: string) => Error;
  createMissingError: () => Error;
  createCommandError: (params: ForgeCommandFailureParams) => Error;
}

interface ParseCliJsonOutputOptions<T> {
  commandName: string;
  args: string[];
  cwd: string;
  stdout: string;
  schema: z.ZodType<T>;
  createCommandError: NormalizeCliCommandErrorOptions["createCommandError"];
}

interface ProbeHostViaCliAuthStatusOptions {
  cli: string;
  host: string;
  envOverlay?: Record<string, string>;
}

export interface ForgeCliRunnerOptions {
  cwd: string;
  envOverlay?: Record<string, string>;
  executablePath?: string;
}

export interface ForgeCliRunnerResult {
  stdout: string;
  stderr: string;
}

export type ForgeCliRunner = (
  args: string[],
  options: ForgeCliRunnerOptions,
) => Promise<ForgeCliRunnerResult>;

export interface ForgeCliRunnerErrorClasses {
  isAlreadyClassified: (error: unknown) => boolean;
  isCommandError: (error: unknown) => error is CliCommandErrorShape;
  createAuthError: (stderr: string) => Error;
  createMissingError: () => Error;
  createCommandError: (params: ForgeCommandFailureParams) => Error;
}

export interface CreateForgeCliRunnerOptions {
  binary: string;
  envOverlay: Record<string, string>;
  timeoutMs: number;
  isAuthFailureText: (text: string) => boolean;
  errorClasses: ForgeCliRunnerErrorClasses;
  resolveExecutablePath?: () => Promise<string | null>;
}

export interface ForgeCliRunnerFactory {
  run: ForgeCliRunner;
  normalizeError: (
    error: unknown,
    context: { args: string[]; cwd: string; timeoutMs?: number },
  ) => Error;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

const UNLAUNCHABLE_EXECUTABLE_ERROR_CODES = new Set<unknown>([
  "ENOENT",
  "EACCES",
  "ENOEXEC",
  "UNKNOWN",
]);

function isWindowsBatchScript(executablePath: string): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const lower = executablePath.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

async function isUnlaunchableExecutableError(
  error: unknown,
  executablePath: string,
): Promise<boolean> {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    UNLAUNCHABLE_EXECUTABLE_ERROR_CODES.has((error as { code?: unknown }).code)
  ) {
    return true;
  }
  if (!isWindowsBatchScript(executablePath)) {
    return false;
  }
  try {
    await access(executablePath);
    return false;
  } catch {
    return true;
  }
}

/**
 * Shared shape behind the gh/glab/tea CLI adapters: an exec wrapper (10MB
 * maxBuffer, per-call env overlay merged over the binary's defaults, a
 * timeout) plus error normalization through the binary's own error-class
 * trio. The three adapters differ only in the params passed here.
 */
export function createForgeCliRunner(options: CreateForgeCliRunnerOptions): ForgeCliRunnerFactory {
  const resolveBinaryPath = createForgeCliPathResolver(
    options.binary,
    options.resolveExecutablePath,
  );

  function execResolved(
    command: string,
    args: string[],
    runOptions: ForgeCliRunnerOptions,
  ): Promise<ForgeCliRunnerResult> {
    return execCommand(command, args, {
      cwd: runOptions.cwd,
      envOverlay: { ...options.envOverlay, ...runOptions.envOverlay },
      maxBuffer: 10 * 1024 * 1024,
      timeout: options.timeoutMs,
      // execFile sends one signal at the deadline. A CLI can ignore SIGTERM.
      killSignal: "SIGKILL",
    });
  }

  const run: ForgeCliRunner = async (args, runOptions) => {
    const candidate = runOptions.executablePath ?? options.binary;
    if (hasPathSeparator(candidate)) {
      return execResolved(candidate, args, runOptions);
    }
    if (candidate === options.binary) {
      return runWithResolvedCliPath({
        resolvePath: resolveBinaryPath,
        createMissingError: options.errorClasses.createMissingError,
        run: (command) => execResolved(command, args, runOptions),
      });
    }
    const resolved = await findExecutable(candidate);
    if (!resolved) {
      throw options.errorClasses.createMissingError();
    }
    return execResolved(resolved, args, runOptions);
  };

  function normalizeError(
    error: unknown,
    context: { args: string[]; cwd: string; timeoutMs?: number },
  ): Error {
    return normalizeCliCommandError({
      error,
      args: context.args,
      cwd: context.cwd,
      commandName: options.binary,
      timeoutMs: context.timeoutMs ?? options.timeoutMs,
      isAlreadyClassified: options.errorClasses.isAlreadyClassified,
      isCommandError: options.errorClasses.isCommandError,
      isAuthFailureText: options.isAuthFailureText,
      createAuthError: options.errorClasses.createAuthError,
      createMissingError: options.errorClasses.createMissingError,
      createCommandError: options.errorClasses.createCommandError,
    });
  }

  return { run, normalizeError };
}

export class ForgeCliMissingError extends Error {
  readonly kind = "missing-cli";
}

export class ForgeAuthenticationError extends Error {
  readonly kind = "auth-failure";
  readonly stderr: string;

  constructor(message: string, params: { stderr: string }) {
    super(message);
    this.stderr = params.stderr;
  }
}

export interface ForgeCommandFailureParams {
  args: string[];
  cwd: string;
  exitCode: number | null;
  stderr: string;
  responseProblem?: string;
  /**
   * Whatever the failing command printed to stdout. GraphQL batch callers use
   * this to salvage partial `data` when one aliased sub-query errors but the
   * others succeeded (the CLI exits non-zero yet still prints the body).
   */
  stdout?: string;
}

// A failed command error is logged whole. Batched GraphQL polls pass their
// query as one argument and print large bodies, so long arguments and stderr
// are shortened, and stdout (read back for partial results) is kept off the
// enumerable fields a logger serializes.
const MAX_LOGGED_ARG_LENGTH = 200;
const MAX_LOGGED_STDERR_LENGTH = 4_000;

export function summarizeCliArgs(args: readonly string[]): string[] {
  return args.map((arg) => {
    if (arg.length <= MAX_LOGGED_ARG_LENGTH) return arg;
    const separator = arg.indexOf("=");
    const name = separator > 0 && separator < 64 ? arg.slice(0, separator + 1) : "";
    return `${name}<${arg.length - name.length} chars>`;
  });
}

function shortenStderr(stderr: string): string {
  if (stderr.length <= MAX_LOGGED_STDERR_LENGTH) return stderr;
  const omitted = stderr.length - MAX_LOGGED_STDERR_LENGTH;
  return `${stderr.slice(0, MAX_LOGGED_STDERR_LENGTH)}... (${omitted} more chars)`;
}

export class ForgeCommandError extends Error {
  readonly kind = "command-error";
  readonly args: string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly stderr: string;
  declare readonly stdout?: string;

  constructor(label: { brand: string; binary: string }, params: ForgeCommandFailureParams) {
    const args = summarizeCliArgs(params.args);
    super(
      params.responseProblem
        ? `Could not read ${label.binary} response: ${params.responseProblem}`
        : `${label.brand} CLI command failed: ${label.binary} ${args.join(" ")}`,
    );
    this.args = args;
    this.cwd = params.cwd;
    this.exitCode = params.exitCode;
    this.stderr = shortenStderr(params.stderr);
    if (params.stdout !== undefined) {
      Object.defineProperty(this, "stdout", {
        value: params.stdout,
        enumerable: false,
      });
    }
  }
}

const DEFAULT_NEGATIVE_CLI_CACHE_TTL_MS = 15_000;

export interface CachedCliPathResolver {
  (): Promise<string | null>;
  invalidate(expectedPath?: string): void;
}

export interface CachedCliPathResolverOptions {
  negativeTtlMs?: number;
  now?: () => number;
}

/**
 * Memoize a CLI path resolver (`findExecutable`) for the lifetime of a service
 * instance. A found path stays cached until invalidated (for example, when the
 * binary disappears at launch time); a miss stays cached briefly (`negativeTtlMs`)
 * so uninstalled CLIs are not re-probed on every request while newly installed
 * binaries are still picked up promptly. Concurrent callers during resolution
 * share the same in-flight promise.
 */
export function createCachedCliPathResolver(
  resolve: () => Promise<string | null>,
  options?: CachedCliPathResolverOptions,
): CachedCliPathResolver {
  const negativeTtlMs = options?.negativeTtlMs ?? DEFAULT_NEGATIVE_CLI_CACHE_TTL_MS;
  const now = options?.now ?? Date.now;
  let pending: Promise<string | null> | null = null;
  let resolvedPath: string | null = null;
  let negativeExpiresAtMs: number | null = null;

  const resolveCliPath = function resolveCliPath(): Promise<string | null> {
    if (pending) {
      return pending;
    }
    if (negativeExpiresAtMs !== null && now() < negativeExpiresAtMs) {
      return Promise.resolve(null);
    }
    negativeExpiresAtMs = null;
    const current: Promise<string | null> = resolve()
      .then((path) => {
        if (pending === current) {
          resolvedPath = path;
          if (path === null) {
            pending = null;
            negativeExpiresAtMs = negativeTtlMs > 0 ? now() + negativeTtlMs : null;
          }
        }
        return path;
      })
      .catch((error: unknown) => {
        if (pending === current) {
          resolvedPath = null;
          pending = null;
          negativeExpiresAtMs = null;
        }
        throw error;
      });
    pending = current;
    return current;
  } as CachedCliPathResolver;

  resolveCliPath.invalidate = (expectedPath?: string) => {
    if (expectedPath === undefined || resolvedPath === expectedPath) {
      resolvedPath = null;
      pending = null;
      negativeExpiresAtMs = null;
    }
  };

  return resolveCliPath;
}

/**
 * Return a CLI path resolver for a forge binary.
 *
 * When no custom resolver is supplied, delegates directly to `findExecutable(cli)` so
 * there is a single cache (`executable-resolution/cache.ts`) with no stacked TTLs or
 * per-service forever-memo layer. Custom resolvers (used by tests) still wrap with
 * `createCachedCliPathResolver`.
 */
export function createForgeCliPathResolver(
  cli: string,
  customResolver?: () => Promise<string | null>,
): CachedCliPathResolver {
  if (customResolver) {
    return createCachedCliPathResolver(customResolver);
  }
  const resolveCliPath = (() => findExecutable(cli)) as CachedCliPathResolver;
  resolveCliPath.invalidate = (resolvedPath?: string) => {
    invalidateExecutableCache(resolvedPath ?? cli);
  };
  return resolveCliPath;
}

/**
 * Execute an operation with a cached CLI executable path, invalidating and
 * re-resolving once if the previously resolved executable disappeared from disk.
 */
export async function runWithResolvedCliPath<T>(options: {
  resolvePath: CachedCliPathResolver;
  createMissingError: () => Error;
  run: (executablePath: string) => Promise<T>;
}): Promise<T> {
  const executablePath = await options.resolvePath();
  if (!executablePath) {
    throw options.createMissingError();
  }
  try {
    return await options.run(executablePath);
  } catch (error) {
    if (!(await isUnlaunchableExecutableError(error, executablePath))) {
      throw error;
    }
    invalidateExecutableCache(executablePath);
    options.resolvePath.invalidate(executablePath);
    const refreshedPath = await options.resolvePath();
    if (!refreshedPath) {
      throw options.createMissingError();
    }
    if (refreshedPath === executablePath) {
      throw error;
    }
    return options.run(refreshedPath);
  }
}

export function bufferOrStringToString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString("utf8");
  }
  return "";
}

export function normalizeCliCommandError(options: NormalizeCliCommandErrorOptions): Error {
  if (options.isAlreadyClassified(options.error)) {
    return options.error as Error;
  }
  if (options.isCommandError(options.error)) {
    if (options.isAuthFailureText(options.error.stderr)) {
      return options.createAuthError(options.error.stderr);
    }
    return options.error as Error;
  }
  const failure = toCommandFailureLike(options.error);
  if (failure.code === "ENOENT") {
    return options.createMissingError();
  }
  const stderr = bufferOrStringToString(failure.stderr);
  const stdout = bufferOrStringToString(failure.stdout);
  const message = failure.message ?? "";
  if (options.isAuthFailureText(stderr) || options.isAuthFailureText(message)) {
    return options.createAuthError(stderr);
  }
  if (failure.killed === true && options.timeoutMs !== undefined) {
    return options.createCommandError({
      args: options.args,
      cwd: options.cwd,
      exitCode: null,
      stderr:
        stderr ||
        `${options.commandName} was terminated before completing (timed out after ${options.timeoutMs}ms or exceeded the output limit)`,
      ...(stdout ? { stdout } : {}),
    });
  }
  return options.createCommandError({
    args: options.args,
    cwd: options.cwd,
    exitCode: typeof failure.code === "number" ? failure.code : null,
    stderr: stderr || message,
    ...(stdout ? { stdout } : {}),
  });
}

export function parseCliJsonOutput<T>(options: ParseCliJsonOutputOptions<T>): T {
  let data: unknown;
  try {
    data = JSON.parse(options.stdout);
  } catch {
    throw options.createCommandError({
      args: options.args,
      cwd: options.cwd,
      exitCode: null,
      responseProblem: "invalid JSON",
      stderr: `${options.commandName} did not return valid JSON (${options.stdout.length} bytes)`,
    });
  }
  const parsed = options.schema.safeParse(data);
  if (!parsed.success) {
    const path = z.core.toDotPath(parsed.error.issues[0].path);
    throw options.createCommandError({
      args: options.args,
      cwd: options.cwd,
      exitCode: null,
      responseProblem: path ? `unexpected value at ${path}` : "unexpected response format",
      stderr: `${options.commandName} JSON did not match the expected schema: ${parsed.error.message}`,
    });
  }
  return parsed.data;
}

const runForgeRemoteUrlGit = createRunGitCommand("forge:remote-url");

export async function defaultResolveRemoteUrl(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runForgeRemoteUrlGit(["config", "--get", "remote.origin.url"], {
      cwd,
    });
    const url = stdout.trim();
    return url.length > 0 ? url : null;
  } catch {
    return null;
  }
}

export async function probeHostViaCliAuthStatus(
  options: ProbeHostViaCliAuthStatusOptions,
): Promise<boolean> {
  try {
    return await runWithResolvedCliPath({
      resolvePath: createForgeCliPathResolver(options.cli),
      createMissingError: () => new Error(`CLI not found: ${options.cli}`),
      run: async (cliPath) => {
        await execCommand(cliPath, ["auth", "status", "--hostname", options.host], {
          envOverlay: options.envOverlay,
          timeout: CLI_AUTH_PROBE_TIMEOUT_MS,
          // execFile sends one signal at the deadline. A CLI can ignore SIGTERM.
          killSignal: "SIGKILL",
        });
        return true;
      },
    });
  } catch {
    return false;
  }
}

function toCommandFailureLike(error: unknown): CommandFailureLike {
  if (!error || typeof error !== "object") {
    return { message: String(error) };
  }
  const record = error as Record<string, unknown>;
  return {
    code:
      typeof record.code === "string" || typeof record.code === "number" || record.code === null
        ? record.code
        : undefined,
    killed: typeof record.killed === "boolean" ? record.killed : undefined,
    stderr:
      typeof record.stderr === "string" || Buffer.isBuffer(record.stderr)
        ? record.stderr
        : undefined,
    stdout:
      typeof record.stdout === "string" || Buffer.isBuffer(record.stdout)
        ? record.stdout
        : undefined,
    message: typeof record.message === "string" ? record.message : undefined,
  };
}
