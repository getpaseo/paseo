import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { promises as fs } from "node:fs";

import type { Logger } from "pino";
import { z } from "zod";

import { writeJsonFileAtomic } from "./atomic-file.js";
import {
  existsWorkspaceRegistryOnDisk,
  loadWorkspaceRecords,
  readRegistryRecordsFile,
} from "./workspace-registry-storage.js";
import { applyRecordPatch } from "./record-patch.js";
import { areEquivalentPaths } from "../utils/path.js";
import {
  generateProjectId,
  type PersistedProjectKind,
  type PersistedWorkspaceKind,
} from "./workspace-registry-model.js";
import type { UntrustedWorkspaceSource } from "./workspace-automation-gate.js";
import type { DaemonCaller } from "./authorization/index.js";

const UntrustedWorkspaceSourceSchema = z.object({
  kind: z.literal("change_request"),
  forge: z.string(),
  number: z.number().int().positive(),
  headRepository: z.string(),
});

const PersistedProjectRecordSchema = z.object({
  projectId: z.string(),
  rootPath: z.string(),
  kind: z.enum(["git", "non_git"]),
  displayName: z.string(),
  // COMPAT(projectKey): added in v0.2.4 on 2026-07-28; remove optional after 2027-01-28.
  projectKey: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  // User-set override layered over the derived displayName. Reconciliation
  // never touches this. Null means "use the derived name". Added for #987.
  customName: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  // Identifies the project's stored custom icon; null means automatic.
  customIconRevision: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
});

const PersistedWorkspaceRecordSchema = z.object({
  parentWorkspaceId: z.string().optional(),
  workspaceId: z.string(),
  projectId: z.string().nullable(),
  cwd: z.string(),
  kind: z.enum(["local_checkout", "worktree", "directory"]),
  displayName: z.string(),
  // User-set title layered over the derived displayName. In Model B the title is
  // the workspace identity; branch/directory are backing metadata. Reconciliation
  // never touches this. Null means "use the derived displayName".
  title: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  // The worktree's git branch. Decoupled from displayName/title by construction:
  // displayName holds the human name (title), branch holds the git branch. Only
  // worktree workspaces carry a branch; directory/local_checkout leave it null.
  branch: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  head: z.string().optional(),
  // Exact checkout/worktree root backing cwd. This differs from cwd when the
  // selected project is a subdirectory inside a repository. Persist it so
  // archive and recovery do not need the directory to still exist in order to
  // recover placement.
  worktreeRoot: z.string().nullable().default(null),
  // Current base preserved across worktree deletion and restore. New branch-off
  // workspaces store the resolved ref (e.g. refs/remotes/upstream/main); legacy and
  // PR checkout records may contain a bare branch name. Null means no recorded base.
  baseBranch: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  isPaseoOwnedWorktree: z.boolean().default(false),
  isPaseoOwnedDirectory: z.boolean().default(false),
  mainRepoRoot: z.string().nullable().default(null),
  worktreeManagerPluginId: z.string().min(1).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  archivedAt: z.string().nullable(),
  // COMPAT(autoArchivedChangeRequestUrl): added in v0.2.6, remove optional parsing after 2027-01-31.
  // Records the merged change request whose automatic archive was consumed.
  autoArchivedChangeRequestUrl: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  pinnedAt: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  labels: z.array(z.string()).optional(),
  // Plugin-owned data. Paseo stores it and never reads a key.
  metadata: z.record(z.string(), z.custom<JsonValue>()).default({}),
  untrustedSource: UntrustedWorkspaceSourceSchema.optional(),
  // Public discovery visibility. Contents retain their ordinary lifecycle.
  background: z.boolean().optional().default(false),
});

export type PersistedProjectRecord = z.infer<typeof PersistedProjectRecordSchema>;
export type PersistedWorkspaceRecord = z.infer<typeof PersistedWorkspaceRecordSchema>;

const INVALID_RECORD = Symbol("invalid-record");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateNullableOptionalString(value: unknown): string | null | typeof INVALID_RECORD {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : INVALID_RECORD;
}

function validateMetadataRecord(value: unknown): Record<string, JsonValue> | typeof INVALID_RECORD {
  if (!isPlainRecord(value)) return INVALID_RECORD;
  const keys = Object.keys(value);
  const out: Record<string, JsonValue> = {};
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    if (key === "__proto__") return INVALID_RECORD;
    out[key] = value[key] as JsonValue;
  }
  return out;
}

function validateUntrustedSource(value: unknown): UntrustedWorkspaceSource | typeof INVALID_RECORD {
  if (!isPlainRecord(value)) return INVALID_RECORD;
  const { kind, forge, number, headRepository } = value;
  if (
    kind !== "change_request" ||
    typeof forge !== "string" ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    typeof headRepository !== "string"
  ) {
    return INVALID_RECORD;
  }
  return { kind, forge, number, headRepository };
}

