import { stat } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderInstallationLaunch, ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { findAcpSubcommandIndex } from "./launch.js";

const VERSION_CACHE_LIMIT = 32;
const VERSION_PROBE_TIMEOUT_MS = 5000;

const agyVersionCache = new Map<string, string>();
const agyVersionInFlight = new Map<string, Promise<string | undefined>>();

export interface AgyLaunchInspection {
  cacheKey: string | null;
  prefix: readonly string[];
  version: string | undefined;
  error?: unknown;
}

/** Arguments configured before `acp`, or all arguments when `acp` is absent. */
export function agyPrefixArgs(args: readonly string[]): readonly string[] {
  const acp = findAcpSubcommandIndex(args);
  return acp === -1 ? args : args.slice(0, acp);
}

/**
 * True only when `launch` invokes the `agy` executable directly with no extra arguments before
 * `acp`, so appending `update` targets the CLI's own updater instead of a wrapper or flag.
 */
export function isDirectAgyLaunch(launch: Pick<ProviderLaunch, "command" | "args">): boolean {
  const command = launch.command.trim();
  if (!command) return false;
  const base = command.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  const stem = base.replace(/\.(?:exe|cmd|bat|ps1)$/, "");
  return stem === "agy" && agyPrefixArgs(launch.args).length === 0;
}

/** Drop cached and in-flight version probes so post-update reads always re-probe the binary. */
export function invalidateAgyVersionCache(): void {
  agyVersionCache.clear();
  agyVersionInFlight.clear();
}

export function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index]! !== minimum[index]!) return actual[index]! > minimum[index]!;
  }
  return true;
}

function pathEnvValue(env: Readonly<Record<string, string | undefined>>): string | null {
  if (env.PATH !== undefined) return env.PATH;
  const entry = Object.entries(env).find(([key]) => key.toLowerCase() === "path");
  return entry?.[1] ?? null;
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

async function agyLaunchCacheKey(
  launch: Pick<ProviderLaunch, "command" | "args" | "env">,
  prefix: readonly string[],
): Promise<string | null> {
  const binarySignature = await statSignature(launch.command);
  if (!binarySignature) return null;
  // Wrappers or test harnesses may invoke `[node, script.cjs, "acp"]`; include the script stat
  // when the first prefix arg points to an existing file so edits invalidate the cache.
  const scriptSignature = prefix[0] ? await statSignature(prefix[0]) : null;
  return JSON.stringify([
    launch.command,
    binarySignature,
    prefix,
    pathEnvValue(launch.env),
    scriptSignature,
  ]);
}

function probeAgyVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  prefix: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  return execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: timeoutMs,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
  });
}

function raceWithWaiter<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): Promise<T> {
  if (!signal && timeoutMs === undefined) return promise;
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal!.reason);
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        cleanup();
        reject(new Error(`agy --version timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    const settle = (callback: () => void) => {
      cleanup();
      callback();
    };
    promise.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    );
  });
}

/**
 * Inspect the `agy` launch once, returning both its binary/env identity key and version probe
 * outcome so callers share one stat pass even when version probing fails.
 */
export async function inspectAgyLaunch(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AgyLaunchInspection> {
  const { signal, timeoutMs } = options;
  signal?.throwIfAborted();
  // The launch ends with the `acp` subcommand and its flags; the version comes from the CLI itself.
  const prefix = agyPrefixArgs(launch.args);
  const cacheKey = await agyLaunchCacheKey(launch, prefix);
  signal?.throwIfAborted();
  if (cacheKey === null) {
    try {
      const version = await probeAgyVersion(
        launch,
        prefix,
        Math.min(VERSION_PROBE_TIMEOUT_MS, timeoutMs ?? VERSION_PROBE_TIMEOUT_MS),
        signal,
      );
      return { cacheKey, prefix, version };
    } catch (error) {
      return { cacheKey, prefix, version: undefined, error };
    }
  }
  const cached = agyVersionCache.get(cacheKey);
  if (cached !== undefined) return { cacheKey, prefix, version: cached };
  let inFlight = agyVersionInFlight.get(cacheKey);
  if (!inFlight) {
    // Never pass one caller's signal or budget into the shared command; each waiter races its own.
    const run = probeAgyVersion(launch, prefix, VERSION_PROBE_TIMEOUT_MS)
      .then((version) => {
        // An empty answer is a failed probe, not a property of the binary, so the next check asks again.
        // Skip caching when invalidateAgyVersionCache() cleared or replaced this in-flight probe.
        if (version !== undefined && agyVersionInFlight.get(cacheKey) === run) {
          if (agyVersionCache.size >= VERSION_CACHE_LIMIT) agyVersionCache.clear();
          agyVersionCache.set(cacheKey, version);
        }
        return version;
      })
      .finally(() => {
        if (agyVersionInFlight.get(cacheKey) === run) agyVersionInFlight.delete(cacheKey);
      });
    agyVersionInFlight.set(cacheKey, run);
    inFlight = run;
  }
  try {
    const version = await raceWithWaiter(inFlight, signal, timeoutMs);
    return { cacheKey, prefix, version };
  } catch (error) {
    return { cacheKey, prefix, version: undefined, error };
  }
}

/** The release `agy --version` reports, or its first line when it names no release. */
export async function readAgyVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const inspection = await inspectAgyLaunch(launch, { signal });
  if (inspection.error !== undefined) throw inspection.error;
  return inspection.version;
}
