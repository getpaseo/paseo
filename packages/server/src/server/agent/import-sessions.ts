import type { z } from "zod";
import type { Logger } from "pino";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import type {
  AgentManager,
  ManagedAgent,
  ManagedImportableProviderSession,
} from "./agent-manager.js";
import {
  providerSessionHandles,
  type AgentStorage,
  type StoredAgentRecord,
} from "./agent-storage.js";
import type { AgentProvider } from "./agent-sdk-types.js";
import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import { unarchiveAgentState } from "./agent-prompt.js";
import { toRecentProviderSessionDescriptorPayload } from "./agent-projections.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import type {
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "../workspace-registry.js";
import type {
  FetchRecentProviderSessionsRequestMessage,
  ImportAgentRequestMessageSchema,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createRealpathAwarePathMatcher } from "../../utils/path.js";

type ImportAgentRequestMessage = z.infer<typeof ImportAgentRequestMessageSchema>;

const METADATA_GENERATION_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";
const IMPORT_SESSION_SEARCH_SCAN_LIMIT = 500;

type SessionStores = Partial<Pick<AgentManager, "getSessionStoreProviders">>;

// A stable representative lets all aliases use the same handle key without
// multiplying the listing window by the number of configured profiles.
function sessionStoreId(manager: SessionStores, provider: AgentProvider): AgentProvider {
  return manager.getSessionStoreProviders?.(provider)?.[0] ?? provider;
}

export type ImportSessionAgentManager = AgentLoaderManager &
  Partial<Pick<AgentManager, "recoverOrphanForImport" | "listAgents">> &
  SessionStores &
  Pick<
    AgentManager,
    | "archiveSnapshot"
    | "closeAgent"
    | "describeTimeline"
    | "hasStoredHistory"
    | "importProviderSession"
    | "notifyAgentState"
    | "reconcileProviderHistory"
    | "unarchiveSnapshot"
  >;

const providerSessionImportMutations = new WeakMap<
  ImportSessionAgentManager,
  Map<string, Promise<unknown>>
>();

export interface NormalizedImportAgentRequest {
  provider: AgentProvider;
  providerHandleId: string;
  cwd?: string;
  workspaceId?: string;
  newWorkspace?: boolean;
  labels?: Record<string, string>;
  requestId: string;
}

export class ImportSessionsRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImportSessionsRequestError";
  }
}

interface ImportRecovery {
  hasHistory: (id: string) => Promise<boolean>;
  workspaces: Pick<WorkspaceRegistry, "listActive" | "get">;
  projects: Pick<ProjectRegistry, "get">;
  storage: Pick<AgentStorage, "listActive" | "listByProviderSession">;
}

function eligibleOwner(record: StoredAgentRecord, cwd: string, provider: string, handle: string) {
  const current = record.persistence;
  return (
    provider === "codex" &&
    record.provider === provider &&
    current?.provider === provider &&
    current.sessionId === handle &&
    (!current.nativeHandle || current.nativeHandle === handle) &&
    !record.archivedAt &&
    !record.internal &&
    !record.background &&
    !record.owner &&
    !record.previousSessions?.length &&
    !record.resumeOnStartup &&
    ["closed", "idle", "error"].includes(record.lastStatus) &&
    !record.archivedQueueIds?.length &&
    !Object.hasOwn(record.labels, PARENT_AGENT_ID_LABEL) &&
    (cwd === record.cwd || createRealpathAwarePathMatcher(cwd)(record.cwd))
  );
}

// Both active sets are memory-backed. Do not read the entire workspace archive on each search.
async function orphanCandidates(
  recovery: ImportRecovery,
  manager: ListImportableProviderSessionsInput["agentManager"],
) {
  const active = new Set((await recovery.workspaces.listActive()).map((w) => w.workspaceId));
  const candidates = new Map<string, StoredAgentRecord>();
  for (const record of await recovery.storage.listActive()) {
    if (
      record.provider === "codex" &&
      record.persistence &&
      record.workspaceId &&
      !active.has(record.workspaceId)
    ) {
      candidates.set(record.persistence.sessionId, record);
    }
  }
  if (candidates.size) {
    const store = sessionStoreId(manager, "codex");
    for (const agent of manager.listAgents({ includeInternal: true })) {
      if (!agent.persistence || sessionStoreId(manager, agent.provider) !== store) continue;
      for (const { handle } of providerSessionHandles(agent.persistence)) candidates.delete(handle);
    }
  }
  return candidates;
}