function parsePersistedProjectRecordFast(
  value: unknown,
): PersistedProjectRecord | typeof INVALID_RECORD {
  if (!isPlainRecord(value)) return INVALID_RECORD;
  const { projectId, rootPath, kind, displayName, createdAt, updatedAt, archivedAt } = value;
  if (
    typeof projectId !== "string" ||
    typeof rootPath !== "string" ||
    (kind !== "git" && kind !== "non_git") ||
    typeof displayName !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    (archivedAt !== null && typeof archivedAt !== "string")
  ) {
    return INVALID_RECORD;
  }
  const projectKey = validateNullableOptionalString(value.projectKey);
  if (projectKey === INVALID_RECORD) return INVALID_RECORD;
  const customName = validateNullableOptionalString(value.customName);
  if (customName === INVALID_RECORD) return INVALID_RECORD;
  const customIconRevision = validateNullableOptionalString(value.customIconRevision);
  if (customIconRevision === INVALID_RECORD) return INVALID_RECORD;

  return {
    projectId,
    rootPath,
    kind,
    displayName,
    projectKey,
    customName,
    customIconRevision,
    createdAt,
    updatedAt,
    archivedAt,
  };
}

export function parsePersistedProjectRecord(value: unknown): PersistedProjectRecord {
  const parsed = parsePersistedProjectRecordFast(value);
  return parsed === INVALID_RECORD ? PersistedProjectRecordSchema.parse(value) : parsed;
}

function validateOptionalBooleanDefault(value: unknown): boolean | typeof INVALID_RECORD {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : INVALID_RECORD;
}

function validateStringArray(value: unknown): string[] | typeof INVALID_RECORD {
  if (!Array.isArray(value)) return INVALID_RECORD;
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (typeof entry !== "string") return INVALID_RECORD;
    out.push(entry);
  }
  return out;
}

function assignWorkspaceOptionalFields(
  out: PersistedWorkspaceRecord,
  value: Record<string, unknown>,
): boolean {
  const { parentWorkspaceId, head, worktreeManagerPluginId, labels, untrustedSource } = value;
  if (parentWorkspaceId !== undefined) {
    if (typeof parentWorkspaceId !== "string") return false;
    out.parentWorkspaceId = parentWorkspaceId;
  } else if ("parentWorkspaceId" in value) {
    out.parentWorkspaceId = undefined;
  }
  if (head !== undefined) {
    if (typeof head !== "string") return false;
    out.head = head;
  } else if ("head" in value) {
    out.head = undefined;
  }
  if (worktreeManagerPluginId !== undefined) {
    if (typeof worktreeManagerPluginId !== "string" || worktreeManagerPluginId.length === 0) {
      return false;
    }
    out.worktreeManagerPluginId = worktreeManagerPluginId;
  } else if ("worktreeManagerPluginId" in value) {
    out.worktreeManagerPluginId = undefined;
  }
  if (labels !== undefined) {
    const validatedLabels = validateStringArray(labels);
    if (validatedLabels === INVALID_RECORD) return false;
    out.labels = validatedLabels;
  } else if ("labels" in value) {
    out.labels = undefined;
  }
  if (untrustedSource !== undefined) {
    const validatedSource = validateUntrustedSource(untrustedSource);
    if (validatedSource === INVALID_RECORD) return false;
    out.untrustedSource = validatedSource;
  } else if ("untrustedSource" in value) {
    out.untrustedSource = undefined;
  }
  return true;
}

function isWorkspaceKind(value: unknown): value is PersistedWorkspaceKind {
  return value === "local_checkout" || value === "worktree" || value === "directory";
}

function parseWorkspaceNullableDefaults(value: Record<string, unknown>) {
  const title = validateNullableOptionalString(value.title);
  const branch = validateNullableOptionalString(value.branch);
  const worktreeRoot = validateNullableOptionalString(value.worktreeRoot);
  const baseBranch = validateNullableOptionalString(value.baseBranch);
  const mainRepoRoot = validateNullableOptionalString(value.mainRepoRoot);
  const autoArchivedChangeRequestUrl = validateNullableOptionalString(
    value.autoArchivedChangeRequestUrl,
  );
  const pinnedAt = validateNullableOptionalString(value.pinnedAt);
  if (
    title === INVALID_RECORD ||
    branch === INVALID_RECORD ||
    worktreeRoot === INVALID_RECORD ||
    baseBranch === INVALID_RECORD ||
    mainRepoRoot === INVALID_RECORD ||
    autoArchivedChangeRequestUrl === INVALID_RECORD ||
    pinnedAt === INVALID_RECORD
  ) {
    return INVALID_RECORD;
  }
  return {
    title,
    branch,
    worktreeRoot,
    baseBranch,
    mainRepoRoot,
    autoArchivedChangeRequestUrl,
    pinnedAt,
  };
}

