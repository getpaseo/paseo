import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { ProjectIconSource } from "@getpaseo/protocol/messages";

import { writeFileAtomic } from "../server/atomic-file.js";
import { DaemonStateGuard } from "../server/daemon-state-guard.js";
import type { PersistedProjectRecord, ProjectRegistry } from "../server/workspace-registry.js";
import { getImageDimensions, getProjectIcon, type ProjectIcon } from "./project-icon.js";

const MAX_ICON_BYTES = 512 * 1024;
const ICON_TOO_LARGE_ERROR = "Icon must be 512 KB or smaller";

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

interface CachedCustomIconEntry {
  customIconRevision: string;
  snapshot: ProjectIconSnapshot;
}

interface CachedAutomaticIconEntry {
  rootPath: string;
  snapshot: ProjectIconSnapshot;
  loadedAtMs: number;
}

type AutomaticIconCacheSlot = "automaticScoped" | "automaticOwner";

interface ProjectIconCacheBucket {
  custom?: CachedCustomIconEntry;
  automaticScoped?: CachedAutomaticIconEntry;
  automaticOwner?: CachedAutomaticIconEntry;
}

interface InFlightLoad {
  projectId: string;
  kind: "custom" | "automatic";
  stale: boolean;
  promise: Promise<ProjectIconSnapshot>;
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
  private readonly inFlightLoads = new Map<string, InFlightLoad>();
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
      return this.getCustomSnapshot(project.projectId, project.customIconRevision);
    }
    return this.getAutomaticSnapshot(
      project.projectId,
      project.rootPath,
      options?.canAccessDaemonState === true,
    );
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
      let diskTouched = false;

      if (input.source.type === "automatic") {
        await this.deleteCustomIconFile(input.projectId);
        diskTouched = true;
        this.invalidate(input.projectId);
      } else {
        const bytes = Buffer.from(input.source.data, "base64");
        const uploadedIcon = validateIcon(bytes);
        await writeFileAtomic(cachePath(this.paseoHome, input.projectId), bytes);
        diskTouched = true;
        customIconRevision = randomUUID();
        this.invalidate(input.projectId);
        this.setCustomCache(input.projectId, {
          customIconRevision,
          snapshot: {
            icon: uploadedIcon,
            revision: iconRevision("custom", uploadedIcon),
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
        if (diskTouched) {
          this.invalidate(input.projectId);
        }
        throw error;
      }

      if (!updated) {
        // The project was removed mid-save, so its own cleanup missed these bytes.
        await this.deleteCustomIconFile(input.projectId);
        this.invalidate(input.projectId);
        throw new Error("Project not found");
      }

      if (customIconRevision !== null && updated.customIconRevision !== customIconRevision) {
        this.invalidate(input.projectId);
      } else if (customIconRevision === null) {
        this.clearCustomCache(input.projectId);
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
    for (const [key, entry] of this.inFlightLoads) {
      if (entry.projectId === projectId) {
        entry.stale = true;
        this.inFlightLoads.delete(key);
      }
    }
  }

  private getCustomSnapshot(
    projectId: string,
    customIconRevision: string,
  ): Promise<ProjectIconSnapshot> {
    const cached = this.cache.get(projectId)?.custom;
    if (cached && cached.customIconRevision === customIconRevision) {
      return Promise.resolve(cached.snapshot);
    }

    const loadKey = JSON.stringify(["custom", projectId, customIconRevision]);
    const existing = this.inFlightLoads.get(loadKey);
    if (existing) {
      return existing.promise;
    }

    const entry: InFlightLoad = {
      projectId,
      kind: "custom",
      stale: false,
      promise: Promise.resolve().then(() => this.loadCustomSnapshot(projectId, customIconRevision)),
    };
    const tracked = entry.promise.then(
      (snapshot) => {
        if (this.inFlightLoads.get(loadKey) === entry) {
          this.inFlightLoads.delete(loadKey);
        }
        if (!entry.stale) {
          this.setCustomCache(projectId, { customIconRevision, snapshot });
        }
        return snapshot;
      },
      (error: unknown) => {
        if (this.inFlightLoads.get(loadKey) === entry) {
          this.inFlightLoads.delete(loadKey);
        }
        throw error;
      },
    );
    entry.promise = tracked;
    this.inFlightLoads.set(loadKey, entry);
    return tracked;
  }

  private getAutomaticSnapshot(
    projectId: string,
    rootPath: string,
    allowDaemonState: boolean,
  ): Promise<ProjectIconSnapshot> {
    const slot: AutomaticIconCacheSlot = allowDaemonState ? "automaticOwner" : "automaticScoped";
    const nowMs = this.now();
    const cached = this.cache.get(projectId)?.[slot];
    if (
      cached &&
      cached.rootPath === rootPath &&
      nowMs >= cached.loadedAtMs &&
      nowMs - cached.loadedAtMs < this.automaticIconTtlMs
    ) {
      return Promise.resolve(cached.snapshot);
    }

    const loadKey = JSON.stringify(["automatic", slot, projectId, rootPath]);
    const existing = this.inFlightLoads.get(loadKey);
    if (existing) {
      return existing.promise;
    }

    const startedAtMs = nowMs;
    const entry: InFlightLoad = {
      projectId,
      kind: "automatic",
      stale: false,
      promise: Promise.resolve().then(() => this.loadAutomaticSnapshot(rootPath, allowDaemonState)),
    };
    const tracked = entry.promise.then(
      (snapshot) => {
        if (this.inFlightLoads.get(loadKey) === entry) {
          this.inFlightLoads.delete(loadKey);
        }
        if (!entry.stale && this.automaticIconTtlMs > 0) {
          this.setAutomaticCache(projectId, slot, {
            rootPath,
            snapshot,
            loadedAtMs: startedAtMs,
          });
        }
        return snapshot;
      },
      (error: unknown) => {
        if (this.inFlightLoads.get(loadKey) === entry) {
          this.inFlightLoads.delete(loadKey);
        }
        throw error;
      },
    );
    entry.promise = tracked;
    this.inFlightLoads.set(loadKey, entry);
    return tracked;
  }

  private async loadCustomSnapshot(
    projectId: string,
    customIconRevision: string,
  ): Promise<ProjectIconSnapshot> {
    let icon: ProjectIcon | null = null;
    try {
      icon = validateIcon(await this.readCustomIconFile(cachePath(this.paseoHome, projectId)));
    } catch {
      // A missing/corrupt custom icon is itself a cacheable result until the
      // registry revision changes.
    }
    return {
      icon,
      revision: icon ? iconRevision("custom", icon) : `custom:none:${customIconRevision}`,
    };
  }

  private async loadAutomaticSnapshot(
    rootPath: string,
    allowDaemonState: boolean,
  ): Promise<ProjectIconSnapshot> {
    const daemonState = allowDaemonState ? this.ownerDaemonState : this.restrictedDaemonState;
    const icon = await this.loadAutomaticIcon(rootPath, { daemonState });
    if (!icon) {
      return { icon: null, revision: "automatic:none:v1" };
    }
    return { icon, revision: iconRevision("automatic", icon) };
  }

  private setCustomCache(projectId: string, entry: CachedCustomIconEntry): void {
    this.cache.set(projectId, { custom: entry });
  }

  private clearCustomCache(projectId: string): void {
    const bucket = this.cache.get(projectId);
    if (bucket?.custom) {
      delete bucket.custom;
      if (!bucket.automaticScoped && !bucket.automaticOwner) {
        this.cache.delete(projectId);
      }
    }
    for (const [key, entry] of this.inFlightLoads) {
      if (entry.projectId === projectId && entry.kind === "custom") {
        entry.stale = true;
        this.inFlightLoads.delete(key);
      }
    }
  }

  private setAutomaticCache(
    projectId: string,
    slot: AutomaticIconCacheSlot,
    entry: CachedAutomaticIconEntry,
  ): void {
    const existing = this.cache.get(projectId);
    const otherSlot: AutomaticIconCacheSlot =
      slot === "automaticOwner" ? "automaticScoped" : "automaticOwner";
    const otherEntry = existing?.[otherSlot];
    const next: ProjectIconCacheBucket = {
      [slot]: entry,
    };
    if (otherEntry && otherEntry.rootPath === entry.rootPath) {
      next[otherSlot] = otherEntry;
    }
    this.cache.set(projectId, next);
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

function detectMimeType(buffer: Buffer): string | null {
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  const header = buffer.toString("ascii", 0, 6);
  if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return "image/webp";
  }
  if (
    buffer.length >= 22 &&
    buffer.readUInt16LE(0) === 0 &&
    buffer.readUInt16LE(2) === 1 &&
    buffer.readUInt16LE(4) > 0
  ) {
    return "image/x-icon";
  }
  return null;
}

function validateIcon(buffer: Buffer): ProjectIcon {
  if (buffer.length === 0 || buffer.length > MAX_ICON_BYTES) {
    throw new Error(ICON_TOO_LARGE_ERROR);
  }
  const mimeType = detectMimeType(buffer);
  if (!mimeType) throw new Error("Unsupported or invalid icon file");
  const size = getImageDimensions(buffer, mimeType);
  if (!size || size.width <= 0 || size.width !== size.height || size.width > 1024) {
    throw new Error("Icon must be a square image up to 1024×1024");
  }
  return { data: buffer.toString("base64"), mimeType };
}
