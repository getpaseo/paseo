import { stat } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";

type Launch = Pick<ProviderLaunch, "command" | "args" | "env">;
type Version = readonly [number, number, number];

const VERSION_CACHE_LIMIT = 32;

const versionCache = new Map<string, string>();
const versionInFlight = new Map<string, Promise<string | undefined>>();

/** Sessions run `agy acp` plus any flags. Every other subcommand replaces `acp` and what follows. */
export function agyArgs(launch: Pick<Launch, "args">, args: readonly string[]): string[] {
  const acp = launch.args.indexOf("acp");
  return [...(acp === -1 ? launch.args : launch.args.slice(0, acp)), ...args];
}

function parseVersion(text: string): Version | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Null when either text names no `x.y.z` release. */
export function isAtLeast(actual: string, minimum: string): boolean | null {
  const left = parseVersion(actual);
  const right = parseVersion(minimum);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    if (left[index]! !== right[index]!) return left[index]! > right[index]!;
  }
  return true;
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

async function versionCacheKey(launch: Launch): Promise<string | null> {
  const binarySignature = await statSignature(launch.command);
  if (!binarySignature) return null;
  const prefix = agyArgs(launch, []);
  // Wrappers or test harnesses may invoke `[node, script.cjs, "acp"]`; include the script stat
  // when the first prefix arg points to an existing file so edits invalidate the cache.
  const scriptSignature = prefix[0] ? await statSignature(prefix[0]) : null;
  return JSON.stringify([launch.command, binarySignature, prefix, scriptSignature]);
}

/** The release `agy --version` reports, or its first line when it names no release. */
export async function readAgyVersion(
  launch: Launch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const cacheKey = await versionCacheKey(launch);
  if (cacheKey !== null) {
    const cached = versionCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const existing = versionInFlight.get(cacheKey);
    if (existing) return existing;
  }
  const run = execCommand(launch.command, agyArgs(launch, ["--version"]), {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
    signal,
  }).then(({ stdout }) => {
    const firstLine = stdout.trim().split("\n")[0]?.trim();
    const version = /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
    // An empty answer is a failed probe, not a property of the binary, so the next check asks again.
    if (cacheKey !== null && version !== undefined) {
      if (versionCache.size >= VERSION_CACHE_LIMIT) versionCache.clear();
      versionCache.set(cacheKey, version);
    }
    return version;
  });
  if (cacheKey === null) return run;
  versionInFlight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (versionInFlight.get(cacheKey) === run) versionInFlight.delete(cacheKey);
  }
}
