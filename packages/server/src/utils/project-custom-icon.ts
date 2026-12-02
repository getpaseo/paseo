import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { ProjectIconSource } from "@getpaseo/protocol/messages";

import { writeFileAtomic } from "../server/atomic-file.js";
import type { PersistedProjectRecord, ProjectRegistry } from "../server/workspace-registry.js";
import { getImageDimensions, getProjectIcon, type ProjectIcon } from "./project-icon.js";

const MAX_ICON_BYTES = 512 * 1024;
const ICON_TOO_LARGE_ERROR = "Icon must be 512 KB or smaller";

// A save validates, writes bytes, and updates the registry. Two concurrent
// saves for one project would interleave those steps.
const inFlightSaves = new Map<string, Promise<unknown>>();

/**
 * The only writer of custom project icons. The client owns image acquisition;
 * this boundary accepts bytes, validates them, and replaces whatever was stored.
 */
export async function setProjectCustomIcon(input: {
  paseoHome: string;
  projectId: string;
  source: ProjectIconSource;
  projects: ProjectRegistry;
}): Promise<PersistedProjectRecord> {
  return serialize(input.projectId, async () => {
    if (!(await input.projects.get(input.projectId))) throw new Error("Project not found");

    let customIconRevision: string | null = null;
    if (input.source.type === "automatic") {
      await removeProjectCustomIcon(input);
    } else {
      const bytes = Buffer.from(input.source.data, "base64");
      validateIcon(bytes);
      await writeFileAtomic(cachePath(input.paseoHome, input.projectId), bytes);
      customIconRevision = randomUUID();
    }

    const updated = await input.projects.update(input.projectId, (current) => ({
      ...current,
      customIconRevision,
      updatedAt: new Date().toISOString(),
    }));
    if (!updated) {
      // The project was removed mid-save, so its own cleanup missed these bytes.
      await removeProjectCustomIcon(input);
      throw new Error("Project not found");
    }
    return updated;
  });
}

export interface ProjectIconReadInput {
  paseoHome: string;
  project: PersistedProjectRecord;
}

/** Resolves the icon a project renders with, whichever mode it is in. */
export async function readProjectIcon(input: ProjectIconReadInput): Promise<ProjectIcon | null> {
  return (await readProjectIconSnapshot(input)).icon;
}

export interface ProjectIconSnapshot {
  icon: ProjectIcon | null;
  revision: string;
}

export type ReadProjectIconSnapshot = (input: ProjectIconReadInput) => Promise<ProjectIconSnapshot>;

export interface ProjectIconReaderOptions {
  ttlMs?: number;
  now?: () => number;
  readSnapshot?: ReadProjectIconSnapshot;
}

const AUTOMATIC_ICON_CACHE_TTL_MS = 30_000;

interface CachedProjectIconSnapshot {
  key: string;
  snapshot: ProjectIconSnapshot;
  expiresAt: number;
}

export interface SessionProjectIcons {
  snapshot(project: PersistedProjectRecord): Promise<ProjectIconSnapshot>;
  read(project: PersistedProjectRecord): Promise<ProjectIcon | null>;
  invalidate(projectId: string): void;
  forget(projectId: string): void;
}

/** Shares filesystem scans across sessions while keeping their advertised icons independent. */
export class ProjectIconReader {
  private readonly snapshots = new Map<string, CachedProjectIconSnapshot>();
  private readonly inFlight = new Map<
    string,
    { key: string; promise: Promise<ProjectIconSnapshot> }
  >();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly readSnapshot: ReadProjectIconSnapshot;

  constructor(
    private readonly paseoHome: string,
    options?: ProjectIconReaderOptions,
  ) {
    this.ttlMs = options?.ttlMs ?? AUTOMATIC_ICON_CACHE_TTL_MS;
    this.now = options?.now ?? (() => Date.now());
    this.readSnapshot = options?.readSnapshot ?? readProjectIconSnapshot;
  }

  invalidate(projectId: string): void {
    this.snapshots.delete(projectId);
    this.inFlight.delete(projectId);
  }

  async snapshot(project: PersistedProjectRecord): Promise<ProjectIconSnapshot> {
    const key = projectIconCacheKey(project);
    const cached = this.snapshots.get(project.projectId);
    const now = this.now();
    if (
      cached &&
      cached.key === key &&
      (project.customIconRevision !== null || now < cached.expiresAt)
    ) {
      return cached.snapshot;
    }
    const existing = this.inFlight.get(project.projectId);
    if (existing && existing.key === key) {
      return existing.promise;
    }
    const promise = this.readSnapshot({ paseoHome: this.paseoHome, project })
      .then((snapshot) => {
        // Only commit if invalidate() was not called while this scan was in flight.
        if (this.inFlight.get(project.projectId)?.promise === promise) {
          this.snapshots.set(project.projectId, {
            key,
            snapshot,
            expiresAt: this.now() + this.ttlMs,
          });
        }
        return snapshot;
      })
      .finally(() => {
        if (this.inFlight.get(project.projectId)?.promise === promise) {
          this.inFlight.delete(project.projectId);
        }
      });
    this.inFlight.set(project.projectId, { key, promise });
    return promise;
  }

  forSession(): SessionProjectIcons {
    const advertised = new Map<string, ProjectIconSnapshot>();
    return {
      snapshot: async (project) => {
        const snapshot = await this.snapshot(project);
        advertised.set(project.projectId, snapshot);
        return snapshot;
      },
      read: async (project) =>
        (advertised.get(project.projectId) ?? (await this.snapshot(project))).icon,
      invalidate: (projectId) => this.invalidate(projectId),
      forget: (projectId) => {
        advertised.delete(projectId);
      },
    };
  }
}

function projectIconCacheKey(project: PersistedProjectRecord): string {
  return `${project.rootPath}\0${project.customIconRevision ?? ""}`;
}

/** Reads the effective icon and gives that exact result a stable identity. */
export async function readProjectIconSnapshot(
  input: ProjectIconReadInput,
): Promise<ProjectIconSnapshot> {
  if (input.project.customIconRevision) {
    let icon: ProjectIcon | null = null;
    try {
      icon = validateIcon(await readFile(cachePath(input.paseoHome, input.project.projectId)));
    } catch {
      // A missing/corrupt custom icon is itself a cacheable result until the
      // registry revision changes.
    }
    return {
      icon,
      revision: icon
        ? iconRevision("custom", icon)
        : `custom:none:${input.project.customIconRevision}`,
    };
  }
  const icon = await getProjectIcon(input.project.rootPath);
  if (!icon) return { icon: null, revision: "automatic:none:v1" };
  return { icon, revision: iconRevision("automatic", icon) };
}

function iconRevision(source: "automatic" | "custom", icon: ProjectIcon): string {
  const fingerprint = createHash("sha256")
    .update(icon.mimeType)
    .update("\0")
    .update(icon.data)
    .digest("hex");
  return `${source}:${fingerprint}`;
}

export async function removeProjectCustomIcon(input: {
  paseoHome: string;
  projectId: string;
}): Promise<void> {
  await rm(cachePath(input.paseoHome, input.projectId), { force: true });
}

async function serialize<T>(projectId: string, save: () => Promise<T>): Promise<T> {
  const previous = inFlightSaves.get(projectId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(save);
  inFlightSaves.set(projectId, next);
  try {
    return await next;
  } finally {
    if (inFlightSaves.get(projectId) === next) inFlightSaves.delete(projectId);
  }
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
