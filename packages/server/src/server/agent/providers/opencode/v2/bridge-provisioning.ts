import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic } from "../../../../atomic-file.js";

const PACKAGE = JSON.stringify({
  name: "paseo-managed-bridge",
  private: true,
  type: "module",
  exports: { "./server": "./server.js" },
});

// Exceeds writeFileAtomic's 1,000 ms Windows rename retry budget so a concurrent
// creator has time to finish writing, fsyncing, and renaming package.json.
const MANIFEST_RETRY_BUDGET_MS = 2500;
const FILE_LOCK_RETRY_BUDGET_MS = 2500;
const RETRY_DELAY_MS = 25;
const WINDOWS_LOCK_ERROR_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const POSIX_MANIFEST_RETRY_CODES = new Set(["ENOENT"]);
const WINDOWS_MANIFEST_RETRY_CODES = new Set(["ENOENT", ...WINDOWS_LOCK_ERROR_CODES]);

export interface BridgeProvisioningRuntime {
  platform: NodeJS.Platform;
  mkdir: (dirPath: string, options?: { recursive?: boolean }) => Promise<string | undefined>;
  readTextFile: (filePath: string) => Promise<string>;
  readBinaryFile: (filePath: string) => Promise<Buffer>;
  writeFileAtomic: (filePath: string, data: string | Uint8Array) => Promise<void>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}

const defaultRuntime: BridgeProvisioningRuntime = {
  platform: process.platform,
  mkdir: (dirPath, options) => mkdir(dirPath, options),
  readTextFile: (filePath) => readFile(filePath, "utf8"),
  readBinaryFile: (filePath) => readFile(filePath),
  writeFileAtomic: (filePath, data) => writeFileAtomic(filePath, data),
  now: () => performance.now(),
  sleep: delay,
};

const inFlightProvisions = new Map<string, Promise<void>>();

export function openCodeConfigDirectory(env: NodeJS.ProcessEnv): string {
  return (
    env.OPENCODE_CONFIG_DIR ??
    path.join(env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"), "opencode")
  );
}

export async function hasManagedBridge(configDirectory: string): Promise<boolean> {
  const directory = path.join(configDirectory, "plugins", "paseo-managed-bridge");
  const [manifest, artifact] = await Promise.all([
    readFile(path.join(directory, "package.json"), "utf8").catch(() => ""),
    readFile(path.join(directory, "server.js")).catch(() => undefined),
  ]);
  return isManagedPackage(manifest) && Boolean(artifact?.length);
}

function normalizeLineEndings(content: Buffer): string {
  // Latin-1 maps each byte to a distinct character, preserving all other differences.
  return content.toString("latin1").replaceAll("\r\n", "\n");
}

export async function provisionLocalBridge(
  input: {
    configDirectory: string;
    artifact: string;
  },
  operations: Partial<BridgeProvisioningRuntime> = defaultRuntime,
): Promise<void> {
  const runtime: BridgeProvisioningRuntime =
    operations === defaultRuntime ? defaultRuntime : { ...defaultRuntime, ...operations };
  const directory = path.join(input.configDirectory, "plugins", "paseo-managed-bridge");
  await serializeProvisionForDirectory({
    directory,
    platform: runtime.platform,
    task: async () => {
      await runtime.mkdir(path.dirname(directory), { recursive: true });
      let created = false;
      try {
        await runtime.mkdir(directory);
        created = true;
      } catch (error) {
        if (getErrorCode(error) !== "EEXIST") throw error;
      }
      const manifest = path.join(directory, "package.json");
      if (created) {
        await runtime.writeFileAtomic(manifest, PACKAGE);
      } else if (!isManagedPackage(await readManagedManifest(manifest, runtime))) {
        throw new Error(`Cannot install OpenCode bridge: ${directory} is not managed by Paseo`);
      }
      const artifact = await runtime.readBinaryFile(input.artifact);
      const state = await runtime.readBinaryFile(
        path.join(path.dirname(input.artifact), "state.mjs"),
      );
      const stateTarget = path.join(directory, "state.mjs");
      const existingState = await readOptionalBinaryFile(stateTarget, runtime);
      if (!existingState) {
        await runtime.writeFileAtomic(stateTarget, state);
      } else if (normalizeLineEndings(existingState) !== normalizeLineEndings(state)) {
        throw new Error(`Cannot update OpenCode bridge state module at ${stateTarget}`);
      }
      const target = path.join(directory, "server.js");
      const existing = await readOptionalBinaryFile(target, runtime);
      if (!existing?.equals(artifact)) {
        await runtime.writeFileAtomic(target, artifact);
      }
    },
  });
}

function normalizeDirectoryKey(directory: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(directory);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function serializeProvisionForDirectory({
  directory,
  platform,
  task,
}: {
  directory: string;
  platform: NodeJS.Platform;
  task: () => Promise<void>;
}): Promise<void> {
  const key = normalizeDirectoryKey(directory, platform);
  const previous = inFlightProvisions.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(task);
  inFlightProvisions.set(key, current);
  try {
    await current;
  } finally {
    if (inFlightProvisions.get(key) === current) {
      inFlightProvisions.delete(key);
    }
  }
}

function isManagedPackage(content: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const manifest = value as Record<string, unknown>;
  if (!manifest.exports || typeof manifest.exports !== "object" || Array.isArray(manifest.exports))
    return false;
  const exports = manifest.exports as Record<string, unknown>;
  return (
    manifest.name === "paseo-managed-bridge" &&
    manifest.private === true &&
    manifest.type === "module" &&
    exports["./server"] === "./server.js"
  );
}

async function readManagedManifest(
  file: string,
  runtime: Pick<BridgeProvisioningRuntime, "platform" | "readTextFile" | "now" | "sleep">,
): Promise<string> {
  const retryCodes =
    runtime.platform === "win32" ? WINDOWS_MANIFEST_RETRY_CODES : POSIX_MANIFEST_RETRY_CODES;
  try {
    return await readWithRetry({
      read: () => runtime.readTextFile(file),
      retryCodes,
      budgetMs: MANIFEST_RETRY_BUDGET_MS,
      runtime,
    });
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return "";
    }
    throw error;
  }
}

async function readOptionalBinaryFile(
  file: string,
  runtime: Pick<BridgeProvisioningRuntime, "platform" | "readBinaryFile" | "now" | "sleep">,
): Promise<Buffer | undefined> {
  const retryCodes = runtime.platform === "win32" ? WINDOWS_LOCK_ERROR_CODES : new Set<string>();
  try {
    return await readWithRetry({
      read: () => runtime.readBinaryFile(file),
      retryCodes,
      budgetMs: FILE_LOCK_RETRY_BUDGET_MS,
      runtime,
    });
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function readWithRetry<T>({
  read,
  retryCodes,
  budgetMs,
  runtime,
}: {
  read: () => Promise<T>;
  retryCodes: ReadonlySet<string>;
  budgetMs: number;
  runtime: Pick<BridgeProvisioningRuntime, "now" | "sleep">;
}): Promise<T> {
  const deadline = runtime.now() + budgetMs;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      const code = getErrorCode(error);
      if (code === undefined || !retryCodes.has(code)) {
        throw error;
      }
      const remaining = deadline - runtime.now();
      if (remaining <= 0) {
        throw error;
      }
      await runtime.sleep(Math.min(RETRY_DELAY_MS, remaining));
    }
  }
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}