async function uniqueOrphan(
  recovery: ImportRecovery,
  manager: SessionStores,
  record: StoredAgentRecord,
  session: Pick<ManagedImportableProviderSession, "provider" | "providerHandleId" | "cwd">,
) {
  const { cwd, provider, providerHandleId: handle } = session;
  if (
    !record.workspaceId ||
    !eligibleOwner(record, cwd, provider, handle) ||
    !(await recovery.hasHistory(record.id))
  )
    return false;
  const source = await recovery.workspaces.get(record.workspaceId);
  if (
    !source?.archivedAt ||
    source.background ||
    source.kind !== "directory" ||
    !source.projectId ||
    (cwd !== source.cwd && !createRealpathAwarePathMatcher(cwd)(source.cwd)) ||
    (await recovery.projects.get(source.projectId))
  )
    return false;
  const owners = await recovery.storage.listByProviderSession(
    manager.getSessionStoreProviders?.(provider) ?? [provider],
    handle,
    { includePreviousSessions: true },
  );
  return owners.length === 1 && owners[0].id === record.id;
}

export interface ListImportableProviderSessionsInput {
  recovery?: ImportRecovery;
  request: FetchRecentProviderSessionsRequestMessage;
  agentManager: SessionStores & Pick<AgentManager, "listAgents" | "listImportableSessions">;
  agentStorage: Pick<AgentStorage, "readImportHoldings">;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "getProviderLabel">;
  /** Optional session-scope predicate applied before sorting and pagination. */
  allowsCwd?: (cwd: string) => boolean;
}

export interface ListImportableProviderSessionsResult {
  entries: RecentProviderSessionDescriptorPayload[];
  filteredAlreadyImportedCount: number;
  providerErrors: Array<{ provider: string; message: string }>;
}

export interface ImportProviderSessionInput {
  recovery?: ImportRecovery;
  request: NormalizedImportAgentRequest;
  workspaceProvisioning: Pick<WorkspaceProvisioningService, "runInImportWorkspace">;
  agentManager: ImportSessionAgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}

export interface ImportProviderSessionResult {
  snapshot: ManagedAgent;
  timelineSize: number;
  createdWorkspace: PersistedWorkspaceRecord | null;
}

interface ImportedProviderSession {
  snapshot: ManagedAgent;
  timelineSize: number;
}

// COMPAT(import-agent-request-v1): accept legacy {provider, sessionId} shape
// alongside the new {providerId, providerHandleId} shape. Old clients
// (< target daemon floor) send the legacy fields. Drop the fallbacks and the
// .optional() in messages.ts when the supported client floor is >= the daemon
// version that ships the new shape (target: 2026-11-08).
export function normalizeImportAgentRequest(
  msg: ImportAgentRequestMessage,
): NormalizedImportAgentRequest | { error: string } {
  const provider = msg.providerId ?? msg.provider;
  const providerHandleId = msg.providerHandleId ?? msg.sessionId;
  if (!provider || !providerHandleId) {
    return { error: "Import requires providerId and providerHandleId" };
  }
  if (msg.workspaceId && msg.newWorkspace) {
    return { error: "Import targets either workspaceId or a new workspace, not both" };
  }
  return {
    provider: provider as AgentProvider,
    providerHandleId,
    cwd: msg.cwd,
    workspaceId: msg.workspaceId,
    newWorkspace: msg.newWorkspace,
    labels: msg.labels,
    requestId: msg.requestId,
  };
}

