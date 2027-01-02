import { stat } from "node:fs/promises";
import path from "node:path";
import type { FileVersion } from "@getpaseo/protocol/messages";
import { watchDirectory } from "../../utils/watch-directory.js";
import { getExplorerFileVersion, resolveExplorerFilePath } from "./service.js";

interface FileWatch {
  close(): void;
}

export interface FileObserverDependencies {
  watchDirectory(
    directory: string,
    onChange: (filename: string | null) => void,
    onError: () => void,
  ): FileWatch;
  setTimeout(callback: () => void | Promise<void>, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  setInterval(
    callback: () => void | Promise<void>,
    delayMs: number,
  ): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
  getFileVersion?(input: { cwd: string; path: string }): Promise<FileVersion>;
  readDirectoryIdentity?(
    directory: string,
  ): Promise<Exclude<DirectoryIdentity, { status: "unknown" }>>;
}

type DirectoryIdentity =
  | { status: "unknown" }
  | { status: "absent" }
  | { status: "present"; id: string };

interface ObservedFile {
  cwd: string;
  path: string;
  directory: string;
  directoryName: string;
  directoryIdentity: DirectoryIdentity;
  basename: string;
  listeners: Map<
    (version: FileVersion) => void,
    { cwd: string; path: string; fingerprint: string }
  >;
  watcher: FileWatch | null;
  watcherToken: symbol | null;
  debounce: ReturnType<typeof setTimeout> | null;
  fallback: ReturnType<typeof setInterval> | null;
  inFlightRestat: Promise<void> | null;
  restatPending: boolean;
}

async function readDirectoryIdentity(
  directory: string,
): Promise<Exclude<DirectoryIdentity, { status: "unknown" }>> {
  try {
    const stats = await stat(directory);
    return { status: "present", id: `${stats.dev}:${stats.ino}` };
  } catch {
    return { status: "absent" };
  }
}

const nodeDependencies: FileObserverDependencies = {
  watchDirectory(directory, onChange, onError) {
    const watcher = watchDirectory(directory, { recursive: false }, (_event, filename) => {
      onChange(filename);
    });
    watcher.on("error", onError);
    return watcher;
  },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
};

const FALLBACK_POLL_MS = 5_000;

export class FileObserver {
  private readonly dependencies: FileObserverDependencies;
  private readonly observed = new Map<string, ObservedFile>();

  constructor(dependencies: FileObserverDependencies = nodeDependencies) {
    this.dependencies = dependencies;
  }

  async subscribe(
    input: { cwd: string; path: string },
    listener: (version: FileVersion) => void,
  ): Promise<{ initial: FileVersion; unsubscribe: () => void }> {
    const target = await resolveExplorerFilePath({ root: input.cwd, relativePath: input.path });
    let initial: FileVersion;
    let observed: ObservedFile;

    for (;;) {
      const current = this.observed.get(target);
      if (current) {
        const snapshot = await this.getFileVersion(input);
        if (this.observed.get(target) === current) {
          initial = snapshot;
          observed = current;
          break;
        }
        continue;
      }

      const directory = path.dirname(target);
      const created: ObservedFile = {
        cwd: input.cwd,
        path: input.path,
        directory,
        directoryName: path.basename(directory),
        directoryIdentity: { status: "unknown" },
        basename: path.basename(target),
        listeners: new Map(),
        watcher: null,
        watcherToken: null,
        debounce: null,
        fallback: null,
        inFlightRestat: null,
        restatPending: false,
      };
      this.observed.set(target, created);
      this.startWatching(target, directory, created);
      const captureIdentity = this.captureInitialDirectoryIdentity({
        target,
        directory,
        observed: created,
        initialWatcher: created.watcher,
      });
      const snapshot = await this.getFileVersion(input);
      await captureIdentity;
      if (this.observed.get(target) === created) {
        initial = snapshot;
        observed = created;
        break;
      }
    }

    observed.listeners.set(listener, {
      cwd: initial.cwd,
      path: initial.path,
      fingerprint: fingerprint(initial),
    });

    let active = true;
    return {
      initial,
      unsubscribe: () => {
        if (!active) return;
        active = false;
        observed.listeners.delete(listener);
        if (observed.listeners.size === 0 && this.observed.get(target) === observed) {
          this.stopWatching(observed);
          this.observed.delete(target);
        }
      },
    };
  }

  dispose(): void {
    for (const observed of this.observed.values()) {
      this.stopWatching(observed);
      observed.listeners.clear();
    }
    this.observed.clear();
  }

  private async captureInitialDirectoryIdentity(options: {
    target: string;
    directory: string;
    observed: ObservedFile;
    initialWatcher: FileWatch | null;
  }): Promise<void> {
    const { target, directory, observed, initialWatcher } = options;
    const identity = await this.readIdentity(directory);
    if (
      this.observed.get(target) === observed &&
      observed.watcher === initialWatcher &&
      observed.directoryIdentity.status === "unknown"
    ) {
      observed.directoryIdentity = identity;
    }
  }

  private startWatching(target: string, directory: string, observed: ObservedFile): void {
    const token = Symbol("file-watch");
    observed.watcherToken = token;
    try {
      const watcher = this.dependencies.watchDirectory(
        directory,
        (filename) => {
          if (this.observed.get(target) !== observed || observed.watcherToken !== token) return;
          if (filename === null || filename === observed.basename) {
            this.scheduleRestat(target, observed);
          }
          if (filename === null || filename === observed.directoryName) {
            void this.handleDirectoryRenameCandidate({ target, observed });
          }
        },
        () => this.handleWatcherError(target, observed, token),
      );
      if (observed.watcherToken === token) {
        observed.watcher = watcher;
      } else {
        watcher.close();
      }
    } catch {
      if (observed.watcherToken === token) {
        this.enterFallback(target, observed);
      }
    }
  }

