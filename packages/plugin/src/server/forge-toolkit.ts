import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import {
  ForgeAuthenticationError,
  ForgeCommandError,
  type ForgeCommandFailureParams,
} from "../forge.js";
import { execCommand as execServerCommand } from "./process.js";
import { isWindowsCommandScript } from "./process-internal/windows-command.js";

export { parseGitRemoteLocation, type GitRemoteLocation } from "@getpaseo/protocol/git-remote";

const RUNTIME_CONTROL_ENV_KEYS = [
  "PASEO_NODE_ENV",
  "PASEO_DESKTOP_MANAGED",
  "PASEO_SUPERVISED",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "ESBUILD_BINARY_PATH",
] as const;
const WINDOWS_CMD_META = /([()\][%!^"`<>&|;, *?])/gu;

type ProcessEnvRecord = Record<string, string | undefined>;
export interface ExecCommandOptions {
  cwd?: string;
  envOverlay?: ProcessEnvRecord;
  maxBuffer?: number;
  timeout?: number;
  shell?: boolean | string;
}
export interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export function createExternalProcessEnv(
  baseEnv: ProcessEnvRecord,
  envOverlay: ProcessEnvRecord = {},
): NodeJS.ProcessEnv {
  const env: ProcessEnvRecord = { ...baseEnv, ...envOverlay };
  for (const key of RUNTIME_CONTROL_ENV_KEYS) delete env[key];
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
  return env;
}

export function shouldUseWindowsShell(
  command: string,
  requestedShell?: boolean | string,
): boolean | string {
  if (isWindowsCommandScript(command)) return true;
  if (requestedShell !== undefined) return requestedShell;
  return process.platform === "win32" && !/[\\/]/u.test(command) && !path.extname(command);
}

const escapeCmdMeta = (value: string, twice: boolean) => {
  const escaped = value.replace(WINDOWS_CMD_META, "^$1");
  return twice ? escaped.replace(WINDOWS_CMD_META, "^$1") : escaped;
};

export const quoteWindowsCommand = (command: string): string =>
  process.platform === "win32" ? escapeCmdMeta(path.normalize(command), false) : command;

export function quoteWindowsArgument(argument: string, doubleEscapeMetaCharacters = false): string {
  if (process.platform !== "win32") return argument;
  const quoted = argument
    .replace(/(\\*)"/gu, (_m, slashes: string) => `${slashes}${slashes}\\"`)
    .replace(/\\+$/u, (slashes) => `${slashes}${slashes}`);
  return escapeCmdMeta(`"${quoted}"`, doubleEscapeMetaCharacters);
}

export async function execCommand(
  command: string,
  args: string[],
  options: ExecCommandOptions = {},
): Promise<ExecCommandResult> {
  const { stdout, stderr } = await execServerCommand(command, args, {
    cwd: options.cwd,
    env: createExternalProcessEnv(process.env, options.envOverlay),
    maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
    timeout: options.timeout,
    shell: options.shell,
  });
  return { stdout, stderr };
}

export async function findExecutable(name: string): Promise<string | null> {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const extensions =
    process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, `${trimmed}${ext}`);
      try {
        await access(candidate, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return null;
}

export const runGitCommand = (args: string[], options: { cwd: string }) =>
  execCommand("git", args, { cwd: options.cwd });

export interface CliCommandErrorShape extends Error {
  stderr: string;
}
export interface ForgeCliRunnerOptions {
  cwd: string;
  binaryPath?: string;
  envOverlay?: Record<string, string>;
}
export type ForgeCliRunnerResult = ExecCommandResult;
export interface CreateForgeCliRunnerOptions {
  binary: string;
  envOverlay: Record<string, string>;
  timeoutMs: number;
  isAuthFailureText: (text: string) => boolean;
  errorClasses: {
    isAlreadyClassified: (error: unknown) => boolean;
    isCommandError: (error: unknown) => error is CliCommandErrorShape;
    createAuthError: (stderr: string) => Error;
    createMissingError: () => Error;
    createCommandError: (params: ForgeCommandFailureParams) => Error;
  };
}

function parseJsonWithSchema<T>(
  sourceName: string,
  text: string,
  schema: z.ZodType<T>,
  createError: (stderr: string) => Error,
  emptyAsUndefined = false,
): T {
  let data: unknown;
  if (emptyAsUndefined && text.trim().length === 0) {
    data = undefined;
  } else {
    try {
      data = JSON.parse(text);
    } catch {
      throw createError(`${sourceName} did not return valid JSON (${text.length} bytes)`);
    }
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw createError(
      `${sourceName} JSON did not match the expected schema: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

function readCommandFailure(error: unknown) {
  const r = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  let stderr = "";
  if (typeof r?.stderr === "string") stderr = r.stderr;
  else if (Buffer.isBuffer(r?.stderr)) stderr = r.stderr.toString("utf8");
  let message = String(error);
  if (typeof r?.message === "string") message = r.message;
  else if (r) message = "";
  return {
    code: r?.code,
    killed: r?.killed === true,
    exitCode: typeof r?.code === "number" ? r.code : null,
    stderr,
    message,
  };
}

export function createForgeCliRunner(options: CreateForgeCliRunnerOptions) {
  return {
    run: (args: string[], runOptions: ForgeCliRunnerOptions) =>
      execCommand(runOptions.binaryPath ?? options.binary, args, {
        cwd: runOptions.cwd,
        envOverlay: { ...options.envOverlay, ...runOptions.envOverlay },
        maxBuffer: 10 * 1024 * 1024,
        timeout: options.timeoutMs,
      }),
    normalizeError(
      error: unknown,
      context: { args: string[]; cwd: string; timeoutMs?: number },
    ): Error {
      if (options.errorClasses.isAlreadyClassified(error)) return error as Error;
      if (options.errorClasses.isCommandError(error)) {
        return options.isAuthFailureText(error.stderr)
          ? options.errorClasses.createAuthError(error.stderr)
          : error;
      }
      const f = readCommandFailure(error);
      if (f.code === "ENOENT") return options.errorClasses.createMissingError();
      if (options.isAuthFailureText(f.stderr) || options.isAuthFailureText(f.message)) {
        return options.errorClasses.createAuthError(f.stderr);
      }
      const timeoutMs = context.timeoutMs ?? options.timeoutMs;
      const fallback = f.killed
        ? `${options.binary} was terminated before completing (timed out after ${timeoutMs}ms or exceeded the output limit)`
        : `${options.binary} command failed without stderr`;
      return options.errorClasses.createCommandError({
        args: context.args,
        cwd: context.cwd,
        exitCode: f.killed ? null : f.exitCode,
        stderr: f.stderr || fallback,
      });
    },
  };
}

export function createCachedCliPathResolver(
  resolve: () => Promise<string | null>,
): () => Promise<string | null> {
  let pending: Promise<string | null> | null = null;
  return () => {
    if (pending) return pending;
    const current: Promise<string | null> = resolve().then(
      (p) => (p === null && pending === current && (pending = null), p),
      (err: unknown) => {
        if (pending === current) pending = null;
        throw err;
      },
    );
    return (pending = current);
  };
}

export const parseCliJsonOutput = <T>(options: {
  commandName: string;
  args: string[];
  cwd: string;
  stdout: string;
  schema: z.ZodType<T>;
  createCommandError: (params: ForgeCommandFailureParams) => Error;
}): T =>
  parseJsonWithSchema(options.commandName, options.stdout, options.schema, (stderr) =>
    options.createCommandError({ args: options.args, cwd: options.cwd, exitCode: null, stderr }),
  );

export async function defaultResolveRemoteUrl(cwd: string): Promise<string | null> {
  try {
    return (
      (await runGitCommand(["config", "--get", "remote.origin.url"], { cwd })).stdout.trim() || null
    );
  } catch {
    return null;
  }
}

export function redactCommandArgs(
  args: readonly string[],
  options: { sensitiveFlags: Iterable<string>; placeholder?: string },
): string[] {
  const sensitive = new Set(options.sensitiveFlags);
  const placeholder = options.placeholder ?? "<redacted>";
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    const eq = arg.indexOf("=");
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (!sensitive.has(flag)) out.push(arg);
    else if (eq >= 0) out.push(`${flag}=${placeholder}`);
    else {
      out.push(flag);
      if (i + 1 < args.length) {
        out.push(placeholder);
        i += 1;
      }
    }
  }
  return out;
}

export type ForgeHttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type ForgeHttpQuery = Record<string, string | number | boolean | null | undefined>;
export interface ForgeHttpRawRequest {
  cwd: string;
  path: string;
  method?: ForgeHttpMethod;
  query?: ForgeHttpQuery;
  body?: unknown;
  headers?: Record<string, string>;
  redactQueryKeys?: readonly string[];
}
export interface ForgeHttpRequest<T> extends ForgeHttpRawRequest {
  schema: z.ZodType<T>;
}
export interface ForgeHttpResponse {
  status: number;
  headers: Headers;
  text: string;
}
export interface CreateForgeHttpClientOptions {
  brand: string;
  baseUrl: string;
  resolveToken: () => Promise<string | null>;
  applyToken?: (token: string, request: { url: URL; headers: Headers }) => void;
  timeoutMs?: number;
  userAgent?: string;
  isAuthFailureStatus?: (status: number) => boolean;
  fetchImpl?: typeof fetch;
}
export interface ForgeHttpClient {
  request<T>(request: ForgeHttpRequest<T>): Promise<T>;
  send(request: ForgeHttpRawRequest): Promise<ForgeHttpResponse>;
}

export function createForgeHttpClient(options: CreateForgeHttpClientOptions): ForgeHttpClient {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const isAuth = options.isAuthFailureStatus ?? ((s: number) => s === 401 || s === 403);
  const applyToken =
    options.applyToken ??
    ((token: string, req: { headers: Headers }) =>
      req.headers.set("authorization", `Bearer ${token}`));
  let binary = options.baseUrl;
  try {
    binary = new URL(options.baseUrl).host;
  } catch {}
  const label = { brand: options.brand, binary, kind: "request" as const };

  const commandError = (req: ForgeHttpRawRequest, exitCode: number | null, stderr: string) => {
    const redact = new Set(req.redactQueryKeys ?? []);
    const q = Object.entries(req.query ?? {})
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${redact.has(k) ? "<redacted>" : String(v)}`)
      .join("&");
    return new ForgeCommandError(label, {
      args: [req.method ?? "GET", q ? `${req.path}?${q}` : req.path],
      cwd: req.cwd,
      exitCode,
      stderr,
    });
  };

  async function send(req: ForgeHttpRawRequest): Promise<ForgeHttpResponse> {
    const token = await options.resolveToken();
    if (!token)
      throw new ForgeAuthenticationError(`${options.brand} has no access token configured`, {
        stderr: "",
      });
    const url = buildUrl(options.baseUrl, req.path, req.query);
    const headers = new Headers({ accept: "application/json", ...req.headers });
    if (options.userAgent) headers.set("user-agent", options.userAgent);
    let body: string | undefined;
    if (req.body !== undefined) {
      body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    applyToken(token, { url, headers });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await (options.fetchImpl ?? globalThis.fetch)(url, {
        method: req.method ?? "GET",
        headers,
        ...(body === undefined ? {} : { body }),
        signal: controller.signal,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw commandError(
        req,
        null,
        controller.signal.aborted
          ? `${options.brand} request timed out after ${timeoutMs}ms`
          : detail,
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text().catch(() => "");
    if (isAuth(response.status)) {
      throw new ForgeAuthenticationError(
        `${options.brand} rejected the request (HTTP ${response.status})`,
        {
          stderr: text,
        },
      );
    }
    if (!response.ok) throw commandError(req, response.status, text || `HTTP ${response.status}`);
    return { status: response.status, headers: response.headers, text };
  }

  return {
    send,
    async request<T>(req: ForgeHttpRequest<T>): Promise<T> {
      const response = await send(req);
      return parseJsonWithSchema(
        options.brand,
        response.text,
        req.schema,
        (stderr) => commandError(req, response.status, stderr),
        true,
      );
    },
  };
}

export function resolveTokenFromEnv(
  names: readonly string[],
  env: Record<string, string | undefined> = process.env,
): string | null {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

export function buildUrl(baseUrl: string, reqPath: string, query?: ForgeHttpQuery): URL {
  const url = new URL(
    reqPath.replace(/^\/+/u, ""),
    baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
  );
  for (const [k, v] of Object.entries(query ?? {}))
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  return url;
}

export interface ForgePageGuard {
  assertProgress(input: { itemCount: number; pageKeys: readonly string[] }): void;
  hasNextPage(input: {
    itemCount: number;
    page: number;
    visited: number;
    total: number | undefined;
  }): boolean;
}
export interface CreateForgePageGuardOptions {
  brand: string;
  pageSize: number;
  maxContinuationsWithoutTotal?: number;
}

export function createForgePageGuard(options: CreateForgePageGuardOptions): ForgePageGuard {
  const max = options.maxContinuationsWithoutTotal ?? 100;
  const seen = new Set<string>();
  return {
    assertProgress({ itemCount, pageKeys }) {
      if (itemCount < options.pageSize) return;
      const fp = JSON.stringify(pageKeys);
      if (seen.has(fp))
        throw new Error(`${options.brand} pagination repeated a full page without making progress`);
      seen.add(fp);
    },
    hasNextPage({ itemCount, page, visited, total }) {
      if (itemCount < options.pageSize) return false;
      if (total !== undefined) return visited < total;
      if (page > max)
        throw new Error(`${options.brand} pagination exceeded ${max} continuations without total`);
      return true;
    },
  };
}
