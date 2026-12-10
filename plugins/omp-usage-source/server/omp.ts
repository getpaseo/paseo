import type { ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { extname, join } from "node:path";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { z } from "zod";

export const DEFAULT_OMP_USAGE_TIMEOUT_MS = 10_000;
export const DEFAULT_OMP_KILL_GRACE_MS = 1_000;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;

const finiteNumber = z.number().finite();

export const OmpUsageWindowSchema = z.object({
  id: z.string().optional(),
  label: z.string().optional(),
  durationMs: finiteNumber.optional(),
  resetsAt: finiteNumber.optional(),
  resetLabel: z.string().optional(),
});

export const OmpUsageAmountSchema = z.object({
  used: finiteNumber.optional(),
  limit: finiteNumber.optional(),
  remaining: finiteNumber.optional(),
  usedFraction: finiteNumber.optional(),
  remainingFraction: finiteNumber.optional(),
  unit: z.string().optional(),
});

export const OmpUsageScopeSchema = z.object({
  provider: z.string().optional(),
  accountId: z.string().optional(),
  projectId: z.string().optional(),
  orgId: z.string().optional(),
  modelId: z.string().optional(),
  tier: z.string().optional(),
  windowId: z.string().optional(),
  shared: z.boolean().optional(),
  sharedGroup: z.string().optional(),
});

export const OmpUsageLimitSchema = z.object({
  id: z.string().min(1),
  label: z.string().optional(),
  scope: OmpUsageScopeSchema.optional(),
  window: OmpUsageWindowSchema.optional(),
  amount: OmpUsageAmountSchema.optional(),
  status: z.string().optional(),
  notes: z.array(z.string()).optional(),
});

export const OmpUsageReportSchema = z.object({
  provider: z.string().min(1),
  fetchedAt: finiteNumber.optional(),
  limits: z.array(z.unknown()).default([]),
  notes: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const OmpAccountWithoutUsageSchema = z.object({
  provider: z.string().min(1),
  type: z.enum(["oauth", "api_key"]).optional(),
  email: z.string().optional(),
  accountId: z.string().optional(),
  projectId: z.string().optional(),
  orgId: z.string().optional(),
  orgName: z.string().optional(),
  expires: finiteNumber.optional(),
  usageAuthRejected: finiteNumber.optional(),
});

const OmpUsagePayloadEnvelopeSchema = z.object({
  generatedAt: finiteNumber.optional(),
  reports: z.array(z.unknown()),
  accountsWithoutUsage: z.array(z.unknown()).optional(),
});

export type OmpUsageLimit = z.infer<typeof OmpUsageLimitSchema>;
export type OmpUsageReport = Omit<z.infer<typeof OmpUsageReportSchema>, "limits"> & {
  limits: OmpUsageLimit[];
};
export type OmpAccountWithoutUsage = z.infer<typeof OmpAccountWithoutUsageSchema>;

export interface OmpUsagePayload {
  generatedAt?: number;
  reports: OmpUsageReport[];
  accountsWithoutUsage: OmpAccountWithoutUsage[];
}

export type OmpUsageCommandResult =
  | { status: "ok"; payload: OmpUsagePayload }
  | { status: "unavailable" }
  | { status: "malformed"; error: string }
  | { status: "timeout"; error: string }
  | { status: "aborted"; error: string }
  | { status: "error"; error: string };

export interface RunOmpUsageOptions {
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
}

const UNSUPPORTED_USAGE_PATTERN =
  /nonexistent flag|unknown (?:command|flag|option)|unexpected argument|unrecognized (?:option|flag)|no such command|command .* not found|did you mean/i;

const HELP_OUTPUT_PATTERN = /^\s*(?:USAGE|Usage:|Commands:|FLAGS)\b/m;

function isNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "EACCES";
}

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

// On Windows, spawnProcess hands a bare name that is not on PATH to cmd.exe as a possible builtin.
// A missing omp then exits 1 with a localized "is not recognized" message instead of failing the
// spawn with ENOENT, so look the name up the way cmd.exe would before launching it.
function isMissingWindowsCommand(command: string, env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "win32") return false;
  if (/[\\/]/u.test(command) || extname(command)) return false;
  const extensions = (readEnv(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  for (const directory of (readEnv(env, "PATH") ?? "").split(";").filter(Boolean)) {
    for (const extension of extensions) {
      if (statSync(join(directory, command + extension), { throwIfNoEntry: false })?.isFile()) {
        return false;
      }
    }
  }
  return true;
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

function isUnsupportedUsageOutput(stderr: string, stdout: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  return UNSUPPORTED_USAGE_PATTERN.test(combined) || HELP_OUTPUT_PATTERN.test(combined);
}

export function parseOmpUsagePayload(raw: string): OmpUsageCommandResult {
  const trimmed = raw.trim();
  if (!trimmed) return { status: "unavailable" };
  if (!trimmed.startsWith("{") && HELP_OUTPUT_PATTERN.test(trimmed)) {
    return { status: "unavailable" };
  }
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return { status: "malformed", error: "Oh My Pi returned invalid usage JSON." };
  }
  const envelope = OmpUsagePayloadEnvelopeSchema.safeParse(json);
  if (!envelope.success) {
    return { status: "malformed", error: "Oh My Pi returned an unexpected usage payload." };
  }
  const reports: OmpUsageReport[] = [];
  for (const entry of envelope.data.reports) {
    const parsedReport = OmpUsageReportSchema.safeParse(entry);
    if (!parsedReport.success) continue;
    const limits: OmpUsageLimit[] = [];
    for (const rawLimit of parsedReport.data.limits) {
      const parsedLimit = OmpUsageLimitSchema.safeParse(rawLimit);
      if (parsedLimit.success) limits.push(parsedLimit.data);
    }
    reports.push({ ...parsedReport.data, limits });
  }
  const accountsWithoutUsage: OmpAccountWithoutUsage[] = [];
  for (const entry of envelope.data.accountsWithoutUsage ?? []) {
    const parsedAccount = OmpAccountWithoutUsageSchema.safeParse(entry);
    if (parsedAccount.success) accountsWithoutUsage.push(parsedAccount.data);
  }
  return {
    status: "ok",
    payload: {
      generatedAt: envelope.data.generatedAt,
      reports,
      accountsWithoutUsage,
    },
  };
}

function signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    void terminateProcess(child, "SIGKILL").catch(() => undefined);
    return;
  }
  if (child.pid !== undefined) {
    try {
      // Negative PID signals the entire process group created by `detached: true`,
      // including grandchildren left alive after a wrapper launcher exits.
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

function stopChild(
  child: ChildProcess,
  killGraceMs: number,
  onForceTimer: (timer: ReturnType<typeof setTimeout>) => void,
): void {
  if (process.platform === "win32") {
    signalProcessTree(child, "SIGKILL");
    return;
  }
  signalProcessTree(child, "SIGTERM");
  // Do not gate on `child.exitCode`: a wrapper launcher may exit on SIGTERM while a
  // grandchild in the same process group stays alive and keeps stdout open.
  const forceTimer = setTimeout(() => {
    signalProcessTree(child, "SIGKILL");
  }, killGraceMs);
  forceTimer.unref?.();
  onForceTimer(forceTimer);
}

function classifyExitOutcome(options: {
  aborted: boolean;
  timedOut: boolean;
  overflowed: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}): OmpUsageCommandResult {
  if (options.aborted) {
    return { status: "aborted", error: "Oh My Pi usage command was aborted." };
  }
  if (options.timedOut) {
    return { status: "timeout", error: "Oh My Pi usage command timed out." };
  }
  if (options.overflowed) {
    return { status: "error", error: "Oh My Pi usage output exceeded the maximum size." };
  }
  if (options.code !== 0) {
    if (isUnsupportedUsageOutput(options.stderr, options.stdout)) {
      return { status: "unavailable" };
    }
    return {
      status: "error",
      error:
        firstLine(options.stderr) ||
        firstLine(options.stdout) ||
        `Oh My Pi usage command exited with code ${options.code ?? "unknown"}.`,
    };
  }
  return parseOmpUsagePayload(options.stdout);
}

/** Runs `omp usage --json` with bounded runtime, output caps, and safe child teardown. */
export async function runOmpUsageCommand(
  launch: ProviderLaunch,
  options: RunOmpUsageOptions = {},
): Promise<OmpUsageCommandResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OMP_USAGE_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_OMP_KILL_GRACE_MS;
  const signal = options.signal;

  if (signal?.aborted) {
    return { status: "aborted", error: "Oh My Pi usage command was aborted." };
  }

  if (isMissingWindowsCommand(launch.command, launch.env)) return { status: "unavailable" };

  let child: ChildProcess;
  try {
    child = spawnProcess(launch.command, [...launch.args, "usage", "--json"], {
      env: { ...launch.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      // Own a process group on POSIX so timeout/abort terminates wrapped command trees.
      detached: process.platform !== "win32",
    });
  } catch (error) {
    if (isNotFoundError(error)) return { status: "unavailable" };
    return {
      status: "error",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;
  let aborted = false;
  let overflowed = false;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    stopChild(child, killGraceMs, (timer) => {
      forceKillTimer = timer;
    });
  };

  const onAbort = () => {
    aborted = true;
    stop();
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  timeoutTimer.unref?.();

  signal?.addEventListener("abort", onAbort, { once: true });

  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > MAX_STDOUT_BYTES) {
      overflowed = true;
      stop();
      return;
    }
    stdoutChunks.push(chunk);
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return;
    const remaining = MAX_STDERR_BYTES - stderrBytes;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    stderrBytes += slice.length;
    stderrChunks.push(slice);
  });

  try {
    return await new Promise<OmpUsageCommandResult>((resolve) => {
      child.once("error", (error) => {
        resolve(
          isNotFoundError(error)
            ? { status: "unavailable" }
            : { status: "error", error: error.message },
        );
      });

      child.once("close", (code) => {
        resolve(
          classifyExitOutcome({
            aborted,
            timedOut,
            overflowed,
            code,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          }),
        );
      });
    });
  } finally {
    clearTimeout(timeoutTimer);
    if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
    signal?.removeEventListener("abort", onAbort);
    if (aborted || timedOut || overflowed) {
      signalProcessTree(child, "SIGKILL");
    }
  }
}
