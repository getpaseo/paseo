import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import pLimit from "p-limit";
import { parseConfigText } from "../server/daemon-config-layout.js";
import { withTimeout } from "./promise-timeout.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { FileVersion } from "@getpaseo/protocol/messages";
import {
  PaseoConfigRawSchema,
  PaseoConfigSchema,
  type PaseoConfig,
  type PaseoConfigRaw,
  type PaseoConfigRevision,
  type ProjectConfigRpcError,
} from "@getpaseo/protocol/paseo-config-schema";
export {
  PaseoConfigRevisionSchema,
  ProjectConfigRpcErrorSchema,
  type PaseoConfigRevision,
  type ProjectConfigRpcError,
} from "@getpaseo/protocol/paseo-config-schema";

export const PASEO_CONFIG_FILE_NAME = "paseo.json";
// Configuration is deliberately small. Bound both IO and main-thread JSON/schema work.
export const MAX_PASEO_CONFIG_BYTES = 256 * 1024;

export type ReadPaseoConfigForEditResult =
  | { ok: true; config: PaseoConfigRaw | null; revision: PaseoConfigRevision | null }
  | { ok: false; error: ProjectConfigRpcError };
export type ReadPaseoConfigResult =
  | { ok: true; config: PaseoConfig | null }
  | { ok: false; configPath: string; error: unknown };
export type WritePaseoConfigForEditResult =
  | { ok: true; config: PaseoConfigRaw; revision: PaseoConfigRevision }
  | { ok: false; error: ProjectConfigRpcError };
export interface WritePaseoConfigForEditInput {
  repoRoot: string;
  config: PaseoConfigRaw;
  expectedRevision: PaseoConfigRevision | null;
}

export interface ProjectConfigFileObserver {
  subscribe(
    input: { cwd: string; path: string },
    listener: (version: FileVersion) => void,
  ): Promise<{ initial: FileVersion; unsubscribe: () => void }>;
}

