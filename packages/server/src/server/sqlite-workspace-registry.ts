import type { Logger } from "pino";

import { DatabaseClosedError, type DaemonDatabase } from "./database/index.js";
import {
  existsLegacyWorkspaceRegistry,
  assertWorkspaceRegistryNotMigrated,
  loadWorkspaceRecords,
  retireLegacyWorkspaceRegistry,
  WorkspaceRegistryStorageError,
  workspaceRegistryFiles,
  type WorkspaceRegistryFiles,
} from "./workspace-registry-storage.js";
import {
  isStoredAlike,
  WorkspaceRegistryTable,
  type LegacyImport,
} from "./workspace-registry-table.js";
import {
  PersistedWorkspaceRecordSchema,
  type ArchivedWorkspaceQuery,
  type ArchivedWorkspaceRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceArchiveContext,
  type WorkspaceIdFilter,
  type WorkspaceLabelCommit,
  type WorkspaceLabelRegistry,
  type WorkspaceListMetadata,
  type WorkspaceMutation,
  type WorkspaceMutationContext,
  type WorkspaceRegistry,
} from "./workspace-registry.js";

export { workspaceRegistrySchema } from "./workspace-registry-table.js";

/**
 * The workspace registry in `paseo.db`. Only unarchived records are held in memory; archived ones
 * are read when asked for, so the cost of a change does not grow with the history.
 */
export class SqliteWorkspaceRegistry implements WorkspaceRegistry, WorkspaceLabelRegistry {
  private readonly table: WorkspaceRegistryTable;
  private readonly legacyFiles: WorkspaceRegistryFiles;
  private readonly logger: Logger;
  /** Unarchived records in registry order. Null until loaded. */
  private active: Map<string, PersistedWorkspaceRecord> | null = null;
  private loading: Promise<void> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private mutationsBlockedUntilRestart = false;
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

  /** `paseoHome` locates the JSON files imported on the first start with `paseo.db`. */
  constructor(options: { database: DaemonDatabase; paseoHome: string; logger: Logger }) {
    this.table = new WorkspaceRegistryTable(options.database);
    this.legacyFiles = workspaceRegistryFiles(options.paseoHome);
    this.logger = options.logger.child({ module: "workspace-registry", component: "workspaces" });
  }

  async initialize(): Promise<void> {
    if (this.active) return;
    // A failed load is retried by the next caller.
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    await this.loading;
  }

  async hasPersistedState(): Promise<boolean> {
    if (this.table.count() > 0 || this.table.readLegacyImport() !== null) return true;
    return existsLegacyWorkspaceRegistry(this.legacyFiles);
  }

