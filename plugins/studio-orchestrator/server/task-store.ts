import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  StudioProjectStateSchema,
  TaskRecordSchema,
  type StudioProjectState,
  type TaskRecord,
} from "../shared/work-order.js";

/** The workspace layout `studio_init_task` creates. Video tools only read and write inside `cwd`. */
export const studioDirectoryName = ".studio";
export const studioManifestFileName = "task.json";
export const studioSubdirectories = ["scenes", "assets", "previews", "output"] as const;
const scenesDirectoryName = "scenes";

export interface CreateProjectStateInput {
  projectId: string;
  title: string | null;
  canvasWidth: number;
  canvasHeight: number;
  fps: number;
  totalDurationMs: number | null;
}

export interface SaveTaskRecordInput {
  cwd: string;
  record: TaskRecord;
}

export class StudioStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioStoreError";
  }
}

interface WorkerTaskRef {
  cwdKey: string;
  taskId: string;
}

/**
 * Project manifests and task records keyed by workspace `cwd`.
 *
 * `agent.turn.after` fires without a workspace, so it finds a record through the worker agent ID.
 * A workspace's manifest loads from `<cwd>/.studio/task.json` on first access, so a plugin restart
 * resumes the records the previous process wrote.
 */
export class StudioTaskStore {
  private readonly manifests = new Map<string, StudioProjectState>();
  private readonly workerTasks = new Map<string, WorkerTaskRef>();
  private readonly hydrating = new Map<string, Promise<void>>();
  private readonly writes = new Map<string, Promise<void>>();

  manifestPath(cwd: string): string {
    return join(cwd, studioDirectoryName, studioManifestFileName);
  }

  async initialize(cwd: string, input: CreateProjectStateInput): Promise<StudioProjectState> {
    const loaded = await this.load(cwd);
    if (loaded) return loaded;

    // A second init keeps the project-wide defaults the first one set.
    const now = new Date().toISOString();
    const manifest = StudioProjectStateSchema.parse({
      ...input,
      createdAt: now,
      updatedAt: now,
      tasks: {},
    });
    await this.persist(cwd, manifest);
    return manifest;
  }

  async readManifest(cwd: string): Promise<StudioProjectState | null> {
    return this.load(cwd);
  }

  async requireManifest(cwd: string): Promise<StudioProjectState> {
    const manifest = await this.load(cwd);
    if (!manifest) throw new StudioStoreError(notInitializedMessage(cwd));
    return manifest;
  }

  async getTask(cwd: string, taskId: string): Promise<TaskRecord | null> {
    return (await this.load(cwd))?.tasks[taskId] ?? null;
  }

  /** The record of the task one worker agent runs, or ran most recently. */
  async getTaskByWorkerAgent(workerAgentId: string): Promise<TaskRecord | null> {
    const ref = this.workerTasks.get(workerAgentId);
    if (!ref) return null;
    const manifest = this.manifests.get(ref.cwdKey);
    return manifest?.tasks[ref.taskId] ?? null;
  }

  async listTasks(cwd: string): Promise<TaskRecord[]> {
    const manifest = await this.load(cwd);
    return Object.values(manifest?.tasks ?? {});
  }

  async saveTask({ cwd, record }: SaveTaskRecordInput): Promise<TaskRecord> {
    const saved = TaskRecordSchema.parse(record);
    const manifest = await this.load(cwd);
    if (!manifest) throw new StudioStoreError(notInitializedMessage(cwd));
    const next: StudioProjectState = {
      ...manifest,
      updatedAt: saved.updatedAt,
      tasks: { ...manifest.tasks, [saved.taskId]: saved },
    };
    await this.persist(cwd, next);
    return saved;
  }

  private async load(cwd: string): Promise<StudioProjectState | null> {
    const key = await cwdKey(cwd);
    const cached = this.manifests.get(key);
    if (cached) return cached;

    let hydration = this.hydrating.get(key);
    if (!hydration) {
      hydration = this.hydrate(cwd, key);
      this.hydrating.set(key, hydration);
      hydration
        .catch(() => undefined)
        .finally(() => {
          this.hydrating.delete(key);
        });
    }
    await hydration;
    return this.manifests.get(key) ?? null;
  }

  private async hydrate(cwd: string, key: string): Promise<void> {
    const manifest = await readManifestFile(cwd);
    if (!manifest) return;
    this.manifests.set(key, manifest);
    for (const task of Object.values(manifest.tasks)) {
      this.workerTasks.set(task.workerAgentId, { cwdKey: key, taskId: task.taskId });
    }
  }