  private async handleDirectoryRenameCandidate(options: {
    target: string;
    observed: ObservedFile;
  }): Promise<void> {
    const { target, observed } = options;
    const watcher = observed.watcher;
    if (!watcher || this.observed.get(target) !== observed) return;
    const nextIdentity = await this.tryReadIdentity(observed.directory);
    if (!nextIdentity || this.observed.get(target) !== observed || observed.watcher !== watcher) {
      return;
    }
    if (nextIdentity.status === "present") {
      if (
        observed.directoryIdentity.status === "present" &&
        nextIdentity.id === observed.directoryIdentity.id
      ) {
        return;
      }
      observed.directoryIdentity = nextIdentity;
      this.closeWatcher(observed);
      this.startWatching(target, observed.directory, observed);
      this.scheduleRestat(target, observed);
      return;
    }
    observed.directoryIdentity = nextIdentity;
    this.enterFallback(target, observed);
    this.scheduleRestat(target, observed);
  }

  private handleWatcherError(target: string, observed: ObservedFile, token: symbol): void {
    if (this.observed.get(target) !== observed || observed.watcherToken !== token) return;
    this.enterFallback(target, observed);
  }

  private enterFallback(target: string, observed: ObservedFile): void {
    if (this.observed.get(target) !== observed) return;
    this.closeWatcher(observed);
    if (observed.fallback) return;
    // The identity is re-read on every tick, so a watcher that failed on an
    // existing directory is retried at the fallback cadence instead of staying
    // on polling forever.
    observed.fallback = this.dependencies.setInterval(
      () => this.restate(target, observed),
      FALLBACK_POLL_MS,
    );
    observed.fallback.unref?.();
  }

  private closeWatcher(observed: ObservedFile): void {
    const watcher = observed.watcher;
    observed.watcher = null;
    observed.watcherToken = null;
    watcher?.close();
  }

  private scheduleRestat(target: string, observed: ObservedFile): void {
    if (observed.debounce) {
      this.dependencies.clearTimeout(observed.debounce);
    }
    observed.debounce = this.dependencies.setTimeout(() => {
      observed.debounce = null;
      return this.restate(target, observed);
    }, 50);
    observed.debounce.unref?.();
  }

  private restate(target: string, observed: ObservedFile): Promise<void> {
    if (this.observed.get(target) !== observed) return Promise.resolve();
    if (observed.inFlightRestat) {
      observed.restatPending = true;
      return observed.inFlightRestat;
    }
    const run = this.drainRestat(target, observed);
    observed.inFlightRestat = run;
    return run;
  }

  private async drainRestat(target: string, observed: ObservedFile): Promise<void> {
    try {
      for (;;) {
        observed.restatPending = false;
        if (this.observed.get(target) !== observed) return;
        await this.restateOnce(target, observed);
        if (!observed.restatPending || this.observed.get(target) !== observed) return;
      }
    } finally {
      observed.inFlightRestat = null;
    }
  }

  private async restateOnce(target: string, observed: ObservedFile): Promise<void> {
    if (observed.fallback !== null && observed.watcher === null) {
      const nextIdentity = await this.tryReadIdentity(observed.directory);
      if (!nextIdentity || this.observed.get(target) !== observed) return;
      if (observed.fallback !== null && observed.watcher === null) {
        observed.directoryIdentity = nextIdentity;
        if (nextIdentity.status === "present") {
          this.dependencies.clearInterval(observed.fallback);
          observed.fallback = null;
          this.startWatching(target, observed.directory, observed);
        }
      }
    }
    const version = await this.tryGetFileVersion({ cwd: observed.cwd, path: observed.path });
    if (!version || this.observed.get(target) !== observed) return;
    const nextFingerprint = fingerprint(version);
    for (const [listener, subscription] of observed.listeners) {
      if (this.observed.get(target) !== observed) return;
      if (nextFingerprint === subscription.fingerprint) continue;
      subscription.fingerprint = nextFingerprint;
      listener({ ...version, cwd: subscription.cwd, path: subscription.path });
    }
  }

  private stopWatching(observed: ObservedFile): void {
    this.closeWatcher(observed);
    if (observed.debounce) this.dependencies.clearTimeout(observed.debounce);
    if (observed.fallback) this.dependencies.clearInterval(observed.fallback);
    observed.debounce = null;
    observed.fallback = null;
    observed.restatPending = false;
  }

  private getFileVersion(input: { cwd: string; path: string }): Promise<FileVersion> {
    return (
      this.dependencies.getFileVersion?.(input) ??
      getExplorerFileVersion({ root: input.cwd, relativePath: input.path })
    );
  }

  private async tryGetFileVersion(input: {
    cwd: string;
    path: string;
  }): Promise<FileVersion | null> {
    try {
      return await this.getFileVersion(input);
    } catch {
      return null;
    }
  }

  private readIdentity(
    directory: string,
  ): Promise<Exclude<DirectoryIdentity, { status: "unknown" }>> {
    return this.dependencies.readDirectoryIdentity?.(directory) ?? readDirectoryIdentity(directory);
  }

  private async tryReadIdentity(
    directory: string,
  ): Promise<Exclude<DirectoryIdentity, { status: "unknown" }> | null> {
    try {
      return await this.readIdentity(directory);
    } catch {
      return null;
    }
  }
}

function fingerprint(version: FileVersion): string {
  if (version.status !== "ready") return version.status;
  return `${version.status}:${version.revision ?? `${version.size}:${version.modifiedAt}`}`;
}
