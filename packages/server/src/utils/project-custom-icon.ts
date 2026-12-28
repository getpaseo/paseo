import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { ProjectIconSource } from "@getpaseo/protocol/messages";

import { writeFileAtomic } from "../server/atomic-file.js";
import { DaemonStateGuard } from "../server/daemon-state-guard.js";
import type { PersistedProjectRecord, ProjectRegistry } from "../server/workspace-registry.js";
import { getProjectIcon, type ProjectIcon } from "./project-icon.js";
import { InvalidSquareImageError, validateSquareImage } from "./square-image.js";

export const DEFAULT_AUTOMATIC_ICON_TTL_MS = 5 * 60_000;

export interface ProjectIconSnapshot {
  icon: ProjectIcon | null;
  revision: string;
}

export interface ProjectIconStoreOptions {
  paseoHome: string;
  worktreesRoot?: string;
  automaticIconTtlMs?: number;
  now?: () => number;
  /** Optional custom icon file reader for deterministic tests without module mocks. */
  readCustomIconFile?: (filePath: string) => Promise<Buffer>;
  /** Optional automatic icon reader for deterministic tests without module mocks. */
  loadAutomaticIcon?: (
    rootPath: string,
    options?: { daemonState?: DaemonStateGuard },
  ) => Promise<ProjectIcon | null>;
}

export interface ProjectIconReadOptions {
  /**
   * Whether the caller has owner-level daemon-state access.
   * Defaults to false (fail-closed) so automatic icon discovery never
   * shares non-secret `$PASEO_HOME` files with scoped sessions.
   */
  canAccessDaemonState?: boolean;
}

interface CachedCustomEntry {
  customIconRevision: string;
  promise: Promise<ProjectIconSnapshot>;
}

interface CachedAutomaticEntry {
  rootPath: string;
  /** `null` while the scan is in flight; stamped when the scan finishes. */
  loadedAtMs: number | null;
  promise: Promise<ProjectIconSnapshot>;
}

type AutomaticIconCacheSlot = "automaticScoped" | "automaticOwner";

interface ProjectIconCacheBucket {
  custom?: CachedCustomEntry;
  automaticScoped?: CachedAutomaticEntry;
  automaticOwner?: CachedAutomaticEntry;
}

function isEnoentError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

/**
 * Daemon-scoped owner of project icon reads, custom icon writes, and icon snapshot caching.
 *
 * - Custom icons (`customIconRevision !== null`) stay valid while `customIconRevision` matches
 *   and are immediately updated or evicted on writes and removals.
 * - Automatic icons (`customIconRevision === null`, including automatic-none) are cached per
 *   `(projectId, accessTier)` while `rootPath` matches and the TTL has not elapsed.
 */
export class ProjectIconStore {
  private readonly paseoHome: string;
  private readonly automaticIconTtlMs: number;
  private readonly now: () => number;
  private readonly readCustomIconFile: (filePath: string) => Promise<Buffer>;
  private readonly loadAutomaticIcon: (
    rootPath: string,
    options?: { daemonState?: DaemonStateGuard },
  ) => Promise<ProjectIcon | null>;
  private readonly restrictedDaemonState: DaemonStateGuard;
  private readonly ownerDaemonState: DaemonStateGuard;
  // A save validates, writes bytes, and updates the registry. Two concurrent
  // saves for one project would interleave those steps.
  private readonly inFlightSaves = new Map<string, Promise<unknown>>();
  // Stores in-flight and settled promises directly so concurrent cold loads share one scan
  // and `invalidate(projectId)` prevents pre-invalidation loads from surviving in cache.
  private readonly cache = new Map<string, ProjectIconCacheBucket>();

