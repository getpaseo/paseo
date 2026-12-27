import { stat } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderInstallationLaunch, ProviderLaunch } from "@getpaseo/plugin/server/provider";

const VERSION_CACHE_LIMIT = 32;

const agyVersionCache = new Map<string, string>();
const agyVersionInFlight = new Map<string, Promise<string | undefined>>();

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

export async function agyLaunchCacheKey(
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
  signal?: AbortSignal,
): Promise<string | undefined> {
  return execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
  });
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const settle = (callback: () => void) => {
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    promise.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    );
  });
}

/** The release `agy --version` reports, or its first line when it names no release. */
export async function readAgyVersion(
  launch: Pick<ProviderInstallationLaunch, "command" | "args" | "env">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  // The launch ends with the `acp` subcommand and its flags; the version comes from the CLI itself.
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const cacheKey = await agyLaunchCacheKey(launch, prefix);
  signal?.throwIfAborted();
  if (cacheKey === null) {
    return probeAgyVersion(launch, prefix, signal);
  }
  const cached = agyVersionCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let inFlight = agyVersionInFlight.get(cacheKey);
  if (!inFlight) {
    // Never pass one caller's signal into the shared command; each waiter races its own signal.
    const run = probeAgyVersion(launch, prefix)
      .then((version) => {
        // An empty answer is a failed probe, not a property of the binary, so the next check asks again.
        if (version !== undefined) {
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
  return raceWithAbort(inFlight, signal);
}