function parsePersistedWorkspaceRecordFast(
  value: unknown,
): PersistedWorkspaceRecord | typeof INVALID_RECORD {
  if (!isPlainRecord(value)) return INVALID_RECORD;
  const { workspaceId, projectId, cwd, kind, displayName, createdAt, updatedAt, archivedAt } =
    value;
  if (
    typeof workspaceId !== "string" ||
    typeof projectId !== "string" ||
    typeof cwd !== "string" ||
    !isWorkspaceKind(kind) ||
    typeof displayName !== "string" ||
    typeof createdAt !== "string" ||
    typeof updatedAt !== "string" ||
    (archivedAt !== null && typeof archivedAt !== "string")
  ) {
    return INVALID_RECORD;
  }

  const nullableFields = parseWorkspaceNullableDefaults(value);
  const isPaseoOwnedWorktree = validateOptionalBooleanDefault(value.isPaseoOwnedWorktree);
  const background = validateOptionalBooleanDefault(value.background);
  const metadata = value.metadata === undefined ? {} : validateMetadataRecord(value.metadata);

  if (
    nullableFields === INVALID_RECORD ||
    isPaseoOwnedWorktree === INVALID_RECORD ||
    (value.isPaseoOwnedDirectory !== undefined &&
      typeof value.isPaseoOwnedDirectory !== "boolean") ||
    background === INVALID_RECORD ||
    metadata === INVALID_RECORD
  ) {
    return INVALID_RECORD;
  }

  const out: PersistedWorkspaceRecord = {
    workspaceId,
    projectId,
    cwd,
    kind,
    displayName,
    ...nullableFields,
    isPaseoOwnedWorktree,
    isPaseoOwnedDirectory: value.isPaseoOwnedDirectory === true,
    createdAt,
    updatedAt,
    archivedAt,
    metadata,
    background,
  };

  return assignWorkspaceOptionalFields(out, value) ? out : INVALID_RECORD;
}

export function parsePersistedWorkspaceRecord(value: unknown): PersistedWorkspaceRecord {
  const parsed = parsePersistedWorkspaceRecordFast(value);
  return parsed === INVALID_RECORD ? PersistedWorkspaceRecordSchema.parse(value) : parsed;
}
export type WorkspaceActivityRecord = Pick<
  PersistedWorkspaceRecord,
  "workspaceId" | "projectId" | "createdAt" | "updatedAt" | "background"
>;

export type WorkspaceObservationRecord = Pick<
  PersistedWorkspaceRecord,
  "workspaceId" | "projectId" | "cwd" | "kind" | "background"
> & { pinned: boolean; observationActivityMs: number };

export interface WorkspaceMutation {
  kind: "upsert" | "archive" | "remove";
  workspaceId: string;
  workspace: PersistedWorkspaceRecord | null;
  expectsInitialAgent?: boolean;
  caller?: DaemonCaller;
}

export interface WorkspaceMutationContext {
  expectsInitialAgent?: boolean;
  publish?: boolean;
  deferToken?: symbol;
}

export interface WorkspaceArchiveContext {
  autoArchivedChangeRequestUrl?: string;
  head?: string;
  caller?: DaemonCaller;
}

export interface ProjectMutation {
  kind: "upsert" | "archive" | "remove";
  projectId: string;
  project: PersistedProjectRecord | null;
}

export interface ProjectRegistry {
  initialize(): Promise<void>;
  existsOnDisk(): Promise<boolean>;
  list(): Promise<PersistedProjectRecord[]>;
  get(projectId: string): Promise<PersistedProjectRecord | null>;
  getOrCreateActiveByRoot(input: {
    rootPath: string;
    kind: PersistedProjectKind;
    displayName: string;
    projectKey?: string;
    timestamp: string;
  }): Promise<PersistedProjectRecord>;
  upsert(record: PersistedProjectRecord): Promise<void>;
  update(
    projectId: string,
    updater: (record: PersistedProjectRecord) => PersistedProjectRecord,
  ): Promise<PersistedProjectRecord | null>;
  archive(projectId: string, archivedAt: string): Promise<void>;
  remove(projectId: string): Promise<void>;
  /** Central lifecycle seam for daemon-global project observers. */
  subscribeToMutations?(listener: (mutation: ProjectMutation) => void | Promise<void>): () => void;
}

export interface WorkspaceRegistry {
  initialize(): Promise<void>;
  existsOnDisk(): Promise<boolean>;
  listAll(): Promise<PersistedWorkspaceRecord[]>;
  listActive(): Promise<PersistedWorkspaceRecord[]>;
  get(workspaceId: string): Promise<PersistedWorkspaceRecord | null>;
  peekSync?(workspaceId: string): PersistedWorkspaceRecord | null | undefined;
  update(
    workspaceId: string,
    updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord | null>;
  upsert(record: PersistedWorkspaceRecord, context?: WorkspaceMutationContext): Promise<void>;
  /**
   * Hold `workspace_update` broadcasts for an already-active workspace until `publishUpsert`
   * releases `token`, without hiding the workspace from `WorkspaceDirectory` reads.
   */
  deferBroadcast?(workspaceId: string, token: symbol): void;
  /** Broadcast a previously persisted workspace upsert after dependent state finishes restoring. */
  publishUpsert?(
    record: PersistedWorkspaceRecord,
    context?: Omit<WorkspaceMutationContext, "publish">,
  ): Promise<void>;
  /** True while an unarchive persisted the workspace record with `publish: false` and has not published yet. */
  isPublicationDeferred?(workspaceId: string): boolean;
  /** True while `workspace_update` broadcasts are held (either deferred publication or deferred broadcast). */
  isBroadcastDeferred?(workspaceId: string): boolean;
  /**
   * Resolves once any in-flight deferred or settling publication for `workspaceId` completes.
   * Returns true if this call waited on an active publication barrier.
   */
  waitForDeferredPublication?(workspaceId: string): Promise<boolean>;
  archive(
    workspaceId: string,
    archivedAt: string,
    context?: WorkspaceArchiveContext,
  ): Promise<boolean>;
  remove(workspaceId: string): Promise<void>;
  /** Central lifecycle seam for daemon-global workspace observers. */
  subscribeToMutations?(
    listener: (mutation: WorkspaceMutation) => void | Promise<void>,
  ): () => void;
  /** Runs while a deferred workspace unarchive is still hidden so sessions can flush dependent agent updates first. */
  subscribeBeforePublish?(listener: (workspaceId: string) => void | Promise<void>): () => void;
}

type RegistryRecord = PersistedProjectRecord | PersistedWorkspaceRecord;

class FileBackedRegistry<TRecord extends RegistryRecord> {
  protected readonly filePath: string;
  protected readonly logger: Logger;
  private readonly schema: z.ZodType<TRecord, unknown>;
  private readonly parseRecord: (value: unknown) => TRecord;
  private readonly getId: (record: TRecord) => string;
  private readonly activeIds = new Set<string>();
  private loaded = false;
  private loading: Promise<void> | null = null;
  private readonly cache = new Map<string, TRecord>();
  private mutationQueue: Promise<void> = Promise.resolve();
  private mutationsBlockedUntilRestart = false;
  protected readonly writeRecords: (filePath: string, records: readonly TRecord[]) => Promise<void>;