  constructor(options: ProjectIconStoreOptions) {
    this.paseoHome = options.paseoHome;
    this.automaticIconTtlMs = options.automaticIconTtlMs ?? DEFAULT_AUTOMATIC_ICON_TTL_MS;
    this.now = options.now ?? Date.now;
    this.readCustomIconFile = options.readCustomIconFile ?? ((filePath) => readFile(filePath));
    this.loadAutomaticIcon = options.loadAutomaticIcon ?? getProjectIcon;
    this.restrictedDaemonState = new DaemonStateGuard({
      paseoHome: options.paseoHome,
      worktreesRoot: options.worktreesRoot,
      canAccessDaemonState: () => false,
    });
    this.ownerDaemonState = new DaemonStateGuard({
      paseoHome: options.paseoHome,
      worktreesRoot: options.worktreesRoot,
      canAccessDaemonState: () => true,
    });
  }

  /** Reads the effective icon and gives that exact result a stable identity. */
  async getSnapshot(
    project: PersistedProjectRecord,
    options?: ProjectIconReadOptions,
  ): Promise<ProjectIconSnapshot> {
    if (project.customIconRevision) {
      return this.getCustomSnapshot({
        projectId: project.projectId,
        customIconRevision: project.customIconRevision,
      });
    }
    return this.getAutomaticSnapshot({
      projectId: project.projectId,
      rootPath: project.rootPath,
      allowDaemonState: options?.canAccessDaemonState === true,
    });
  }

  /**
   * The only writer of custom project icons. The client owns image acquisition;
   * this boundary accepts bytes, validates them, and replaces whatever was stored.
   */
  async setCustomIcon(input: {
    projectId: string;
    source: ProjectIconSource;
    projects: ProjectRegistry;
  }): Promise<PersistedProjectRecord> {
    return this.serialize(input.projectId, async () => {
      if (!(await input.projects.get(input.projectId))) {
        throw new Error("Project not found");
      }

      let customIconRevision: string | null = null;

      if (input.source.type === "automatic") {
        await this.deleteCustomIconFile(input.projectId);
        this.invalidate(input.projectId);
      } else {
        const { bytes, icon: uploadedIcon } = validateIcon(
          Buffer.from(input.source.data, "base64"),
        );
        await writeFileAtomic(cachePath(this.paseoHome, input.projectId), bytes);
        customIconRevision = randomUUID();
        this.setCustomBucket({
          projectId: input.projectId,
          entry: {
            customIconRevision,
            promise: Promise.resolve({
              icon: uploadedIcon,
              revision: iconRevision("custom", uploadedIcon),
            }),
          },
        });
      }

      let updated: PersistedProjectRecord | null;
      try {
        updated = await input.projects.update(input.projectId, (current) => ({
          ...current,
          customIconRevision,
          updatedAt: new Date().toISOString(),
        }));
      } catch (error) {
        this.invalidate(input.projectId);
        throw error;
      }

      if (!updated) {
        // The project was removed mid-save, so its own cleanup missed these bytes.
        await this.deleteCustomIconFile(input.projectId);
        this.invalidate(input.projectId);
        throw new Error("Project not found");
      }

      if (customIconRevision === null) {
        this.clearBucketSlot({ projectId: input.projectId, slot: "custom" });
      }

      return updated;
    });
  }

  async removeCustomIcon(projectId: string): Promise<void> {
    await this.serialize(projectId, async () => {
      try {
        await this.deleteCustomIconFile(projectId);
      } finally {
        this.invalidate(projectId);
      }
    });
  }

  invalidate(projectId: string): void {
    this.cache.delete(projectId);
  }

  private getCustomSnapshot(input: {
    projectId: string;
    customIconRevision: string;
  }): Promise<ProjectIconSnapshot> {
    const existing = this.cache.get(input.projectId)?.custom;
    if (existing && existing.customIconRevision === input.customIconRevision) {
      return existing.promise;
    }

    const entry: CachedCustomEntry = {
      customIconRevision: input.customIconRevision,
      promise: Promise.resolve().then(() => this.loadCustomSnapshot({ ...input, entry })),
    };
    this.setCustomBucket({ projectId: input.projectId, entry });
    return entry.promise;
  }

