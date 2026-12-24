import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { access, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensurePrivateDirectory } from "../server/private-files.js";
import { listTerminalWorkerRecords, terminalWorkerDirectory } from "./terminal-worker-record.js";

// A terminal worker outlives the installation that started it. An npm or desktop update
// replaces that installation's files, so a worker launched from them would fail its next
// terminal create (node-pty's spawn-helper, the zsh integration). A built daemon therefore
// copies the worker bundle, its shell integration, the libghostty-vt WASM and node-pty into
// $PASEO_HOME/terminal-worker/runtime-<paseoVersion>-<content hash>-<attempt>/ and launches
// the worker from there. The hash keeps two builds of one version (a local rebuild) from
// sharing a copy; the random attempt suffix avoids clashing with a locked failed attempt
// without renaming a directory. Unused copies are removed once past the 10-minute grace
// window. Dev runs (.ts source) launch from source and copy nothing.

export const TERMINAL_WORKER_BUNDLE_NAME = "terminal-worker.mjs";
// Written last into a finished copy; a directory without it is still being copied or was
// interrupted. The marker, not a rename into place, is what publishes a copy: Windows will
// not rename a directory while a virus scanner holds a file in it.
const RUNTIME_MARKER = "paseo-terminal-worker-runtime.json";
const RUNTIME_PREFIX = "runtime-";
// libghostty-vt's binaries, beside the bundle. An upgrade that changes them must not reuse a copy.
const GHOSTTY_WASM_DIRECTORY = "wasm";
// A copy prune has taken out of use and is deleting. Nothing can launch from it, so it needs no
// grace window. It starts with .tmp- because older daemons delete leftovers by that prefix.
const REMOVED_PREFIX = ".tmp-removed-";
const CURRENT_RUNTIME_DIRECTORY = /^runtime-[A-Za-z0-9._-]+-[0-9a-f]{12}-[0-9a-f]{8}$/;
// Finished copies written by older daemons (<= 0.20.1); pruned only when RUNTIME_MARKER exists.
const LEGACY_RUNTIME_DIRECTORY = /^[A-Za-z0-9._-]+-[0-9a-f]{12}$/;
// Staging directories from older daemons (.tmp-<runtimeName>-<uuid>), pruned only once stale.
const LEGACY_TEMP_DIRECTORY =
  /^\.tmp-[A-Za-z0-9._-]+-[0-9a-f]{12}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Wait before pruning an unused copy so neither an in-progress copy nor a copy published
// between reading worker records and listing directories can be removed out from under a launch.
const RUNTIME_PRUNE_GRACE_MS = 10 * 60 * 1000;

export class TerminalWorkerRuntimeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TerminalWorkerRuntimeError";
  }
}

/** What the launcher runs: the worker script, the node flags it needs, and the copy it is in. */
export interface TerminalWorkerEntry {
  scriptPath: string;
  execArgv: string[];
  /** The copy's directory name under terminal-worker/, or null when run from source. */
  runtime: string | null;
}

function sourceExecArgv(): string[] {
  const loaderUrl = new URL("./terminal-ts-loader.mjs", import.meta.url).href;
  const importSource = [
    'import { register } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `register(${JSON.stringify(loaderUrl)}, pathToFileURL("./"));`,
  ].join(" ");
  return [
    "--experimental-strip-types",
    "--import",
    `data:text/javascript,${encodeURIComponent(importSource)}`,
  ];
}

/**
 * The entry a daemon launches its worker from: the source file in dev, otherwise a copy of the
 * built bundle in this home, prepared on demand.
 */
export function resolveTerminalWorkerEntry(input: {
  paseoHome: string;
  paseoVersion: string;
}): TerminalWorkerEntry {
  if (import.meta.url.endsWith(".ts")) {
    return {
      scriptPath: fileURLToPath(new URL("./terminal-worker-process.ts", import.meta.url)),
      execArgv: sourceExecArgv(),
      runtime: null,
    };
  }
  const bundleDirectory = fileURLToPath(new URL("../terminal-worker/", import.meta.url));
  if (!existsSync(path.join(bundleDirectory, TERMINAL_WORKER_BUNDLE_NAME))) {
    throw new TerminalWorkerRuntimeError(
      `The terminal worker bundle is missing from ${bundleDirectory}; rebuild @getpaseo/server (npm run build).`,
    );
  }
  const require = createRequire(import.meta.url);
  const nodePtyDirectory = path.dirname(require.resolve("node-pty/package.json"));
  return prepareTerminalWorkerRuntime({
    paseoHome: input.paseoHome,
    paseoVersion: input.paseoVersion,
    bundleDirectory,
    nodePtyDirectory,
  });
}