  constructor(options: {
    filePath: string;
    logger: Logger;
    schema: z.ZodType<TRecord, unknown>;
    parseRecord?: (value: unknown) => TRecord;
    getId: (record: TRecord) => string;
    component: string;
    writeRecords?: (filePath: string, records: readonly TRecord[]) => Promise<void>;
  }) {
    this.filePath = options.filePath;
    this.schema = options.schema;
    this.parseRecord = options.parseRecord ?? ((value) => this.schema.parse(value));
    this.getId = options.getId;
    this.logger = options.logger.child({
      module: "workspace-registry",
      component: options.component,
    });
    this.writeRecords = options.writeRecords ?? writeJsonFileAtomic;
  }

  async initialize(): Promise<void> {
    await this.load();
  }

  async existsOnDisk(): Promise<boolean> {
    try {
      await fs.access(this.filePath);
      return true;
    } catch {
      return false;
    }
  }

  async listAll(): Promise<TRecord[]> {
    await this.load();
    return Array.from(this.cache.values());
  }

  async listActive(): Promise<TRecord[]> {
    await this.load();
    return Array.from(this.activeIds, (id) => this.cache.get(id)!);
  }

  async get(id: string): Promise<TRecord | null> {
    await this.load();
    return this.cache.get(id) ?? null;
  }

  peekSync(id: string): TRecord | null | undefined {
    return this.loaded ? (this.cache.get(id) ?? null) : undefined;
  }

  async upsert(record: TRecord): Promise<void> {
    const parsed = this.parseRecord(record);
    await this.mutateCache((records) => {
      records.set(this.getId(parsed), parsed);
      return undefined;
    });
  }

  async update(id: string, updater: (record: TRecord) => TRecord): Promise<TRecord | null> {
    return this.mutateCache((records) => {
      const existing = records.get(id);
      if (!existing) return null;
      const next = this.parseRecord(updater(existing));
      records.set(id, next);
      return next;
    });
  }

  protected async archiveIfActive(id: string, archivedAt: string): Promise<TRecord | null> {
    return this.mutateCache((records) => {
      const existing = records.get(id);
      if (!existing || existing.archivedAt) return null;
      const next = this.parseRecord({ ...existing, updatedAt: archivedAt, archivedAt });
      records.set(id, next);
      return next;
    });
  }

  async remove(id: string): Promise<void> {
    await this.removeIfPresent(id);
  }

  protected async removeIfPresent(id: string): Promise<TRecord | null> {
    return this.mutateCache((records) => {
      const existing = records.get(id);
      if (!existing) return null;
      records.delete(id);
      return existing;
    });
  }

  /**
   * The records on disk when the registry first loads. A missing file loads empty, but any
   * other read, parse, or schema failure throws instead of loading empty, because the next
   * write would replace what is on disk. A subclass whose file needs different handling
   * (e.g. the legacy workspace migration) overrides this.
   */
  protected async readStoredRecords(): Promise<TRecord[]> {
    const stored = await readRegistryRecordsFile(this.filePath, this.schema);
    return stored.found ? stored.records : [];
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    // A failed load is retried by the next caller.
    this.loading ??= this.loadFromDisk().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  private async loadFromDisk(): Promise<void> {
    const records = await this.readStoredRecords();
    this.cache.clear();
    for (const record of records) {
      this.cache.set(this.getId(record), record);
    }
    this.rebuildActiveIndex();
    this.loaded = true;
  }

  protected async mutateMany(
    updater: (records: ReadonlyMap<string, TRecord>) => readonly TRecord[],
  ): Promise<TRecord[]> {
    return this.mutateCache((records) => {
      const changed = updater(records);
      if (changed.length === 0) return [];
      const parsed = changed.map((record) => this.parseRecord(record));
      for (const record of parsed) records.set(this.getId(record), record);
      return parsed;
    });
  }

  protected async mutateCache<TResult>(
    updater: (records: Map<string, TRecord>) => TResult,
    hooks?: {
      forcePersist?: (result: TResult) => boolean;
      beforeWrite?: (records: readonly TRecord[]) => Promise<void>;
      afterWrite?: () => Promise<void>;
      afterCommit?: () => void;
    },
  ): Promise<TResult> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.load();
      if (this.mutationsBlockedUntilRestart) {
        throw new Error("Workspace registry mutations are blocked until daemon restart");
      }
      const staged = new Map(this.cache);
      const result = updater(staged);
      const recordsChanged = !mapsEqual(this.cache, staged);
      if (!recordsChanged && !hooks?.forcePersist?.(result)) return result;
      const records = Array.from(staged.values());
      await hooks?.beforeWrite?.(records);
      if (recordsChanged) await this.writeRecords(this.filePath, records);
      await hooks?.afterWrite?.();
      if (recordsChanged) {
        this.cache.clear();
        for (const [id, record] of staged) this.cache.set(id, record);
      }
      this.rebuildActiveIndex();
      hooks?.afterCommit?.();
      return result;
    } finally {
      release();
    }
  }

