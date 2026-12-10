import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { ProjectPruneSkipReason } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { areEquivalentPaths } from "../utils/path.js";
import { removeProjectCustomIcon } from "../utils/project-custom-icon.js";
import type {
  PersistedProjectRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "./workspace-registry.js";

const DEFAULT_INSPECTION_TIMEOUT_MS = 5_000;
// A timed-out stat keeps its libuv thread until the OS answers, so stop asking
// before a hung filesystem takes the whole pool.
const MAX_TIMED_OUT_INSPECTIONS = 2;

// A missing path below one of these usually means an unmounted volume or an
// offline share, which proves nothing about the project.
const MOUNT_CONTAINERS = ["/Volumes", "/Network", "/mnt", "/media", "/run/media", "/net"];

// Finder leaves these in a directory whether or not a volume is mounted on it.
const PLACEHOLDER_ENTRIES = new Set([".DS_Store", ".localized", "Icon\r"]);

export interface PrunedProject {
  projectId: string;
  rootPath: string;
}

export interface SkippedProject extends PrunedProject {
  reason: ProjectPruneSkipReason;
}

export interface ProjectPruneResult {
  removed: PrunedProject[];
  wouldRemove: PrunedProject[];
  skipped: SkippedProject[];
}

export interface PruneDeadProjectsInput {
  dryRun: boolean;
  projectRegistry: Pick<ProjectRegistry, "list" | "removeIf" | "hasLoadError">;
  workspaceRegistry: Pick<WorkspaceRegistry, "listAll" | "existsOnDisk" | "hasLoadError">;
  paseoHome: string;
  logger: Logger;
  homeDirectory?: string;
  statPath?: (targetPath: string) => Promise<unknown>;
  realPath?: (targetPath: string) => Promise<string>;
  inspectionTimeoutMs?: number;
}

type RootState = "present" | "missing" | "inaccessible" | "removable_volume";

type Observation<T> = { ok: true; value: T } | { ok: false; code: string | undefined };

/**
 * Removes Project records whose root directory is gone and that no workspace,
 * active or archived, refers to. Every doubt keeps the record: the root counts
 * as gone only when it answers ENOENT inside a readable, non-empty parent off
 * the mount directories. Projects with a present root are not candidates and
 * are not reported.
 */
export async function pruneDeadProjects(
  input: PruneDeadProjectsInput,
): Promise<ProjectPruneResult> {
  const result: ProjectPruneResult = { removed: [], wouldRemove: [], skipped: [] };
  const projects = await input.projectRegistry.list();
  const inspect = createRootInspector(input);
  const candidates: PersistedProjectRecord[] = [];

  for (const project of projects) {
    const protectedReason = protectedRootReason(project.rootPath, input.homeDirectory ?? homedir());
    const state = await inspect(project.rootPath);
    if (state === "present") continue;
    const reason = protectedReason ?? (state === "missing" ? null : state);
    if (reason) {
      result.skipped.push({ ...describe(project), reason });
      continue;
    }
    candidates.push(project);
  }

  // Read workspaces after the slow filesystem pass so the answer is current.
  const referenced = await listReferencedProjectIds(input.workspaceRegistry);
  // A registry that failed to load reads as empty, which would make every
  // project look unreferenced.
  if (input.projectRegistry.hasLoadError?.() || input.workspaceRegistry.hasLoadError?.()) {
    throw new Error("Project pruning is unavailable because a registry file failed to load");
  }
  if (candidates.length > 0 && !(await input.workspaceRegistry.existsOnDisk())) {
    throw new Error(
      "Project pruning is unavailable because the workspace registry file is missing",
    );
  }

  for (const project of candidates) {
    if (referenced.has(project.projectId)) {
      result.skipped.push({ ...describe(project), reason: "has_workspaces" });
      continue;
    }
    if (input.dryRun) {
      result.wouldRemove.push(describe(project));
      continue;
    }
    const reason = await removeIfStillDead(input, inspect, project);
    if (reason) {
      result.skipped.push({ ...describe(project), reason });
    } else {
      result.removed.push(describe(project));
    }
  }

  return result;
}

async function removeIfStillDead(
  input: PruneDeadProjectsInput,
  inspect: (rootPath: string) => Promise<RootState>,
  scanned: PersistedProjectRecord,
): Promise<ProjectPruneSkipReason | null> {
  if (!input.projectRegistry.removeIf) return "changed";
  let refusal: ProjectPruneSkipReason = "changed";

  const removed = await input.projectRegistry.removeIf(scanned.projectId, async (current) => {
    if (current.rootPath !== scanned.rootPath) return false;
    const referenced = await listReferencedProjectIds(input.workspaceRegistry);
    if (referenced.has(scanned.projectId)) {
      refusal = "has_workspaces";
      return false;
    }
    // The filesystem check runs last, closest to the removal.
    return (await inspect(current.rootPath)) === "missing";
  });
  if (!removed) return refusal;

  await removeProjectCustomIcon({
    paseoHome: input.paseoHome,
    projectId: scanned.projectId,
  }).catch((error) => {
    input.logger.warn(
      { err: error, projectId: scanned.projectId },
      "Failed to clean up pruned project icon",
    );
  });
  input.logger.info(
    { projectId: scanned.projectId, rootPath: scanned.rootPath },
    "Pruned project with a missing root directory",
  );
  return null;
}

async function listReferencedProjectIds(
  workspaceRegistry: Pick<WorkspaceRegistry, "listAll">,
): Promise<Set<string>> {
  return new Set((await workspaceRegistry.listAll()).map((workspace) => workspace.projectId));
}

function describe(project: PersistedProjectRecord): PrunedProject {
  return { projectId: project.projectId, rootPath: project.rootPath };
}

function protectedRootReason(
  rootPath: string,
  homeDirectory: string,
): ProjectPruneSkipReason | null {
  // A relative path would be resolved against the daemon's own directory.
  if (rootPath === "~") return "home_directory";
  if (!path.isAbsolute(rootPath)) return "inaccessible";
  if (areEquivalentPaths(rootPath, homeDirectory)) return "home_directory";
  return isOnMount(path.resolve(rootPath)) ? "removable_volume" : null;
}

function isOnMount(resolvedPath: string): boolean {
  // A Windows network share (`\\server\share`, not a `\\?\C:` long path) can be offline.
  if (process.platform === "win32" && /^\\\\(?!\?\\[a-z]:)/i.test(resolvedPath)) return true;
  // macOS and Windows match path names regardless of case.
  const fold = (value: string) => (process.platform === "linux" ? value : value.toLowerCase());
  const target = fold(resolvedPath);
  return MOUNT_CONTAINERS.map(fold).some(
    (container) => target === container || target.startsWith(`${container}/`),
  );
}

function createRootInspector(
  input: PruneDeadProjectsInput,
): (rootPath: string) => Promise<RootState> {
  const statPath = input.statPath ?? stat;
  const realPath = input.realPath ?? realpath;
  const timeoutMs = input.inspectionTimeoutMs ?? DEFAULT_INSPECTION_TIMEOUT_MS;
  let timedOut = 0;

  async function observe<T>(operation: () => Promise<T>): Promise<Observation<T>> {
    if (timedOut >= MAX_TIMED_OUT_INSPECTIONS) return { ok: false, code: undefined };
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<Observation<T>>((resolve) => {
      timer = setTimeout(() => {
        timedOut += 1;
        resolve({ ok: false, code: undefined });
      }, timeoutMs);
    });
    const observed = Promise.resolve()
      .then(operation)
      .then(
        (value): Observation<T> => ({ ok: true, value }),
        (error: NodeJS.ErrnoException): Observation<T> => ({ ok: false, code: error.code }),
      );
    try {
      return await Promise.race([observed, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  return async (rootPath) => {
    const root = await observe(() => statPath(rootPath));
    if (root.ok) return "present";
    if (root.code !== "ENOENT") return "inaccessible";

    // ENOENT also comes from a drive or share that is offline, so require proof
    // that the directory which held the root is still there.
    const link = await observe(() => lstat(rootPath));
    // A root that is itself a dangling symlink points somewhere unreachable.
    if (link.ok || link.code !== "ENOENT") return "inaccessible";
    const parent = path.dirname(rootPath);
    // Fails for a missing parent, including one behind a dangling symlink.
    const resolvedParent = await observe(() => realPath(parent));
    if (!resolvedParent.ok) return "inaccessible";
    if (isOnMount(resolvedParent.value)) return "removable_volume";
    // An empty directory is what an unmounted mount point looks like.
    const siblings = await observe(() => readdir(parent));
    const populated = siblings.ok && siblings.value.some((name) => !PLACEHOLDER_ENTRIES.has(name));
    return populated ? "missing" : "inaccessible";
  };
}