export interface ProjectConfigStoreLogger {
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface ProjectConfigStoreOptions {
  fileObserver: ProjectConfigFileObserver;
  logger?: ProjectConfigStoreLogger;
  lstat?: (path: string) => Promise<Stats>;
}

export interface ObserveProjectConfigOptions {
  repoRoot: string;
  onChange: () => void;
}

export function resolvePaseoConfigPath(repoRoot: string): string {
  return join(repoRoot, PASEO_CONFIG_FILE_NAME);
}

function revision(stats: Stats): PaseoConfigRevision {
  return { mtimeMs: stats.mtimeMs, size: stats.size };
}

interface InspectedConfigPath {
  stats: Stats | null;
  isSymlink: boolean;
}

async function inspect(
  repoRoot: string,
  lstatPath: (path: string) => Promise<Stats> = lstat,
): Promise<InspectedConfigPath> {
  const configPath = resolvePaseoConfigPath(repoRoot);
  let linkStats: Stats;
  try {
    linkStats = await lstatPath(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { stats: null, isSymlink: false };
    }
    throw error;
  }
  if (!linkStats.isSymbolicLink()) {
    return { stats: linkStats, isSymlink: false };
  }
  try {
    return { stats: await stat(configPath), isSymlink: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { stats: null, isSymlink: true };
    }
    throw error;
  }
}

export async function statPaseoConfigPath(repoRoot: string): Promise<PaseoConfigRevision | null> {
  const { stats } = await inspect(repoRoot);
  return stats ? revision(stats) : null;
}

function isAdmissible(stats: Stats): boolean {
  return stats.isFile() && stats.size <= MAX_PASEO_CONFIG_BYTES;
}

function createAdmissionError(): Error {
  return new Error(`paseo.json must be a regular file of at most ${MAX_PASEO_CONFIG_BYTES} bytes`);
}

function admit(stats: Stats): void {
  if (!isAdmissible(stats)) {
    throw createAdmissionError();
  }
}

class RetryableConfigReadError extends Error {}

function fingerprint(options: { stats: Stats | null; isSymlink?: boolean }): string {
  const { stats, isSymlink = false } = options;
  const base = stats
    ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
    : "missing";
  return isSymlink ? `symlink:${base}` : base;
}

function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}:${error.message}`;
  }
  return String(error);
}

// The record schema validates every script synchronously. Validate bounded groups
// through the same schemas so thousands of script entries do not monopolize a turn.
async function validateConfig(json: unknown): Promise<{
  edit: ReturnType<typeof PaseoConfigRawSchema.safeParse>;
  runtime: PaseoConfig;
}> {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return { edit: PaseoConfigRawSchema.safeParse(json), runtime: PaseoConfigSchema.parse(json) };
  }
  const scripts = (json as Record<string, unknown>).scripts;
  if (scripts === null || typeof scripts !== "object" || Array.isArray(scripts)) {
    return { edit: PaseoConfigRawSchema.safeParse(json), runtime: PaseoConfigSchema.parse(json) };
  }
  const withoutScripts = { ...json, scripts: {} };
  let edit = PaseoConfigRawSchema.safeParse(withoutScripts);
  const runtime = PaseoConfigSchema.parse(withoutScripts);
  const entries = Object.entries(scripts);
  if (entries.length > 32) await nextTurn();
  let lastYield = performance.now();
  for (let offset = 0; offset < entries.length; offset += 32) {
    const group = { scripts: Object.fromEntries(entries.slice(offset, offset + 32)) };
    if (edit.success) {
      const parsed = PaseoConfigRawSchema.safeParse(group);
      if (parsed.success) Object.assign(edit.data.scripts!, parsed.data.scripts);
      else edit = parsed;
    }
    Object.assign(runtime.scripts!, PaseoConfigSchema.parse(group).scripts);
    if (performance.now() - lastYield >= 2) {
      await nextTurn();
      lastYield = performance.now();
    }
  }
  return { edit, runtime };
}

interface Snapshot {
  fingerprint: string;
  isSymlink: boolean;
  edit: ReadPaseoConfigForEditResult;
  runtime: ReadPaseoConfigResult;
}

interface WatchedRoot {
  retry?: NodeJS.Timeout;
  status: "starting" | "ready" | "failed";
  listeners: Set<() => void>;
  unsubscribe: (() => void) | null;
  released: boolean;
  reloadNeeded: boolean;
  reloadRunning: boolean;
}

function snapshotsEffectivelyEqual(options: { previous: Snapshot; next: Snapshot }): boolean {
  const { previous, next } = options;
  if (previous === next) return true;
  if (previous.runtime.ok !== next.runtime.ok) return false;
  if (previous.edit.ok !== next.edit.ok) return false;
  if (previous.runtime.ok && next.runtime.ok) {
    return isDeepStrictEqual(previous.runtime.config, next.runtime.config);
  }
  if (!previous.runtime.ok && !next.runtime.ok) {
    return errorSummary(previous.runtime.error) === errorSummary(next.runtime.error);
  }
  return false;
}

export class ProjectConfigUnavailableError extends Error {
  constructor() {
    super("Project config unavailable");
    this.name = "ProjectConfigUnavailableError";
  }
}

// How long a caller waits for the filesystem, including time queued behind other roots.
const READ_BUDGET_MS = 5_000;
// Above the roots a busy daemon lists: a listing that visits more roots than this evicts the next one it needs.
const MAX_SNAPSHOTS = 1_024;
const MAX_WATCH_RELOAD_RETRIES = 2;
const UNAVAILABLE = Symbol("project config unavailable");

type PendingOperation =
  | { kind: "read"; promise: Promise<Snapshot | typeof UNAVAILABLE>; waiters: number }
  | { kind: "reload" | "write"; promise: Promise<unknown> };

function createWaiterReleaser(entry: { waiters: number }): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
  };
}

/**
 * Daemon-scoped owner of `paseo.json` admission, cached snapshots, ref-counted file observation,
 * and serialized read/modify/write ordering for every consumer.
 */
export class ProjectConfigStore {
  // A stalled mount retains its slot until the OS returns; never consume the whole fs pool.
  private readonly filesystemOperations = pLimit(2);
  private readonly fileObserver: ProjectConfigFileObserver;
  private readonly logger: ProjectConfigStoreLogger | null;
  private readonly lstatPath: (path: string) => Promise<Stats>;
  private readonly pendingAliases = new Map<string, Promise<string>>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly watches = new Map<string, WatchedRoot>();
  private readonly changeListeners = new Set<(repoRoot: string) => void>();
  private readonly pending = new Map<string, PendingOperation>();
  private disposed = false;

  constructor(options: ProjectConfigStoreOptions) {
    this.fileObserver = options.fileObserver;
    this.logger = options.logger ?? null;
    this.lstatPath = options.lstat ?? lstat;
  }

  /**
   * Ref-counted watch for `paseo.json` at `repoRoot`. Attaches the file watch before initial
   * verification so external creates, edits, and deletes cannot race; fires `onChange` only when
   * the parsed snapshot actually changes.
   */
  observe(options: ObserveProjectConfigOptions): () => void {
    if (this.disposed) {
      return () => {};
    }
    const { repoRoot, onChange } = options;
    const root = resolve(repoRoot);
    let entry = this.watches.get(root);
    if (!entry) {
      entry = {
        status: "starting",
        listeners: new Set([onChange]),
        unsubscribe: null,
        released: false,
        reloadNeeded: false,
        reloadRunning: false,
      };
      this.watches.set(root, entry);
      void this.startWatch({ root, entry });
    } else {
      entry.listeners.add(onChange);
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.watches.get(root) !== entry) return;
      entry.listeners.delete(onChange);
      if (entry.listeners.size === 0) {
        this.releaseWatch({ root, entry });
      }
    };
  }

  /**
   * Passive daemon-wide listener notified whenever any observed or edited `paseo.json`
   * snapshot changes, without installing additional filesystem watches.
   */
  onChanged(listener: (repoRoot: string) => void): () => void {
    if (this.disposed) {
      return () => {};
    }
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Hot projection read (fetch_workspaces, workspace_update, script_status_update): returns the
   * in-memory snapshot with 0 disk syscalls while `repoRoot` is actively watched; falls back to
   * a bounded disk check when unwatched, cold, or if watch setup failed.
   */
  async readForProjection(repoRoot: string): Promise<ReadPaseoConfigResult> {
    const root = resolve(repoRoot);
    const watch = this.watches.get(root);
    if (watch?.status === "ready") {
      const cached = this.snapshots.get(root);
      if (cached && !cached.isSymlink) {
        return cached.runtime;
      }
    }
    try {
      return (await this.readOrLastKnown(root)).runtime;
    } catch (error) {
      return { ok: false, configPath: resolvePaseoConfigPath(root), error };
    }
  }

  async read(repoRoot: string): Promise<ReadPaseoConfigResult> {
    try {
      return (await this.readFresh(repoRoot)).runtime;
    } catch (error) {
      return { ok: false, configPath: resolvePaseoConfigPath(repoRoot), error };
    }
  }

  async readForEdit(repoRoot: string): Promise<ReadPaseoConfigForEditResult> {
    try {
      return (await this.readFresh(repoRoot)).edit;
    } catch {
      return { ok: false, error: { code: "invalid_project_config" } };
    }
  }

  async resolveRoot(repoRoot: string, activeRoots: Set<string>): Promise<string | null> {
    const root = resolve(repoRoot);
    if (activeRoots.has(root)) return root;
    let pending = this.pendingAliases.get(root);
    if (!pending) {
      pending = this.filesystemOperations(() => realpath(root)).finally(() =>
        this.pendingAliases.delete(root),
      );
      this.pendingAliases.set(root, pending);
    }
    try {
      const alias = await withTimeout(pending, 5_000, "Project root unavailable");
      return activeRoots.has(alias) ? alias : null;
    } catch {
      return null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [root, entry] of Array.from(this.watches.entries())) {
      this.releaseWatch({ root, entry });
    }
    this.watches.clear();
    this.changeListeners.clear();
  }

  private releaseWatch(options: { root: string; entry: WatchedRoot }): void {
    const { root, entry } = options;
    entry.released = true;
    clearTimeout(entry.retry);
    entry.listeners.clear();
    if (this.watches.get(root) === entry) {
      this.watches.delete(root);
    }
    const unsubscribe = entry.unsubscribe;
    entry.unsubscribe = null;
    unsubscribe?.();
  }

  private async startWatch(
    options: { root: string; entry: WatchedRoot },
    delay = 1000,
  ): Promise<void> {
    const { root, entry } = options;
    let subscription: { initial: FileVersion; unsubscribe: () => void };
    try {
      subscription = await this.fileObserver.subscribe(
        { cwd: root, path: PASEO_CONFIG_FILE_NAME },
        () => {
          if (entry.released || this.disposed || this.watches.get(root) !== entry) return;
          this.triggerWatchReload({ root, entry });
        },
      );
    } catch (error) {
      if (!entry.released && !this.disposed && this.watches.get(root) === entry) {
        entry.status = "failed";
        const missing = (error as NodeJS.ErrnoException)?.code === "ENOENT";
        if (!missing || !entry.retry) {
          this.logger?.warn({ err: error, cwd: root }, "Failed to observe paseo.json");
        }
        if (missing) {
          entry.retry = setTimeout(() => {
            void this.startWatch(options, Math.min(delay * 2, 30_000));
          }, delay).unref();
        }
      }
      return;
    }

    if (entry.released || this.disposed || this.watches.get(root) !== entry) {
      subscription.unsubscribe();
      return;
    }

    entry.retry = undefined;
    entry.status = "starting";
    entry.unsubscribe = subscription.unsubscribe;
    await this.reloadWatchedRoot({ root, entry });

    if (
      !entry.released &&
      !this.disposed &&
      this.watches.get(root) === entry &&
      entry.reloadNeeded
    ) {
      this.triggerWatchReload({ root, entry });
    }
  }

  private triggerWatchReload(options: { root: string; entry: WatchedRoot }): void {
    const { root, entry } = options;
    entry.reloadNeeded = true;
    if (entry.reloadRunning) return;
    entry.reloadRunning = true;
    void this.drainWatchReloads({ root, entry });
  }

  private async drainWatchReloads(options: { root: string; entry: WatchedRoot }): Promise<void> {
    const { root, entry } = options;
    try {
      while (
        entry.reloadNeeded &&
        !entry.released &&
        !this.disposed &&
        this.watches.get(root) === entry
      ) {
        entry.reloadNeeded = false;
        await this.reloadWatchedRoot({ root, entry });
      }
    } finally {
      entry.reloadRunning = false;
      if (
        entry.reloadNeeded &&
        !entry.released &&
        !this.disposed &&
        this.watches.get(root) === entry
      ) {
        this.triggerWatchReload({ root, entry });
      }
    }
  }

  private async reloadWatchedRoot(options: { root: string; entry: WatchedRoot }): Promise<void> {
    const { root, entry } = options;
    for (let attempt = 0; attempt <= MAX_WATCH_RELOAD_RETRIES; attempt += 1) {
      if (entry.released || this.disposed || this.watches.get(root) !== entry) {
        return;
      }
      try {
        const checked = await this.check({ root, kind: "reload", watch: entry });
        if (checked === UNAVAILABLE) {
          this.demoteWatchAfterFailedReload({ root, entry, notifyExisting: false });
        } else {
          this.updateWatchReadiness({ root, snapshot: checked });
        }
        return;
      } catch (error) {
        if (error instanceof RetryableConfigReadError && attempt < MAX_WATCH_RELOAD_RETRIES) {
          continue;
        }
        this.logger?.warn({ err: error, cwd: root }, "Failed to reload watched paseo.json");
        this.demoteWatchAfterFailedReload({ root, entry, notifyExisting: true });
        return;
      }
    }
  }

  private demoteWatchAfterFailedReload(options: {
    root: string;
    entry: WatchedRoot;
    notifyExisting: boolean;
  }): void {
    const { root, entry, notifyExisting } = options;
    if (entry.released || this.disposed || this.watches.get(root) !== entry) {
      return;
    }
    if (entry.status === "ready") {
      entry.status = "starting";
    }
    if (notifyExisting && this.snapshots.has(root)) {
      this.notifyObservers(root);
    }
  }

  private updateWatchReadiness(options: { root: string; snapshot: Snapshot }): void {
    const { root, snapshot } = options;
    const entry = this.watches.get(root);
    if (!entry || entry.released || entry.unsubscribe === null) {
      return;
    }
    if (snapshot.isSymlink) {
      // FileObserver resolves symlinks to their target directory, so replacing or retargeting
      // paseo.json in the workspace root is not observed; retain bounded disk checks instead.
      entry.status = "failed";
      return;
    }
    if (entry.status === "starting") {
      entry.status = "ready";
    }
  }

  private notifyObservers(root: string): void {
    if (this.disposed) return;
    const entry = this.watches.get(root);
    if (entry && !entry.released && entry.listeners.size > 0) {
      for (const listener of Array.from(entry.listeners)) {
        if (entry.released || this.disposed) break;
        try {
          listener();
        } catch (error) {
          this.logger?.warn({ err: error, cwd: root }, "paseo.json observer callback failed");
        }
      }
    }
    for (const listener of Array.from(this.changeListeners)) {
      if (this.disposed) break;
      try {
        listener(root);
      } catch (error) {
        this.logger?.warn({ err: error, cwd: root }, "paseo.json change listener failed");
      }
    }
  }

  private enqueue<T>(options: {
    root: string;
    entry: PendingOperation;
    operation: () => Promise<T>;
    abandon?: { shouldSkip: () => boolean; value: T };
  }): Promise<T> {
    const { root, entry, operation, abandon } = options;
    const previous = this.pending.get(root);
    const checkAbandoned = (): { skipped: true; value: T } | { skipped: false } => {
      if (!abandon || !abandon.shouldSkip()) return { skipped: false };
      if (this.pending.get(root) === entry) this.pending.delete(root);
      return { skipped: true, value: abandon.value };
    };
    const next = (async (): Promise<T> => {
      try {
        await previous?.promise.catch(() => undefined);
        const beforeSlot = checkAbandoned();
        if (beforeSlot.skipped) return beforeSlot.value;
        return await this.filesystemOperations(async (): Promise<T> => {
          const atSlot = checkAbandoned();
          if (atSlot.skipped) return atSlot.value;
          return operation();
        });
      } finally {
        if (this.pending.get(root) === entry) this.pending.delete(root);
      }
    })();
    entry.promise = next;
    this.pending.set(root, entry);
    return next;
  }

  private acquireRead(root: string): {
    promise: Promise<Snapshot | typeof UNAVAILABLE>;
    releaseWaiter: () => void;
  } {
    const previous = this.pending.get(root);
    if (previous?.kind === "read") {
      previous.waiters += 1;
      return {
        promise: previous.promise,
        releaseWaiter: createWaiterReleaser(previous),
      };
    }
    const entry: Extract<PendingOperation, { kind: "read" }> = {
      kind: "read",
      promise: Promise.resolve(UNAVAILABLE),
      waiters: 1,
    };
    const promise = this.enqueue<Snapshot | typeof UNAVAILABLE>({
      root,
      entry,
      operation: () => this.load(root),
      abandon: {
        shouldSkip: () => entry.waiters === 0,
        value: UNAVAILABLE,
      },
    });
    void promise.catch(() => undefined);
    return {
      promise,
      releaseWaiter: createWaiterReleaser(entry),
    };
  }

  private enqueueReload(options: {
    root: string;
    watch: WatchedRoot;
  }): Promise<Snapshot | typeof UNAVAILABLE> {
    const { root, watch } = options;
    const promise = this.enqueue<Snapshot | typeof UNAVAILABLE>({
      root,
      entry: { kind: "reload", promise: Promise.resolve(UNAVAILABLE) },
      operation: () => this.load(root),
      abandon: {
        // Keep reloads pending while the watch stays live so external edits are not lost after a
        // read-budget timeout; skip only if the watch was released or the store was disposed.
        shouldSkip: () => watch.released || this.disposed || this.watches.get(root) !== watch,
        value: UNAVAILABLE,
      },
    });
    void promise.catch(() => undefined);
    return promise;
  }

  private remember(options: { root: string; snapshot: Snapshot }): Snapshot {
    const { root, snapshot } = options;
    this.snapshots.delete(root);
    this.snapshots.set(root, snapshot);
    // Worktrees come and go; retain only a bounded set of reusable unwatched snapshots.
    if (this.snapshots.size > MAX_SNAPSHOTS) {
      for (const candidate of this.snapshots.keys()) {
        if (this.snapshots.size <= MAX_SNAPSHOTS) break;
        if (candidate === root || this.watches.has(candidate)) continue;
        this.snapshots.delete(candidate);
      }
    }
    return snapshot;
  }

  private commitSnapshot(options: {
    root: string;
    next: Snapshot;
    notifyIfCold?: boolean;
  }): Snapshot {
    const { root, next, notifyIfCold = false } = options;
    const previous = this.snapshots.get(root);
    this.remember({ root, snapshot: next });
    this.updateWatchReadiness({ root, snapshot: next });
    const shouldNotify =
      previous === undefined ? notifyIfCold : !snapshotsEffectivelyEqual({ previous, next });
    if (shouldNotify) {
      this.notifyObservers(root);
    }
    return next;
  }

  private async readFresh(repoRoot: string): Promise<Snapshot> {
    const checked = await this.check({ root: resolve(repoRoot), kind: "read" });
    if (checked === UNAVAILABLE) throw new ProjectConfigUnavailableError();
    return checked;
  }

  /** A check the filesystem does not answer in time answers the last config read for that root. */
  private async readOrLastKnown(root: string): Promise<Snapshot> {
    const checked = await this.check({ root, kind: "read" });
    if (checked !== UNAVAILABLE) return checked;
    const known = this.snapshots.get(root);
    if (!known) throw new ProjectConfigUnavailableError();
    return known;
  }

  private async check(
    options: { root: string; kind: "read" } | { root: string; kind: "reload"; watch: WatchedRoot },
  ): Promise<Snapshot | typeof UNAVAILABLE> {
    const acquired =
      options.kind === "read"
        ? this.acquireRead(options.root)
        : { promise: this.enqueueReload({ root: options.root, watch: options.watch }) };
    let budget: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        acquired.promise,
        new Promise<typeof UNAVAILABLE>((settle) => {
          budget = setTimeout(settle, READ_BUDGET_MS, UNAVAILABLE);
        }),
      ]);
    } finally {
      clearTimeout(budget);
      if ("releaseWaiter" in acquired) {
        acquired.releaseWaiter();
      }
    }
  }

  private async readConfigJson(options: {
    configPath: string;
    expectedKey: string;
    isSymlink: boolean;
  }): Promise<{ ok: true; json: unknown } | { ok: false; error: unknown }> {
    const { configPath, expectedKey, isSymlink } = options;
    // O_NONBLOCK prevents a regular-file -> FIFO replacement between stat and open
    // from waiting for a writer. Check the opened descriptor again before any read.
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(configPath, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RetryableConfigReadError("paseo.json was removed while reading; retry");
      }
      throw error;
    }
    try {
      const openedStats = await handle.stat();
      if (!isAdmissible(openedStats)) {
        if (fingerprint({ stats: openedStats, isSymlink }) !== expectedKey) {
          throw new RetryableConfigReadError(
            "paseo.json was replaced while reading; retry the operation",
          );
        }
        return { ok: false, error: createAdmissionError() };
      }
      const bytes = Buffer.alloc(MAX_PASEO_CONFIG_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > MAX_PASEO_CONFIG_BYTES) {
        throw new RetryableConfigReadError("paseo.json exceeds byte limit");
      }
      // Never publish bytes under a revision that did not describe the opened file.
      if (fingerprint({ stats: await handle.stat() }) !== fingerprint({ stats: openedStats })) {
        throw new RetryableConfigReadError("paseo.json changed while reading; retry the operation");
      }
      if (fingerprint({ stats: openedStats, isSymlink }) !== expectedKey) {
        throw new RetryableConfigReadError(
          "paseo.json was replaced while reading; retry the operation",
        );
      }
      try {
        return { ok: true, json: parseConfigText(bytes.toString("utf8", 0, length)) };
      } catch (error) {
        return { ok: false, error };
      }
    } finally {
      await handle.close();
    }
  }

  private async load(root: string): Promise<Snapshot> {
    const configPath = resolvePaseoConfigPath(root);
    const { stats, isSymlink } = await inspect(root, this.lstatPath);
    const key = fingerprint({ stats, isSymlink });
    const cached = this.snapshots.get(root);
    if (cached?.fingerprint === key) {
      this.updateWatchReadiness({ root, snapshot: cached });
      return this.remember({ root, snapshot: cached });
    }
    if (stats && !isAdmissible(stats)) {
      return this.commitSnapshot({
        root,
        next: {
          fingerprint: key,
          isSymlink,
          edit: { ok: false, error: { code: "invalid_project_config" } },
          runtime: { ok: false, configPath, error: createAdmissionError() },
        },
      });
    }
    let json: unknown = null;
    if (stats) {
      const parsedFile = await this.readConfigJson({
        configPath,
        expectedKey: key,
        isSymlink,
      });
      if (!parsedFile.ok) {
        return this.commitSnapshot({
          root,
          next: {
            fingerprint: key,
            isSymlink,
            edit: { ok: false, error: { code: "invalid_project_config" } },
            runtime: { ok: false, configPath, error: parsedFile.error },
          },
        });
      }
      json = parsedFile.json;
    }
    const validated = json === null ? null : await validateConfig(json);
    const parsed = validated?.edit ?? null;
    let edit: ReadPaseoConfigForEditResult = { ok: true, config: null, revision: null };
    if (parsed !== null) {
      edit = parsed.success
        ? { ok: true, config: parsed.data, revision: stats ? revision(stats) : null }
        : { ok: false, error: { code: "invalid_project_config" } };
    }
    return this.commitSnapshot({
      root,
      next: {
        fingerprint: key,
        isSymlink,
        edit,
        runtime: { ok: true, config: validated?.runtime ?? null },
      },
    });
  }

  async write(input: WritePaseoConfigForEditInput): Promise<WritePaseoConfigForEditResult> {
    const root = resolve(input.repoRoot);
    return this.enqueue({
      root,
      entry: { kind: "write", promise: Promise.resolve() },
      operation: async () => {
        const { edit: parsed, runtime } = await validateConfig(input.config);
        if (!parsed.success) return { ok: false, error: { code: "invalid_project_config" } };
        const content = `${JSON.stringify(parsed.data, null, 2)}\n`;
        if (Buffer.byteLength(content) > MAX_PASEO_CONFIG_BYTES) {
          return { ok: false, error: { code: "invalid_project_config" } };
        }
        const tempPath = join(
          root,
          `.${PASEO_CONFIG_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`,
        );
        try {
          await writeFile(tempPath, content, { flag: "wx" });
          const savedStats = await stat(tempPath);
          const savedRevision = revision(savedStats);
          const { stats: currentStats } = await inspect(root, this.lstatPath);
          if (currentStats) admit(currentStats);
          const currentRevision = currentStats ? revision(currentStats) : null;
          if (!paseoConfigRevisionsEqual(currentRevision, input.expectedRevision)) {
            return { ok: false, error: { code: "stale_project_config", currentRevision } };
          }
          // Serialized against daemon edits. External writers still have the existing
          // optimistic stat/rename race; revision tokens remain mtime + size.
          await rename(tempPath, resolvePaseoConfigPath(root));
          // Remember what was saved without another read, so a late check right after the save
          // still has a config to show. A rename that changes ctime only costs the next check a reload.
          this.commitSnapshot({
            root,
            next: {
              fingerprint: fingerprint({ stats: savedStats }),
              isSymlink: false,
              edit: { ok: true, config: parsed.data, revision: savedRevision },
              runtime: { ok: true, config: runtime },
            },
            notifyIfCold: true,
          });
          return { ok: true, config: parsed.data, revision: savedRevision };
        } catch {
          return { ok: false, error: { code: "write_failed" } };
        } finally {
          await rm(tempPath, { force: true }).catch(() => undefined);
        }
      },
    });
  }
}

function paseoConfigRevisionsEqual(
  left: PaseoConfigRevision | null,
  right: PaseoConfigRevision | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.mtimeMs === right.mtimeMs && left.size === right.size;
}