  private getAutomaticSnapshot(input: {
    projectId: string;
    rootPath: string;
    allowDaemonState: boolean;
  }): Promise<ProjectIconSnapshot> {
    const slot: AutomaticIconCacheSlot = input.allowDaemonState
      ? "automaticOwner"
      : "automaticScoped";
    const nowMs = this.now();
    const existing = this.cache.get(input.projectId)?.[slot];
    if (
      existing &&
      this.isReusableAutomaticEntry({
        entry: existing,
        rootPath: input.rootPath,
        nowMs,
      })
    ) {
      return existing.promise;
    }

    const entry: CachedAutomaticEntry = {
      rootPath: input.rootPath,
      loadedAtMs: null,
      promise: Promise.resolve().then(() =>
        this.loadAutomaticSnapshot({
          projectId: input.projectId,
          rootPath: input.rootPath,
          allowDaemonState: input.allowDaemonState,
          slot,
          entry,
        }),
      ),
    };
    this.setAutomaticSlot({ projectId: input.projectId, slot, entry });
    return entry.promise;
  }

  private isReusableAutomaticEntry(input: {
    entry: CachedAutomaticEntry;
    rootPath: string;
    nowMs: number;
  }): boolean {
    const matchesRootPath = input.entry.rootPath === input.rootPath;
    if (!matchesRootPath) {
      return false;
    }
    const { loadedAtMs } = input.entry;
    if (loadedAtMs === null) {
      return true;
    }
    const ageMs = input.nowMs - loadedAtMs;
    const isWithinTtl = ageMs >= 0 && ageMs < this.automaticIconTtlMs;
    return isWithinTtl;
  }

  private async loadCustomSnapshot(input: {
    projectId: string;
    customIconRevision: string;
    entry: CachedCustomEntry;
  }): Promise<ProjectIconSnapshot> {
    try {
      const bytes = await this.readCustomIconFile(cachePath(this.paseoHome, input.projectId));
      const { icon } = validateIcon(bytes);
      return { icon, revision: iconRevision("custom", icon) };
    } catch (error) {
      const isPermanentFailure = isEnoentError(error) || error instanceof InvalidSquareImageError;
      if (!isPermanentFailure) {
        // Evict transient I/O errors (e.g. EMFILE, EIO, EACCES) so the next read recovers,
        // while degrading this call to no-icon rather than failing the whole project.list.
        this.clearBucketSlot({
          projectId: input.projectId,
          slot: "custom",
          expectedEntry: input.entry,
        });
      }
      return {
        icon: null,
        revision: `custom:none:${input.customIconRevision}`,
      };
    }
  }

  private async loadAutomaticSnapshot(input: {
    projectId: string;
    rootPath: string;
    allowDaemonState: boolean;
    slot: AutomaticIconCacheSlot;
    entry: CachedAutomaticEntry;
  }): Promise<ProjectIconSnapshot> {
    try {
      const daemonState = input.allowDaemonState
        ? this.ownerDaemonState
        : this.restrictedDaemonState;
      const icon = await this.loadAutomaticIcon(input.rootPath, {
        daemonState,
      });
      input.entry.loadedAtMs = this.now();
      if (this.automaticIconTtlMs <= 0) {
        this.clearBucketSlot({
          projectId: input.projectId,
          slot: input.slot,
          expectedEntry: input.entry,
        });
      }
      if (!icon) {
        return { icon: null, revision: "automatic:none:v1" };
      }
      return { icon, revision: iconRevision("automatic", icon) };
    } catch (error) {
      this.clearBucketSlot({
        projectId: input.projectId,
        slot: input.slot,
        expectedEntry: input.entry,
      });
      throw error;
    }
  }

  // Custom and automatic modes are mutually exclusive per project, so entering one drops the other.
  private setCustomBucket(input: { projectId: string; entry: CachedCustomEntry }): void {
    this.cache.set(input.projectId, { custom: input.entry });
  }