function runtimeKeyPrefix(input: {
  paseoVersion: string;
  bundleDirectory: string;
  nodePtyDirectory: string;
}): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(path.join(input.bundleDirectory, TERMINAL_WORKER_BUNDLE_NAME)));
  // Whatever the build copies into wasm/ takes part, so a new asset invalidates the cache too.
  const wasmDirectory = path.join(input.bundleDirectory, GHOSTTY_WASM_DIRECTORY);
  for (const file of readdirSync(wasmDirectory).sort()) {
    hash.update(file);
    hash.update(readFileSync(path.join(wasmDirectory, file)));
  }
  hash.update(readFileSync(path.join(input.nodePtyDirectory, "package.json")));
  hash.update(`${process.platform}-${process.arch}`);
  const version = input.paseoVersion.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
  return `${RUNTIME_PREFIX}${version}-${hash.digest("hex").slice(0, 12)}-`;
}

function runtimeEntry(root: string, name: string): TerminalWorkerEntry {
  return {
    scriptPath: path.join(root, name, TERMINAL_WORKER_BUNDLE_NAME),
    execArgv: [],
    runtime: name,
  };
}

function findCompleteRuntime(root: string, keyPrefix: string): string | null {
  const candidates: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(keyPrefix) || !CURRENT_RUNTIME_DIRECTORY.test(entry.name)) {
      continue;
    }
    candidates.push(entry.name);
  }
  candidates.sort();
  for (const name of candidates) {
    if (isCompleteRuntime(path.join(root, name))) return name;
  }
  return null;
}

// Plain fs calls on purpose: inside the desktop app the sources live in app.asar, which
// Electron's fs reads transparently but newer helpers like cpSync do not.
function copyTree(
  source: string,
  destination: string,
  writeFile: (filePath: string, data: string | Buffer) => void,
): void {
  const sourceStat = statSync(source);
  if (sourceStat.isDirectory()) {
    mkdirSync(destination, { recursive: true });
    for (const name of readdirSync(source)) {
      copyTree(path.join(source, name), path.join(destination, name), writeFile);
    }
    return;
  }
  writeFile(destination, readFileSync(source));
  // Keeps node-pty's spawn-helper executable.
  chmodSync(destination, sourceStat.mode & 0o777);
}

function copyNodePty(
  source: string,
  destination: string,
  writeFile: (filePath: string, data: string | Buffer) => void,
): void {
  mkdirSync(destination, { recursive: true });
  copyTree(path.join(source, "package.json"), path.join(destination, "package.json"), writeFile);
  copyTree(path.join(source, "lib"), path.join(destination, "lib"), writeFile);
  const native = [
    path.join("build", "Release"),
    path.join("prebuilds", `${process.platform}-${process.arch}`),
  ].filter((relative) => existsSync(path.join(source, relative)));
  if (native.length === 0) {
    throw new TerminalWorkerRuntimeError(
      `node-pty at ${source} has no native build for ${process.platform}-${process.arch}`,
    );
  }
  for (const relative of native) {
    copyTree(path.join(source, relative), path.join(destination, relative), writeFile);
  }
}

function cleanupAbandonedAttempts(root: string, keyPrefix: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(keyPrefix) || !CURRENT_RUNTIME_DIRECTORY.test(entry.name)) {
      continue;
    }
    const directory = path.join(root, entry.name);
    if (isCompleteRuntime(directory)) continue;
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Leave locked abandoned attempts for a later prepare or prune once stale.
    }
  }
}

function isCompleteRuntime(directory: string): boolean {
  return existsSync(path.join(directory, RUNTIME_MARKER));
}

export interface PrepareTerminalWorkerRuntimeInput {
  paseoHome: string;
  paseoVersion: string;
  bundleDirectory: string;
  nodePtyDirectory: string;
  writeFile?: (filePath: string, data: string | Buffer) => void;
}

/**
 * Copies the worker bundle, its shell integration, the libghostty-vt WASM and node-pty into this
 * home, unless a finished copy of the same content is already there. Returns the entry to launch
 * from the copy.
 */
