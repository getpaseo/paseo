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
  getDirectoryIdentity?(directory: string): Promise<string | null>;
}

interface ObservedFile {
  cwd: string;
  path: string;
  directory: string;
  directoryName: string;
  directoryIdentity: string | null;
  basename: string;
  listeners: Map<
    (version: FileVersion) => void,
    { cwd: string; path: string; fingerprint: string }
  >;
  watcher: FileWatch | null;
  debounce: ReturnType<typeof setTimeout> | null;
  fallback: ReturnType<typeof setInterval> | null;
}

async function readDirectoryIdentity(directory: string): Promise<string | null> {
  try {
    const stats = await stat(directory);
    return `${stats.dev}:${stats.ino}`;
  } catch {
    return null;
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
    let observed = this.observed.get(target);
    if (!observed) {
      const directory = path.dirname(target);
      observed = {
        cwd: input.cwd,
        path: input.path,
        directory,
        directoryName: path.basename(directory),
        directoryIdentity: null,
        basename: path.basename(target),
        listeners: new Map(),
        watcher: null,
        debounce: null,
        fallback: null,
      };
      this.observed.set(target, observed);
      this.startWatching(target, directory, observed);
      if (observed.watcher) {
        void this.captureInitialDirectoryIdentity({
          target,
          directory,
          observed,
          initialWatcher: observed.watcher,
        });
      }
    }
    const initial = await getExplorerFileVersion({
      root: input.cwd,
      relativePath: input.path,
    });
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
        observed?.listeners.delete(listener);
        if (observed && observed.listeners.size === 0) {
          this.stopWatching(observed);
          this.observed.delete(target);
        }
      },
    };
  }

  dispose(): void {
    for (const observed of this.observed.values()) {
      this.stopWatching(observed);
    }
    this.observed.clear();
  }

  private getDirectoryIdentity(directory: string): Promise<string | null> {
    return (this.dependencies.getDirectoryIdentity ?? readDirectoryIdentity)(directory);
  }

  private async captureInitialDirectoryIdentity(options: {
    target: string;
    directory: string;
    observed: ObservedFile;
    initialWatcher: FileWatch;
  }): Promise<void> {
    const { target, directory, observed, initialWatcher } = options;
    const identity = await this.getDirectoryIdentity(directory);
    if (
      this.observed.get(target) === observed &&
      observed.watcher === initialWatcher &&
      observed.directoryIdentity === null
    ) {
      observed.directoryIdentity = identity;
    }
  }

  private startWatching(target: string, directory: string, observed: ObservedFile): void {
    try {
      observed.watcher = this.dependencies.watchDirectory(
        directory,
        (filename) => {
          if (filename === null || filename === observed.basename) {
            this.scheduleRestat(target, observed);
          }
          if (filename === null || filename === observed.directoryName) {
            void this.handleDirectoryRenameCandidate({ target, observed });
          }
        },
        () => this.useFallback(target, observed),
      );
    } catch {
      this.useFallback(target, observed);
    }
  }

  private async handleDirectoryRenameCandidate(options: {
    target: string;
    observed: ObservedFile;
  }): Promise<void> {
    const { target, observed } = options;
    const watcher = observed.watcher;
    if (!watcher || this.observed.get(target) !== observed) return;
    const nextIdentity = await this.getDirectoryIdentity(observed.directory);
    if (this.observed.get(target) !== observed || observed.watcher !== watcher) return;
    if (nextIdentity !== null && nextIdentity === observed.directoryIdentity) {
      return;
    }
    observed.directoryIdentity = nextIdentity;
    if (nextIdentity !== null) {
      observed.watcher.close();
      observed.watcher = null;
      this.startWatching(target, observed.directory, observed);
      this.scheduleRestat(target, observed);
      return;
    }
    this.useFallback(target, observed);
    this.scheduleRestat(target, observed);
  }

  private useFallback(target: string, observed: ObservedFile): void {
    observed.watcher?.close();
    observed.watcher = null;
    if (observed.fallback) return;
    observed.fallback = this.dependencies.setInterval(() => this.restate(target, observed), 5_000);
  }

  private scheduleRestat(target: string, observed: ObservedFile): void {
    if (observed.debounce) {
      this.dependencies.clearTimeout(observed.debounce);
    }
    observed.debounce = this.dependencies.setTimeout(() => {
      observed.debounce = null;
      return this.restate(target, observed);
    }, 50);
  }

  private async restate(target: string, observed: ObservedFile): Promise<void> {
    if (this.observed.get(target) !== observed) return;
    if (
      observed.fallback !== null &&
      observed.watcher === null &&
      observed.directoryIdentity === null
    ) {
      const nextIdentity = await this.getDirectoryIdentity(observed.directory);
      if (this.observed.get(target) !== observed) return;
      if (nextIdentity !== null) {
        this.dependencies.clearInterval(observed.fallback);
        observed.fallback = null;
        observed.directoryIdentity = nextIdentity;
        this.startWatching(target, observed.directory, observed);
      }
    }
    const version = await getExplorerFileVersion({
      root: observed.cwd,
      relativePath: observed.path,
    });
    const nextFingerprint = fingerprint(version);
    for (const [listener, subscription] of observed.listeners) {
      if (nextFingerprint === subscription.fingerprint) continue;
      subscription.fingerprint = nextFingerprint;
      listener({ ...version, cwd: subscription.cwd, path: subscription.path });
    }
  }

  private stopWatching(observed: ObservedFile): void {
    observed.watcher?.close();
    if (observed.debounce) this.dependencies.clearTimeout(observed.debounce);
    if (observed.fallback) this.dependencies.clearInterval(observed.fallback);
    observed.watcher = null;
    observed.debounce = null;
    observed.fallback = null;
  }
}

function fingerprint(version: FileVersion): string {
  if (version.status !== "ready") return version.status;
  return `${version.status}:${version.revision ?? `${version.size}:${version.modifiedAt}`}`;
}