  private rebuildActiveIndex(): void {
    this.activeIds.clear();
    for (const [id, record] of this.cache) if (!record.archivedAt) this.activeIds.add(id);
  }

  protected freezeMutationsUntilRestart(): void {
    this.mutationsBlockedUntilRestart = true;
  }
}

function mapsEqual<TKey, TValue>(left: Map<TKey, TValue>, right: Map<TKey, TValue>): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

export class FileBackedProjectRegistry
  extends FileBackedRegistry<PersistedProjectRecord>
  implements ProjectRegistry
{
  async list(): Promise<PersistedProjectRecord[]> {
    return this.listAll();
  }

  private allocationQueue: Promise<void> = Promise.resolve();
  private readonly projectIdFactory: () => string;
  private readonly mutationListeners = new Set<
    (mutation: {
      kind: "upsert" | "archive" | "remove";
      projectId: string;
      project: PersistedProjectRecord | null;
    }) => void | Promise<void>
  >();

  constructor(
    filePath: string,
    logger: Logger,
    options?: {
      projectIdFactory?: () => string;
      writeRecords?: (
        filePath: string,
        records: readonly PersistedProjectRecord[],
      ) => Promise<void>;
    },
  ) {
    super({
      filePath,
      logger,
      schema: PersistedProjectRecordSchema,
      parseRecord: parsePersistedProjectRecord,
      getId: (record) => record.projectId,
      component: "projects",
      writeRecords: options?.writeRecords,
    });
    this.projectIdFactory = options?.projectIdFactory ?? generateProjectId;
  }

  async getOrCreateActiveByRoot(input: {
    rootPath: string;
    kind: PersistedProjectKind;
    displayName: string;
    projectKey?: string;
    timestamp: string;
  }): Promise<PersistedProjectRecord> {
    const previous = this.allocationQueue;
    let release!: () => void;
    this.allocationQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      const active = (await this.list())
        .filter(
          (project) => !project.archivedAt && areEquivalentPaths(project.rootPath, input.rootPath),
        )
        .sort(
          (left, right) =>
            Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
            left.projectId.localeCompare(right.projectId),
        )[0];
      if (active) {
        if (active.kind === input.kind && active.projectKey === (input.projectKey ?? null))
          return active;
        const refreshed = {
          ...active,
          kind: input.kind,
          projectKey: input.projectKey ?? null,
          updatedAt: input.timestamp,
        };
        await this.upsert(refreshed);
        return refreshed;
      }

      for (;;) {
        const projectId = this.projectIdFactory();
        if (await this.get(projectId)) continue;
        const record = createPersistedProjectRecord({
          projectId,
          rootPath: input.rootPath,
          kind: input.kind,
          displayName: input.displayName,
          projectKey: input.projectKey ?? null,
          createdAt: input.timestamp,
          updatedAt: input.timestamp,
        });
        await this.upsert(record);
        return record;
      }
    } finally {
      release();
    }
  }

  subscribeToMutations(
    listener: (mutation: {
      kind: "upsert" | "archive" | "remove";
      projectId: string;
      project: PersistedProjectRecord | null;
    }) => void | Promise<void>,
  ): () => void {
    this.mutationListeners.add(listener);
    return () => this.mutationListeners.delete(listener);
  }

  override async upsert(record: PersistedProjectRecord): Promise<void> {
    await super.upsert(record);
    await this.notifyMutation({ kind: "upsert", projectId: record.projectId, project: record });
  }

  override async update(
    projectId: string,
    updater: (record: PersistedProjectRecord) => PersistedProjectRecord,
  ): Promise<PersistedProjectRecord | null> {
    const project = await super.update(projectId, updater);
    if (!project) return null;
    await this.notifyMutation({ kind: "upsert", projectId, project });
    return project;
  }

  async archive(projectId: string, archivedAt: string): Promise<void> {
    const project = await this.archiveIfActive(projectId, archivedAt);
    if (!project) return;
    await this.notifyMutation({ kind: "archive", projectId, project });
  }

  override async remove(projectId: string): Promise<void> {
    const project = await this.removeIfPresent(projectId);
    if (!project) return;
    await this.notifyMutation({ kind: "remove", projectId, project: null });
  }

  private async notifyMutation(mutation: {
    kind: "upsert" | "archive" | "remove";
    projectId: string;
    project: PersistedProjectRecord | null;
  }): Promise<void> {
    await Promise.all([...this.mutationListeners].map((listener) => listener(mutation)));
  }
}