  private async persist(cwd: string, manifest: StudioProjectState): Promise<void> {
    const key = await cwdKey(cwd);
    this.manifests.set(key, manifest);
    for (const task of Object.values(manifest.tasks)) {
      this.workerTasks.set(task.workerAgentId, { cwdKey: key, taskId: task.taskId });
    }

    const path = this.manifestPath(cwd);
    await mkdir(dirname(path), { recursive: true });
    const previous = this.writes.get(path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => writeAtomically(path, manifest));
    this.writes.set(path, next);
    try {
      await next;
    } finally {
      if (this.writes.get(path) === next) this.writes.delete(path);
    }
  }
}

function notInitializedMessage(cwd: string): string {
  return `No studio project in ${cwd}. Call studio_init_task before dispatching work orders.`;
}

/** Reads the manifest from disk; parses so a hand-edited file fails loudly at the boundary. */
async function readManifestFile(cwd: string): Promise<StudioProjectState | null> {
  let raw: string;
  try {
    raw = await readFile(join(cwd, studioDirectoryName, studioManifestFileName), "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
  return StudioProjectStateSchema.parse(JSON.parse(raw));
}

async function writeAtomically(path: string, manifest: StudioProjectState): Promise<void> {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

async function cwdKey(cwd: string): Promise<string> {
  return realpath(resolve(cwd));
}

export function isErrno(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException).code === code;
}

/**
 * True when `target` is `root` or sits below it after resolving symlinks on the existing prefix,
 * so a symlink inside the workspace cannot point a worker at a file outside it.
 */
export async function isPathInside(root: string, target: string): Promise<boolean> {
  const realRoot = await realpath(root);
  const realTarget = await realpathWithMissingTail(resolve(target));
  const relativePath = relative(realRoot, realTarget);
  return relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath));
}

/** Joins a workspace-relative path onto `root`; an absolute input is taken as written. */
export function resolveWorkspacePath(root: string, path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(root, path);
}

/** A regular file's size, or `null` when nothing regular is there. */
export async function fileSizeOf(path: string): Promise<number | null> {
  try {
    const stats = await stat(path);
    return stats.isFile() ? stats.size : null;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

/**
 * An order's `outputPath` is a scene HTML path. Relative paths resolve inside `<cwd>/scenes/`, so
 * `scene_01.html` and `scenes/scene_01.html` name the same file.
 */
export function resolveOrderOutputPath(cwd: string, outputPath: string): string {
  if (isAbsolute(outputPath)) return resolve(outputPath);
  const relativePath = outputPath.startsWith(`${scenesDirectoryName}/`)
    ? outputPath.slice(scenesDirectoryName.length + 1)
    : outputPath;
  return resolve(cwd, scenesDirectoryName, relativePath);
}

export class WorkOrderPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkOrderPathError";
  }
}

/**
 * Rejects an order whose scene output escapes `<cwd>/scenes/`. The lexical check runs first so a
 * missing `scenes/` directory still fails an escaping path; realpath then catches symlinks.
 */
export function assertOrderOutputInsideScenes(cwd: string, outputPath: string): Promise<void> {
  const scenes = resolve(cwd, scenesDirectoryName);
  const target = resolveOrderOutputPath(cwd, outputPath);
  if (!isLexicallyInside(scenes, target)) {
    return Promise.reject(
      new WorkOrderPathError(
        `outputPath "${outputPath}" must stay inside ${scenes}; it resolves to ${target}.`,
      ),
    );
  }
  return insideAfterSymlinks(scenes, target, outputPath);
}

async function insideAfterSymlinks(
  scenes: string,
  target: string,
  outputPath: string,
): Promise<void> {
  if (await isPathInside(scenes, target)) return;
  throw new WorkOrderPathError(
    `outputPath "${outputPath}" resolves through a symlink to a path outside ${scenes}.`,
  );
}

function isLexicallyInside(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return relativePath !== "" && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

async function realpathWithMissingTail(path: string): Promise<string> {
  let existing = path;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await realpath(existing);
      return missing.length === 0 ? real : resolve(real, ...missing.toReversed());
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      const parent = dirname(existing);
      if (parent === existing) return path;
      missing.push(basename(existing));
      existing = parent;
    }
  }
}