  async listAll(): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readAll();
  }

  async listActive(): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return Array.from(this.requireActive().values());
  }

  async countAll(): Promise<number> {
    await this.initialize();
    return this.table.count();
  }

  async listArchived(query: ArchivedWorkspaceQuery): Promise<ArchivedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readArchived(query);
  }

  async listMetadataByIds(
    workspaceIds: readonly string[],
  ): Promise<Map<string, WorkspaceListMetadata>> {
    await this.initialize();
    const result = new Map<string, WorkspaceListMetadata>();
    if (workspaceIds.length === 0) return result;
    const active = this.requireActive();
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const workspaceId of workspaceIds) {
      if (seen.has(workspaceId)) continue;
      seen.add(workspaceId);
      const cached = active.get(workspaceId);
      if (cached) {
        result.set(workspaceId, {
          workspaceId: cached.workspaceId,
          projectId: cached.projectId,
          background: cached.background,
          archivedAt: cached.archivedAt,
        });
      } else {
        missing.push(workspaceId);
      }
    }
    if (missing.length > 0) {
      for (const [id, metadata] of this.table.readMetadataByIds(missing)) {
        result.set(id, metadata);
      }
    }
    return result;
  }

  async listWorkspaceIdsByFilter(filter: WorkspaceIdFilter): Promise<string[]> {
    await this.initialize();
    return this.table.readWorkspaceIdsByFilter(filter);
  }

  async listUntrusted(): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readUntrusted();
  }

  async listByDirectories(directories: readonly string[]): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readByDirectories(directories);
  }

  async listNearDirectories(
    directories: readonly string[],
    options?: { oldestPerPlace?: boolean },
  ): Promise<PersistedWorkspaceRecord[]> {
    await this.initialize();
    return this.table.readNearDirectories(directories, options);
  }

  peekNearDirectories(directories: readonly string[]): PersistedWorkspaceRecord[] | undefined {
    return this.peek(() => this.table.readNearDirectories(directories, { oldestPerPlace: true }));
  }

  /** A synchronous read, or undefined when there is no loaded database to answer it. */
  private peek<T>(read: () => T): T | undefined {
    if (!this.active) return undefined;
    try {
      return read();
    } catch (error) {
      if (error instanceof DatabaseClosedError) return undefined;
      throw error;
    }
  }

  async get(workspaceId: string): Promise<PersistedWorkspaceRecord | null> {
    await this.initialize();
    return this.read(workspaceId);
  }

  peekSync(workspaceId: string): PersistedWorkspaceRecord | null | undefined {
    return this.peek(() => this.read(workspaceId));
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

  async update(
    workspaceId: string,
    updater: (record: PersistedWorkspaceRecord) => PersistedWorkspaceRecord,
  ): Promise<PersistedWorkspaceRecord | null> {
    const updated = await this.mutate(() => {
      const existing = this.read(workspaceId);
      if (!existing) return null;
      // A copy: an updater may edit the record it is given, and the write may then fail.
      const record = PersistedWorkspaceRecordSchema.parse(updater(structuredClone(existing)));
      const changed = !isStoredAlike(existing, record);
      if (changed) this.writeRows([record]);
      return { record, changed };
    });
    if (!updated) return null;
    const { record, changed } = updated;
    if (record.archivedAt) {
      this.clearAllDeferredHolds(workspaceId);
    }
    if (!this.isBroadcastDeferred(workspaceId)) {
      if (changed) await this.notifyMutation({ kind: "upsert", workspaceId, workspace: record });
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
    return record;
  }

  async upsert(
    record: PersistedWorkspaceRecord,
    context?: WorkspaceMutationContext,
  ): Promise<void> {
    if (context?.publish === false) {
      const token = context.deferToken ?? Symbol("workspace-defer");
      this.acquireDeferredPublication(record.workspaceId, token);
      try {
        await this.persist(record);
      } catch (error) {
        this.releaseDeferredPublication(record.workspaceId, token);
        throw error;
      }
      return;
    }
    await this.persist(record);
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
    const workspace = await this.mutate(() => {
      const existing = this.read(workspaceId);
      if (!existing || existing.archivedAt) return null;
      const archived = PersistedWorkspaceRecordSchema.parse({
        ...existing,
        updatedAt: archivedAt,
        archivedAt,
        head: context?.head,
        ...(context?.autoArchivedChangeRequestUrl
          ? { autoArchivedChangeRequestUrl: context.autoArchivedChangeRequestUrl }
          : {}),
      });
      this.writeRows([archived]);
      return archived;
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

  async remove(
    workspaceId: string,
    canRemove?: (current: PersistedWorkspaceRecord) => boolean,
  ): Promise<void> {
    const workspace = await this.mutate(() => {
      const existing = this.read(workspaceId);
      if (!existing || (canRemove && !canRemove(existing))) return null;
      this.table.delete(workspaceId);
      this.requireActive().delete(workspaceId);
      return existing;
    });
    if (!workspace) return;
    this.clearAllDeferredHolds(workspaceId);
    try {
      await this.notifyMutation({ kind: "remove", workspaceId, workspace });
    } finally {
      this.resolveDeferredWaitersIfSettled(workspaceId);
    }
  }

  async commitWorkspaceLabelMutation<TResult>(
    input: WorkspaceLabelCommit<TResult>,
  ): Promise<TResult> {
    let changed: PersistedWorkspaceRecord[] = [];
    const result = await this.mutate(async () => {
      const staged = input.stage({
        get: (workspaceId) => this.read(workspaceId) ?? undefined,
        labeled: () => this.table.readLabeled(),
      });
      changed = staged.updates.flatMap(({ workspaceId, labels, updatedAt }) => {
        const current = this.read(workspaceId);
        if (!current) return [];
        return [PersistedWorkspaceRecordSchema.parse({ ...current, labels, updatedAt })];
      });
      if (changed.length === 0 && !staged.forcePersist) return staged.result;
      await input.beforeWorkspaceWrite();
      const show = changed.length > 0 ? this.writeUnshown(changed) : undefined;
      await input.afterWorkspaceWrite();
      show?.();
      input.afterCommit();
      return staged.result;
    });
    if (input.publish !== false) {
      await Promise.all(
        changed
          .filter((workspace) => !this.isBroadcastDeferred(workspace.workspaceId))
          .map((workspace) =>
            this.notifyMutation({ kind: "upsert", workspaceId: workspace.workspaceId, workspace }),
          ),
      );
    }
    return result;
  }

  blockAllMutationsUntilRestart(): void {
    this.mutationsBlockedUntilRestart = true;
  }

  private async load(): Promise<void> {
    const imported = this.table.readLegacyImport() ?? (await this.importLegacyRecords());
    await this.retireLegacyFiles(imported);
    this.active = byWorkspaceId(this.table.readActive());
  }

  // COMPAT(workspaceRegistryJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
  // upgrades from a daemon that kept workspaces in JSON.
  private async importLegacyRecords(): Promise<LegacyImport> {
    const { filePath } = this.legacyFiles;
    await assertWorkspaceRegistryNotMigrated(filePath);
    const legacy = await loadWorkspaceRecords({
      ...this.legacyFiles,
      schema: PersistedWorkspaceRecordSchema,
    });
    const records = legacy.found ? legacy.records : [];
    const marker: LegacyImport = { importedCount: records.length, legacyFiles: "pending" };
    try {
      this.table.importLegacy(records, marker);
    } catch (error) {
      throw new WorkspaceRegistryStorageError(filePath, "write_failed", { cause: error });
    }
    if (legacy.found) {
      this.logger.info(
        { records: records.length },
        "Imported the workspace registry into paseo.db",
      );
    }
    return marker;
  }

  // The database is authoritative from the import on, so a failure here only delays the cleanup.
  private async retireLegacyFiles(imported: LegacyImport): Promise<void> {
    try {
      await retireLegacyWorkspaceRegistry(this.legacyFiles, imported.legacyFiles);
      if (imported.legacyFiles === "retired") return;
      this.table.markLegacyImport({ ...imported, legacyFiles: "retired" });
    } catch (error) {
      this.logger.warn(
        { err: error },
        "Failed to retire the legacy workspace registry files; retrying on the next start",
      );
    }
  }

  private requireActive(): Map<string, PersistedWorkspaceRecord> {
    if (!this.active) throw new Error("Workspace registry is not initialized");
    return this.active;
  }

  private read(workspaceId: string): PersistedWorkspaceRecord | null {
    return this.requireActive().get(workspaceId) ?? this.table.get(workspaceId);
  }

  private async persist(record: PersistedWorkspaceRecord): Promise<void> {
    const parsed = PersistedWorkspaceRecordSchema.parse(record);
    await this.mutate(() => this.writeRows([parsed]));
  }

  private writeRows(records: readonly PersistedWorkspaceRecord[]): void {
    const active = this.requireActive();
    // A record coming back from the archive belongs at its old place in registry order.
    const restores = records.some(
      (record) =>
        !record.archivedAt && !active.has(record.workspaceId) && this.table.has(record.workspaceId),
    );
    this.table.write(records);
    if (restores) this.active = byWorkspaceId(this.table.readActive());
    else this.showActive(records);
  }

  /** Writes label changes that no read sees until the returned step runs. */
  private writeUnshown(records: readonly PersistedWorkspaceRecord[]): () => void {
    const show = this.table.writeUnshown(records);
    return () => {
      show();
      this.showActive(records);
    };
  }

  private showActive(records: readonly PersistedWorkspaceRecord[]): void {
    const active = this.requireActive();
    for (const record of records) {
      if (record.archivedAt) active.delete(record.workspaceId);
      else active.set(record.workspaceId, record);
    }
  }

  private async mutate<TResult>(run: () => TResult | Promise<TResult>): Promise<TResult> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      await this.initialize();
      if (this.mutationsBlockedUntilRestart) {
        throw new Error("Workspace registry mutations are blocked until daemon restart");
      }
      return await run();
    } finally {
      release();
    }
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

function byWorkspaceId(
  records: readonly PersistedWorkspaceRecord[],
): Map<string, PersistedWorkspaceRecord> {
  return new Map(records.map((record) => [record.workspaceId, record]));
}