export class FileBackedWorkspaceRegistry
  extends FileBackedRegistry<PersistedWorkspaceRecord>
  implements WorkspaceRegistry
{
  private readonly mutationListeners = new Set<
    (mutation: WorkspaceMutation) => void | Promise<void>
  >();
  private readonly beforePublishListeners = new Set<
    (workspaceId: string) => void | Promise<void>
  >();
  private readonly deferredPublications = new Map<string, Set<symbol>>();
  private readonly deferredBroadcasts = new Map<string, Set<symbol>>();
  private readonly settlingPublicationCounts = new Map<string, number>();
  private readonly deferredWaiters = new Map<string, Set<() => void>>();

  private readonly legacyFilePath: string | null;

  /**
   * `filePath` is `workspaces.v2.json`. `legacyFilePath` is the `workspaces.json` it replaces,
   * read once on the first start after an upgrade. See `workspace-registry-storage.ts`.
   */
  constructor(
    filePath: string,
    logger: Logger,
    options?: {
      legacyFilePath?: string;
      writeRecords?: (
        filePath: string,
        records: readonly PersistedWorkspaceRecord[],
      ) => Promise<void>;
    },
  ) {
    super({
      filePath,
      logger,
      schema: PersistedWorkspaceRecordSchema,
      parseRecord: parsePersistedWorkspaceRecord,
      getId: (record) => record.workspaceId,
      component: "workspaces",
      writeRecords: options?.writeRecords,
    });
    this.legacyFilePath = options?.legacyFilePath ?? null;
  }

  override existsOnDisk(): Promise<boolean> {
    return existsWorkspaceRegistryOnDisk({
      filePath: this.filePath,
      legacyFilePath: this.legacyFilePath,
    });
  }

  protected override readStoredRecords(): Promise<PersistedWorkspaceRecord[]> {
    return loadWorkspaceRecords({
      filePath: this.filePath,
      legacyFilePath: this.legacyFilePath,
      schema: PersistedWorkspaceRecordSchema,
      writeRecords: this.writeRecords,
      logger: this.logger,
    });
  }

  subscribeToMutations(
    listener: (mutation: WorkspaceMutation) => void | Promise<void>,
  ): () => void {
    this.mutationListeners.add(listener);
    return () => this.mutationListeners.delete(listener);
  }

  subscribeBeforePublish(listener: (workspaceId: string) => void | Promise<void>): () => void {
    this.beforePublishListeners.add(listener);
    return () => this.beforePublishListeners.delete(listener);
  }

  deferBroadcast(workspaceId: string, token: symbol): void {
    let tokens = this.deferredBroadcasts.get(workspaceId);
    if (!tokens) {
      tokens = new Set();
      this.deferredBroadcasts.set(workspaceId, tokens);
    }
    tokens.add(token);
  }

  private acquireDeferredPublication(workspaceId: string, token: symbol): void {
    let tokens = this.deferredPublications.get(workspaceId);
    if (!tokens) {
      tokens = new Set();
      this.deferredPublications.set(workspaceId, tokens);
    }
    tokens.add(token);
  }

  private hasDeferredToken(workspaceId: string, token?: symbol): boolean {
    const pubTokens = this.deferredPublications.get(workspaceId);
    if (pubTokens && pubTokens.size > 0 && (!token || pubTokens.has(token))) return true;
    const broadcastTokens = this.deferredBroadcasts.get(workspaceId);
    if (broadcastTokens && broadcastTokens.size > 0 && (!token || broadcastTokens.has(token))) {
      return true;
    }
    return false;
  }

  private clearAllDeferredHolds(workspaceId: string): void {
    this.deferredPublications.delete(workspaceId);
    this.deferredBroadcasts.delete(workspaceId);
  }

  private resolveDeferredWaitersIfSettled(workspaceId: string): void {
    if (
      this.isBroadcastDeferred(workspaceId) ||
      (this.settlingPublicationCounts.get(workspaceId) ?? 0) > 0
    ) {
      return;
    }
    const waiters = this.deferredWaiters.get(workspaceId);
    if (!waiters) return;
    this.deferredWaiters.delete(workspaceId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private releaseDeferredPublication(
    workspaceId: string,
    token?: symbol,
    options?: { resolveWaiters?: boolean },
  ): void {
    const releaseFrom = (store: Map<string, Set<symbol>>): boolean => {
      const tokens = store.get(workspaceId);
      if (!tokens) return false;
      if (token) {
        if (!tokens.delete(token)) return false;
      } else {
        const first = tokens.values().next().value;
        if (!first) return false;
        tokens.delete(first);
      }
      if (tokens.size === 0) {
        store.delete(workspaceId);
      }
      return true;
    };
    if (!releaseFrom(this.deferredPublications)) {
      releaseFrom(this.deferredBroadcasts);
    }
    if (options?.resolveWaiters !== false) {
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
  }

  override async update(
    workspaceId: string,
    updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord | null> {
    const workspace = await super.update(workspaceId, updater);
    if (!workspace) return null;
    if (workspace.archivedAt) {
      this.clearAllDeferredHolds(workspaceId);
    }
    if (!this.isBroadcastDeferred(workspaceId)) {
      await this.notifyMutation({ kind: "upsert", workspaceId, workspace });
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
    return workspace;
  }

  override async upsert(
    record: PersistedWorkspaceRecord,
    context?: WorkspaceMutationContext,
  ): Promise<void> {
    if (context?.publish === false) {
      const token = context.deferToken ?? Symbol("workspace-defer");
      this.acquireDeferredPublication(record.workspaceId, token);
      try {
        await super.upsert(record);
      } catch (error) {
        this.releaseDeferredPublication(record.workspaceId, token);
        throw error;
      }
      return;
    }
    await super.upsert(record);
    if (record.archivedAt) {
      this.clearAllDeferredHolds(record.workspaceId);
    }
    if (this.isBroadcastDeferred(record.workspaceId)) {
      return;
    }
    try {
      await this.notifyMutation({
        kind: "upsert",
        workspaceId: record.workspaceId,
        workspace: record,
        ...(context?.expectsInitialAgent ? { expectsInitialAgent: true } : {}),
      });
    } finally {
      this.resolveDeferredWaitersIfSettled(record.workspaceId);
    }
  }

  async publishUpsert(
    record: PersistedWorkspaceRecord,
    context?: Omit<WorkspaceMutationContext, "publish">,
  ): Promise<void> {
    const token = context?.deferToken;
    if (!this.hasDeferredToken(record.workspaceId, token)) {
      return;
    }
    const workspaceId = record.workspaceId;
    this.settlingPublicationCounts.set(
      workspaceId,
      (this.settlingPublicationCounts.get(workspaceId) ?? 0) + 1,
    );
    // Keep the workspace deferred until every session finishes flushing dependent agent
    // updates, so no per-agent workspace update can race ahead of remaining agents.
    try {
      let stillOwnedAfterHook = false;
      try {
        await this.notifyBeforePublish(workspaceId);
        stillOwnedAfterHook = this.hasDeferredToken(workspaceId, token);
      } finally {
        if (this.hasDeferredToken(workspaceId, token)) {
          this.releaseDeferredPublication(workspaceId, token, { resolveWaiters: false });
        }
      }
      if (!stillOwnedAfterHook || this.isBroadcastDeferred(workspaceId)) {
        return;
      }
      const current = await this.get(workspaceId);
      if (!current || current.archivedAt) {
        return;
      }
      await this.notifyMutation({
        kind: "upsert",
        workspaceId: current.workspaceId,
        workspace: current,
        ...(context?.expectsInitialAgent ? { expectsInitialAgent: true } : {}),
      });
    } finally {
      const remaining = (this.settlingPublicationCounts.get(workspaceId) ?? 1) - 1;
      if (remaining <= 0) {
        this.settlingPublicationCounts.delete(workspaceId);
      } else {
        this.settlingPublicationCounts.set(workspaceId, remaining);
      }
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
  }

  isPublicationDeferred(workspaceId: string): boolean {
    return (this.deferredPublications.get(workspaceId)?.size ?? 0) > 0;
  }

  isBroadcastDeferred(workspaceId: string): boolean {
    return (
      this.isPublicationDeferred(workspaceId) ||
      (this.deferredBroadcasts.get(workspaceId)?.size ?? 0) > 0
    );
  }

  async waitForDeferredPublication(workspaceId: string): Promise<boolean> {
    let waited = false;
    while (
      this.isBroadcastDeferred(workspaceId) ||
      (this.settlingPublicationCounts.get(workspaceId) ?? 0) > 0
    ) {
      waited = true;
      await new Promise<void>((resolve) => {
        let waiters = this.deferredWaiters.get(workspaceId);
        if (!waiters) {
          waiters = new Set();
          this.deferredWaiters.set(workspaceId, waiters);
        }
        waiters.add(resolve);
      });
    }
    return waited;
  }

  async archive(
    workspaceId: string,
    archivedAt: string,
    context?: WorkspaceArchiveContext,
  ): Promise<boolean> {
    const [workspace] = await this.mutateMany((records) => {
      const existing = records.get(workspaceId);
      if (!existing || existing.archivedAt) return [];
      return [
        {
          ...existing,
          updatedAt: archivedAt,
          archivedAt,
          head: context?.head,
          ...(context?.autoArchivedChangeRequestUrl
            ? { autoArchivedChangeRequestUrl: context.autoArchivedChangeRequestUrl }
            : {}),
        },
      ];
    });
    if (!workspace) return false;
    this.clearAllDeferredHolds(workspaceId);
    try {
      await this.notifyMutation({
        kind: "archive",
        workspaceId,
        workspace,
        ...(context?.caller ? { caller: context.caller } : {}),
      });
    } finally {
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
    return true;
  }

  override async remove(workspaceId: string): Promise<void> {
    const workspace = await this.removeIfPresent(workspaceId);
    if (!workspace) return;
    this.clearAllDeferredHolds(workspaceId);
    try {
      await this.notifyMutation({ kind: "remove", workspaceId, workspace });
    } finally {
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
  }

  async commitWorkspaceLabelMutation<TResult>(input: {
    stage: (records: ReadonlyMap<string, PersistedWorkspaceRecord>) => {
      updates: readonly PersistedWorkspaceRecord[];
      result: TResult;
      forcePersist: boolean;
    };
    beforeWorkspaceWrite: (records: readonly PersistedWorkspaceRecord[]) => Promise<void>;
    afterWorkspaceWrite: () => Promise<void>;
    afterCommit: () => void;
    publish?: boolean;
  }): Promise<TResult> {
    let changed: PersistedWorkspaceRecord[] = [];
    const committed = await this.mutateCache(
      (records) => {
        const staged = input.stage(records);
        changed = staged.updates.map((record) => parsePersistedWorkspaceRecord(record));
        for (const record of changed) records.set(record.workspaceId, record);
        return { result: staged.result, forcePersist: staged.forcePersist };
      },
      {
        forcePersist: (output) => output.forcePersist,
        beforeWrite: input.beforeWorkspaceWrite,
        afterWrite: input.afterWorkspaceWrite,
        afterCommit: input.afterCommit,
      },
    );
    if (input.publish !== false) {
      await Promise.all(
        changed
          .filter((workspace) => !this.isBroadcastDeferred(workspace.workspaceId))
          .map((workspace) =>
            this.notifyMutation({ kind: "upsert", workspaceId: workspace.workspaceId, workspace }),
          ),
      );
    }
    return committed.result;
  }

  blockAllMutationsUntilRestart(): void {
    this.freezeMutationsUntilRestart();
  }

  private async notifyBeforePublish(workspaceId: string): Promise<void> {
    await Promise.all(
      [...this.beforePublishListeners].map(async (listener) => {
        try {
          await listener(workspaceId);
        } catch (error) {
          this.logger.error(
            { err: error, workspaceId },
            "Workspace before-publish listener failed",
          );
        }
      }),
    );
  }

  private async notifyMutation(mutation: WorkspaceMutation): Promise<void> {
    await Promise.all(
      [...this.mutationListeners].map(async (listener) => {
        try {
          await listener(mutation);
        } catch (error) {
          // Publication happens after the registry commit and cannot make durable state fail.
          this.logger.error({ err: error, mutation }, "Workspace mutation listener failed");
        }
      }),
    );
  }
}

export function createPersistedProjectRecord(input: {
  projectId: string;
  rootPath: string;
  kind: PersistedProjectKind;
  displayName: string;
  customName?: string | null;
  projectKey?: string | null;
  customIconRevision?: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
}): PersistedProjectRecord {
  return parsePersistedProjectRecord({
    ...input,
    customName: input.customName ?? null,
    projectKey: input.projectKey ?? null,
    customIconRevision: input.customIconRevision ?? null,
    archivedAt: input.archivedAt ?? null,
  });
}

export function resolveProjectDisplayName(record: PersistedProjectRecord): string {
  return record.customName ?? record.displayName;
}

export function createPersistedWorkspaceRecord(input: {
  parentWorkspaceId?: string;
  workspaceId: string;
  projectId: string | null;
  cwd: string;
  kind: PersistedWorkspaceKind;
  displayName: string;
  title?: string | null;
  branch?: string | null;
  worktreeRoot?: string | null;
  baseBranch?: string | null;
  isPaseoOwnedWorktree?: boolean;
  isPaseoOwnedDirectory?: boolean;
  mainRepoRoot?: string | null;
  worktreeManagerPluginId?: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  autoArchivedChangeRequestUrl?: string | null;
  pinnedAt?: string | null;
  labels?: string[];
  metadata?: Record<string, JsonValue>;
  untrustedSource?: UntrustedWorkspaceSource;
  background?: boolean;
}): PersistedWorkspaceRecord {
  const { background, worktreeManagerPluginId, ...rest } = input;
  return parsePersistedWorkspaceRecord({
    ...rest,
    background: background ?? false,
    title: input.title ?? null,
    branch: input.branch ?? null,
    worktreeRoot: input.worktreeRoot ?? null,
    baseBranch: input.baseBranch ?? null,
    isPaseoOwnedWorktree: input.isPaseoOwnedWorktree ?? false,
    isPaseoOwnedDirectory: input.isPaseoOwnedDirectory ?? false,
    mainRepoRoot: input.mainRepoRoot ?? null,
    ...(worktreeManagerPluginId ? { worktreeManagerPluginId } : {}),
    archivedAt: input.archivedAt ?? null,
    autoArchivedChangeRequestUrl: input.autoArchivedChangeRequestUrl ?? null,
    pinnedAt: input.pinnedAt ?? null,
    ...(input.metadata !== undefined
      ? { metadata: applyRecordPatch<JsonValue>({}, input.metadata) }
      : {}),
  });
}

// The single workspace-name rule: the title always wins; otherwise fall back to
// the freshest available derived display name (a live branch snapshot when the
// caller has one, the persisted displayName otherwise).
export function resolveWorkspaceName(input: {
  title: string | null;
  derivedDisplayName: string;
}): string {
  return input.title ?? input.derivedDisplayName;
}

export function resolveWorkspaceDisplayName(record: PersistedWorkspaceRecord): string {
  return resolveWorkspaceName({ title: record.title, derivedDisplayName: record.displayName });
}