export async function listImportableProviderSessions(
  input: ListImportableProviderSessionsInput,
): Promise<ListImportableProviderSessionsResult> {
  const { request, agentManager, agentStorage, providerSnapshotManager } = input;
  const limit = request.limit ?? 20;
  const sinceTimestamp = parseRecentProviderSessionsSince(request.since);
  const providerFilter = request.providers ? new Set(request.providers) : undefined;
  const importedSessions = await collectImportedProviderSessions(
    agentManager,
    agentStorage,
    providerFilter,
  );
  const importedHandles = importedSessions.handles;
  let orphans: Map<string, StoredAgentRecord> | undefined;
  async function canRecover(session: ManagedImportableProviderSession): Promise<boolean> {
    if (session.provider !== "codex" || !input.recovery) return false;
    orphans ??= await orphanCandidates(input.recovery, agentManager);
    const record = orphans.get(session.providerHandleId);
    if (!record) return false;
    return uniqueOrphan(input.recovery, agentManager, record, session);
  }

  const query = normalizeImportSessionQuery(request.query);
  const listingLimit = query ? IMPORT_SESSION_SEARCH_SCAN_LIMIT : limit + importedSessions.count;

  const listing = await agentManager.listImportableSessions({
    limit: listingLimit,
    ...(query ? { query } : {}),
    ...(query ? { scanLimit: IMPORT_SESSION_SEARCH_SCAN_LIMIT } : {}),
    providerFilter,
    cwd: request.cwd,
  });
  let filteredAlreadyImportedCount = 0;
  const candidates: ManagedImportableProviderSession[] = [];
  const matchesRequestCwd = request.cwd ? createRealpathAwarePathMatcher(request.cwd) : null;
  for (const session of listing.sessions) {
    if (input.allowsCwd && !input.allowsCwd(session.cwd)) {
      continue;
    }
    if (matchesRequestCwd && request.cwd !== session.cwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    if (sinceTimestamp !== null && session.lastActivityAt.getTime() < sinceTimestamp) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    const key = toProviderSessionHandleKey(
      sessionStoreId(agentManager, session.provider),
      session.providerHandleId,
    );
    if (importedHandles.has(key) && !(await canRecover(session))) {
      filteredAlreadyImportedCount += 1;
      continue;
    }
    candidates.push(session);
  }

  const entries = candidates
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
    .slice(0, limit)
    .map((descriptor) =>
      toRecentProviderSessionDescriptorPayload(descriptor, {
        providerLabel: providerSnapshotManager.getProviderLabel(descriptor.provider),
      }),
    );

  return {
    entries,
    filteredAlreadyImportedCount,
    providerErrors: listing.providerErrors,
  };
}

function normalizeImportSessionQuery(query: string | undefined): string | null {
  const normalized = query?.trim().toLowerCase();
  return normalized ? normalized : null;
}

export async function importProviderSession(
  input: ImportProviderSessionInput,
): Promise<ImportProviderSessionResult> {
  const cwd = input.request.cwd;
  if (!cwd) {
    throw new Error("Import requires cwd from the selected provider session");
  }
  const key = await resolveProviderSessionImportMutationKey(input);
  return serializeProviderSessionImport(input.agentManager, key, async () => {
    const placement = await input.workspaceProvisioning.runInImportWorkspace(
      {
        cwd,
        requestedWorkspaceId: input.request.workspaceId,
        newWorkspace: input.request.newWorkspace,
      },
      (workspace, assertActive) =>
        importProviderSessionNow(input, cwd, workspace.workspaceId, assertActive),
      {
        hasAgents: async (id) =>
          (await input.agentStorage.listHeadsByWorkspaces([id])).length > 0 ||
          !!input.agentManager
            .listAgents?.({ includeInternal: true })
            .some((agent) => agent.workspaceId === id),
        resolveTitle: (imported) =>
          resolveImportedWorkspaceTitle(input.agentStorage, imported.snapshot),
      },
    );
    return { ...placement.value, createdWorkspace: placement.createdWorkspace };
  });
}

async function resolveImportedWorkspaceTitle(
  agentStorage: Pick<AgentStorage, "get">,
  snapshot: ManagedAgent,
): Promise<string | null> {
  const stored = await agentStorage.get(snapshot.id);
  const raw = stored?.title ?? snapshot.config.title ?? null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function importProviderSessionNow(
  input: ImportProviderSessionInput,
  cwd: string,
  workspaceId: string,
  assertActive: () => Promise<void>,
): Promise<ImportedProviderSession> {
  const { provider, providerHandleId, labels } = input.request;

  const currentRecords = await input.agentStorage.listByProviderSession(provider, providerHandleId);
  const allMatchingRecords = await input.agentStorage.listByProviderSession(
    input.agentManager.getSessionStoreProviders?.(provider) ?? provider,
    providerHandleId,
    { includePreviousSessions: true },
  );
  const activeRecord = allMatchingRecords.find((record) => !record.archivedAt);
  if (activeRecord) {
    const { agentManager, recovery } = input;
    const liveOwner = (allowSelf = false) =>
      agentManager
        .listAgents?.({ includeInternal: true })
        .some(
          (agent) =>
            (!allowSelf || agent.id !== activeRecord.id) &&
            agent.persistence &&
            sessionStoreId(agentManager, agent.provider) ===
              sessionStoreId(agentManager, provider) &&
            providerSessionHandles(agent.persistence).some(
              (entry) => entry.handle === providerHandleId,
            ),
        ) ?? true;
    const canRecover = () =>
      recovery &&
      uniqueOrphan(recovery, agentManager, activeRecord, { cwd, provider, providerHandleId });
    if (
      agentManager.recoverOrphanForImport &&
      !Object.keys(labels ?? {}).length &&
      !liveOwner() &&
      (await canRecover())
    ) {
      const validate = async () => {
        await assertActive();
        if (!(await canRecover()) || liveOwner(true)) {
          throw new Error("Provider session ownership changed during recovery");
        }
      };
      return agentManager.recoverOrphanForImport(activeRecord, workspaceId, validate);
    }
    throw new Error(`Provider session is already imported: ${providerHandleId}`);
  }
  const archivedRecord = currentRecords.find((record) => record.archivedAt);
  if (archivedRecord?.persistence && archivedRecord.archivedAt) {
    if (!createRealpathAwarePathMatcher(cwd)(archivedRecord.cwd)) {
      throw new Error(`Provider session cwd does not match import cwd: ${providerHandleId}`);
    }
    const requestedParentAgentId = getParentAgentIdFromLabels(input.request.labels);
    const labelPatch: Record<string, string | null> = { ...input.request.labels };
    if (
      Object.hasOwn(archivedRecord.labels, PARENT_AGENT_ID_LABEL) ||
      Object.hasOwn(input.request.labels ?? {}, PARENT_AGENT_ID_LABEL)
    ) {
      labelPatch[PARENT_AGENT_ID_LABEL] = requestedParentAgentId;
    }
    // Capture whether Paseo already owns a timeline before loading; when true,
    // ensureAgentLoaded keeps that history without reading the provider, so
    // reconcileProviderHistory appends any turns added externally on disk.
    const historyPresent = await input.agentManager.hasStoredHistory(archivedRecord.id);
    await assertActive();
    await unarchiveAgentState(input.agentStorage, input.agentManager, archivedRecord.id, {
      workspaceId,
      labels: Object.keys(labelPatch).length > 0 ? labelPatch : undefined,
    });
    try {
      const snapshot = await ensureAgentLoaded(archivedRecord.id, {
        agentManager: input.agentManager,
        agentStorage: input.agentStorage,
        logger: input.logger,
      });
      if (historyPresent) {
        await input.agentManager.reconcileProviderHistory(archivedRecord.id);
      }
      return {
        snapshot: input.agentManager.getAgent(archivedRecord.id) ?? snapshot,
        timelineSize: (await input.agentManager.describeTimeline(snapshot.id)).size,
      };
    } catch (error) {
      await rollbackArchivedImport(input, archivedRecord, archivedRecord.archivedAt);
      throw error;
    }
  }

  const snapshot = await input.agentManager.importProviderSession({
    provider,
    providerHandleId,
    cwd,
    workspaceId,
    labels,
    assertWorkspaceActive: assertActive,
  });

  return {
    snapshot,
    timelineSize: (await input.agentManager.describeTimeline(snapshot.id)).size,
  };
}

async function serializeProviderSessionImport<T>(
  agentManager: ImportSessionAgentManager,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let mutations = providerSessionImportMutations.get(agentManager);
  if (!mutations) {
    mutations = new Map();
    providerSessionImportMutations.set(agentManager, mutations);
  }

  const previous = mutations.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  mutations.set(key, next);
  try {
    return await next;
  } finally {
    if (mutations.get(key) === next) {
      mutations.delete(key);
    }
  }
}

async function resolveProviderSessionImportMutationKey(
  input: ImportProviderSessionInput,
): Promise<string> {
  const { provider, providerHandleId } = input.request;
  const providers = input.agentManager.getSessionStoreProviders?.(provider) ?? [provider];
  const matchingRecord = (
    await input.agentStorage.listByProviderSession(providers, providerHandleId, {
      includePreviousSessions: true,
    })
  ).at(0);
  return matchingRecord
    ? `agent\0${matchingRecord.id}`
    : `handle\0${toProviderSessionHandleKey(providers[0] ?? provider, providerHandleId)}`;
}

async function rollbackArchivedImport(
  input: ImportProviderSessionInput,
  archivedRecord: StoredAgentRecord,
  archivedAt: string,
): Promise<void> {
  try {
    if (input.agentManager.getAgent(archivedRecord.id)) {
      await input.agentManager.closeAgent(archivedRecord.id);
    }
    await input.agentManager.archiveSnapshot(archivedRecord.id, archivedAt);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to re-archive provider session after import failure",
    );
  }

  try {
    await input.agentStorage.upsert(archivedRecord);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to restore archived agent record after import failure",
    );
  }
}