export function prepareTerminalWorkerRuntime(
  input: PrepareTerminalWorkerRuntimeInput,
): TerminalWorkerEntry {
  const root = terminalWorkerDirectory(input.paseoHome);
  ensurePrivateDirectory(root);
  const keyPrefix = runtimeKeyPrefix(input);
  const existing = findCompleteRuntime(root, keyPrefix);
  if (existing) return runtimeEntry(root, existing);
  cleanupAbandonedAttempts(root, keyPrefix);

  const name = `${keyPrefix}${randomBytes(4).toString("hex")}`;
  const directory = path.join(root, name);
  const writeFile = input.writeFile ?? writeFileSync;
  let created = false;
  try {
    mkdirSync(directory);
    created = true;
    copyTree(
      path.join(input.bundleDirectory, TERMINAL_WORKER_BUNDLE_NAME),
      path.join(directory, TERMINAL_WORKER_BUNDLE_NAME),
      writeFile,
    );
    copyTree(
      path.join(input.bundleDirectory, "shell-integration"),
      path.join(directory, "shell-integration"),
      writeFile,
    );
    copyTree(
      path.join(input.bundleDirectory, GHOSTTY_WASM_DIRECTORY),
      path.join(directory, GHOSTTY_WASM_DIRECTORY),
      writeFile,
    );
    copyNodePty(
      input.nodePtyDirectory,
      path.join(directory, "node_modules", "node-pty"),
      writeFile,
    );
    writeFile(
      path.join(directory, RUNTIME_MARKER),
      `${JSON.stringify({ paseoVersion: input.paseoVersion, copiedAt: new Date().toISOString() })}\n`,
    );
  } catch (error) {
    if (created) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Report why the copy failed, not this. Prune removes the abandoned directory once stale.
      }
    }
    throw new TerminalWorkerRuntimeError(
      `Cannot copy the terminal worker into ${directory}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return runtimeEntry(root, name);
}

// Windows keeps a just-exited worker's files open for a moment, so there a delete that fails with
// one of these codes is retried for a short window. On Linux and macOS the same codes mean the
// daemon user cannot delete the copy, which never clears, so the delete fails at once. Each attempt
// is a single rm: rm's own maxRetries repeats at every directory level, so a file that stays locked
// deep in node-pty would hold daemon start and stop far past any window.
const TRANSIENT_REMOVE_ERRORS = new Set<string>(
  process.platform === "win32" ? ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"] : [],
);
const TRANSIENT_REMOVE_WINDOW_MS = 3_000;
const TRANSIENT_REMOVE_PAUSE_MS = 100;

async function retryTransientRemoveError(options: {
  deadline: number;
  attempt: () => Promise<void>;
}): Promise<void> {
  const { deadline, attempt } = options;
  for (;;) {
    try {
      await attempt();
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !TRANSIENT_REMOVE_ERRORS.has(code) || Date.now() >= deadline) throw error;
      await delay(TRANSIENT_REMOVE_PAUSE_MS);
    }
  }
}

// rm can delete the marker or the bundle before it reaches a file that is still locked deeper
// down. So the copy first gets a REMOVED_PREFIX name: a delete that then fails partway leaves a
// directory no launch can pick and the next prune deletes. A rename that fails leaves the copy and
// its marker as they were.
async function removeCopy(directory: string): Promise<void> {
  const deadline = Date.now() + TRANSIENT_REMOVE_WINDOW_MS;
  const name = path.basename(directory);
  let doomed = directory;
  if (!name.startsWith(REMOVED_PREFIX)) {
    doomed = path.join(path.dirname(directory), `${REMOVED_PREFIX}${name}-${randomUUID()}`);
    try {
      await retryTransientRemoveError({ deadline, attempt: () => rename(directory, doomed) });
    } catch (error) {
      // Another prune can move the same copy after we read its age.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  await retryTransientRemoveError({
    deadline,
    attempt: () => rm(doomed, { recursive: true, force: true }),
  });
}

export interface PruneTerminalWorkerRuntimesResult {
  removed: string[];
  /**
   * Copies that could not be deleted: a worker that just exited can still hold files on Windows, or
   * the daemon user cannot delete them.
   */
  failed: Array<{ directory: string; error: string }>;
}

async function hasRuntimeMarker(directory: string): Promise<boolean> {
  try {
    await access(path.join(directory, RUNTIME_MARKER));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

async function isPastGraceWindow(directory: string, nowMs: number): Promise<boolean> {
  try {
    const info = await stat(directory);
    return nowMs - info.mtimeMs >= RUNTIME_PRUNE_GRACE_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function shouldPruneRuntimeDirectory(
  name: string,
  directory: string,
  nowMs: number,
): Promise<boolean> {
  if (name.startsWith(REMOVED_PREFIX)) return true;
  if (LEGACY_TEMP_DIRECTORY.test(name) || CURRENT_RUNTIME_DIRECTORY.test(name)) {
    return isPastGraceWindow(directory, nowMs);
  }
  if (LEGACY_RUNTIME_DIRECTORY.test(name)) {
    if (!(await hasRuntimeMarker(directory))) return false;
    return isPastGraceWindow(directory, nowMs);
  }
  return false;
}

async function readRuntimeEntries(root: string) {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Deletes unused copies once past the grace window. With an unreadable record it deletes nothing:
 * that record could name a copy a live worker runs from.
 */
export async function pruneTerminalWorkerRuntimes(
  paseoHome: string,
): Promise<PruneTerminalWorkerRuntimesResult> {
  const result: PruneTerminalWorkerRuntimesResult = { removed: [], failed: [] };
  const root = terminalWorkerDirectory(paseoHome);
  const files = await listTerminalWorkerRecords(paseoHome);
  const inUse = new Set<string>();
  for (const file of files) {
    if ("error" in file) return result;
    if (file.record.runtime) inUse.add(file.record.runtime);
  }
  const entries = await readRuntimeEntries(root);
  if (!entries) return result;
  const nowMs = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory() || inUse.has(entry.name)) continue;
    const directory = path.join(root, entry.name);
    try {
      if (!(await shouldPruneRuntimeDirectory(entry.name, directory, nowMs))) {
        continue;
      }
      await removeCopy(directory);
      result.removed.push(directory);
    } catch (error) {
      result.failed.push({
        directory,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