  private setAutomaticSlot(input: {
    projectId: string;
    slot: AutomaticIconCacheSlot;
    entry: CachedAutomaticEntry;
  }): void {
    const existing = this.cache.get(input.projectId);
    const otherSlot: AutomaticIconCacheSlot =
      input.slot === "automaticOwner" ? "automaticScoped" : "automaticOwner";
    const otherEntry = existing?.[otherSlot];
    const next: ProjectIconCacheBucket = {
      [input.slot]: input.entry,
    };
    if (otherEntry && otherEntry.rootPath === input.entry.rootPath) {
      next[otherSlot] = otherEntry;
    }
    this.cache.set(input.projectId, next);
  }

  private clearBucketSlot(input: {
    projectId: string;
    slot: keyof ProjectIconCacheBucket;
    expectedEntry?: CachedCustomEntry | CachedAutomaticEntry;
  }): void {
    const bucket = this.cache.get(input.projectId);
    if (!bucket?.[input.slot]) {
      return;
    }
    if (input.expectedEntry && bucket[input.slot] !== input.expectedEntry) {
      return;
    }
    delete bucket[input.slot];
    if (!bucket.custom && !bucket.automaticScoped && !bucket.automaticOwner) {
      this.cache.delete(input.projectId);
    }
  }

  private async deleteCustomIconFile(projectId: string): Promise<void> {
    await rm(cachePath(this.paseoHome, projectId), { force: true });
  }

  private async serialize<T>(projectId: string, save: () => Promise<T>): Promise<T> {
    const previous = this.inFlightSaves.get(projectId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(save);
    this.inFlightSaves.set(projectId, next);
    try {
      return await next;
    } finally {
      if (this.inFlightSaves.get(projectId) === next) {
        this.inFlightSaves.delete(projectId);
      }
    }
  }
}

export interface ProjectIconReaderOptions {
  canAccessDaemonState?: () => boolean;
}

/** Keeps the icon bytes served by a session aligned with its advertised revision. */
export class ProjectIconReader {
  private readonly advertised = new Map<string, ProjectIconSnapshot>();
  private readonly canAccessDaemonState: () => boolean;
  private generation = 0;

  constructor(
    private readonly store: ProjectIconStore,
    options?: ProjectIconReaderOptions,
  ) {
    this.canAccessDaemonState = options?.canAccessDaemonState ?? (() => false);
  }

  clear(): void {
    this.generation += 1;
    this.advertised.clear();
  }

  async snapshot(project: PersistedProjectRecord): Promise<ProjectIconSnapshot> {
    for (;;) {
      const generation = this.generation;
      const snapshot = await this.store.getSnapshot(project, {
        canAccessDaemonState: this.canAccessDaemonState(),
      });
      if (this.generation === generation) {
        this.advertised.set(project.projectId, snapshot);
        return snapshot;
      }
    }
  }

  async read(project: PersistedProjectRecord): Promise<ProjectIcon | null> {
    return (this.advertised.get(project.projectId) ?? (await this.snapshot(project))).icon;
  }
}

function iconRevision(source: "automatic" | "custom", icon: ProjectIcon): string {
  const fingerprint = createHash("sha256")
    .update(icon.mimeType)
    .update("\0")
    .update(icon.data)
    .digest("hex");
  return `${source}:${fingerprint}`;
}

function cachePath(paseoHome: string, projectId: string): string {
  const key = createHash("sha256").update(projectId).digest("hex");
  return join(paseoHome, "projects", "icons", `${key}.bin`);
}

function validateIcon(buffer: Buffer): { bytes: Buffer; icon: ProjectIcon } {
  const validated = validateSquareImage(buffer, { subject: "Icon" });
  return {
    bytes: validated.bytes,
    icon: { data: validated.data, mimeType: validated.mimeType },
  };
}