function parseRecentProviderSessionsSince(since: string | undefined): number | null {
  if (!since) {
    return null;
  }
  const timestamp = Date.parse(since);
  if (Number.isNaN(timestamp)) {
    throw new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since");
  }
  return timestamp;
}

async function collectImportedProviderSessions(
  agentManager: SessionStores & Pick<AgentManager, "listAgents">,
  agentStorage: Pick<AgentStorage, "readImportHoldings">,
  providerFilter: Set<string> | undefined,
): Promise<{ handles: Set<string>; count: number }> {
  const stores =
    providerFilter &&
    new Set(Array.from(providerFilter, (provider) => sessionStoreId(agentManager, provider)));
  const handles = new Set<string>();
  const sessions = new Set<string>();
  // Keep active sessions deduplicated while allowing archived foreground agents
  // to be restored through the import picker. Archived background/internal agents
  // remain excluded so hidden plugin or internal sessions never leak into import results.
  const liveAgents = agentManager.listAgents();
  const stored = await agentStorage.readImportHoldings(liveAgents.map((agent) => agent.id));

  const collect = (provider: string, handle: string, isSessionId: boolean) => {
    const store = sessionStoreId(agentManager, provider);
    if (stores && !stores.has(store)) return;
    const key = toProviderSessionHandleKey(store, handle);
    handles.add(key);
    if (isSessionId) sessions.add(key);
  };

  for (const { provider, persistence, id, background, internal } of liveAgents) {
    if (stored.restorableAgentIds.has(id) && !background && !internal) continue;
    if (!persistence) continue;
    for (const { handle, isSessionId } of providerSessionHandles(persistence)) {
      collect(provider, handle, isSessionId);
    }
  }

  for (const { provider, handle, isSessionId } of stored.sessions) {
    collect(provider, handle, isSessionId);
  }

  return { handles, count: sessions.size };
}

function toProviderSessionHandleKey(provider: string, providerHandleId: string): string {
  return `${provider}\0${providerHandleId}`;
}

export function isMetadataGenerationSession(input: { firstPromptPreview: string | null }): boolean {
  return (
    input.firstPromptPreview?.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX) ?? false
  );
}
