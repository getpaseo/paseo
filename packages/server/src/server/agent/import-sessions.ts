import type { z } from "zod";
import type { Logger } from "pino";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import type {
  AgentManager,
  ManagedAgent,
  ManagedImportableProviderSession,
} from "./agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import type { AgentPersistenceHandle, AgentProvider } from "./agent-sdk-types.js";
import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import { unarchiveAgentState } from "./agent-prompt.js";
import { toRecentProviderSessionDescriptorPayload } from "./agent-projections.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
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
  SessionStores &
  Pick<
    AgentManager,
    | "archiveSnapshot"
    | "closeAgent"
    | "getTimeline"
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

export interface ListImportableProviderSessionsInput {
  request: FetchRecentProviderSessionsRequestMessage;
  agentManager: SessionStores & Pick<AgentManager, "listAgents" | "listImportableSessions">;
  agentStorage: Pick<AgentStorage, "listAll">;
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

export interface SelectTopImportableSessionsOptions {
  limit: number;
  sinceTimestamp?: number | null;
  matchesRequestCwd?: ((candidatePath: string) => boolean) | null;
  importedHandles?: ReadonlySet<string>;
  /** Maps a session's provider to the store id its handles are recorded under. */
  sessionStoreId?: (provider: AgentProvider) => AgentProvider;
}

type ImportedSessionCheck = (session: ManagedImportableProviderSession) => boolean;

export interface SelectTopImportableSessionsResult {
  sessions: ManagedImportableProviderSession[];
  filteredAlreadyImportedCount: number;
}

const TOP_K_HEAP_LIMIT_THRESHOLD = 1024;

function isWorseCandidate(timeA: number, indexA: number, timeB: number, indexB: number): boolean {
  if (timeA !== timeB) {
    if (timeA !== timeA) {
      // NaN timestamps are ordered after all valid timestamps, preserving original order on ties.
      return timeB === timeB || indexA > indexB;
    }
    if (timeB !== timeB) {
      return false;
    }
    return timeA < timeB;
  }
  return indexA > indexB;
}

function siftDownMinHeap(
  sessions: ManagedImportableProviderSession[],
  times: Float64Array,
  indices: Int32Array,
  startIndex: number,
  size: number,
): void {
  const session = sessions[startIndex]!;
  const time = times[startIndex]!;
  const index = indices[startIndex]!;
  let pos = startIndex;
  const half = size >>> 1;

  while (pos < half) {
    let worstChild = (pos << 1) + 1;
    const rightChild = worstChild + 1;
    if (
      rightChild < size &&
      isWorseCandidate(
        times[rightChild]!,
        indices[rightChild]!,
        times[worstChild]!,
        indices[worstChild]!,
      )
    ) {
      worstChild = rightChild;
    }

    if (!isWorseCandidate(times[worstChild]!, indices[worstChild]!, time, index)) {
      break;
    }

    sessions[pos] = sessions[worstChild]!;
    times[pos] = times[worstChild]!;
    indices[pos] = indices[worstChild]!;
    pos = worstChild;
  }

  sessions[pos] = session;
  times[pos] = time;
  indices[pos] = index;
}

function buildMinHeap(
  sessions: ManagedImportableProviderSession[],
  times: Float64Array,
  indices: Int32Array,
  size: number,
): void {
  for (let i = (size >>> 1) - 1; i >= 0; i -= 1) {
    siftDownMinHeap(sessions, times, indices, i, size);
  }
}

function beatsCandidateThreshold(timestamp: number, worstTime: number): boolean {
  return timestamp > worstTime || (worstTime !== worstTime && timestamp === timestamp);
}

function extractHeapDescending(
  sessions: ManagedImportableProviderSession[],
  times: Float64Array,
  indices: Int32Array,
  size: number,
  heapified: boolean,
): ManagedImportableProviderSession[] {
  if (size === 0) {
    return [];
  }
  if (size === 1) {
    return [sessions[0]!];
  }
  if (!heapified) {
    buildMinHeap(sessions, times, indices, size);
  }

  const result: ManagedImportableProviderSession[] = [];
  result.length = size;
  let remaining = size;
  for (let outIndex = size - 1; outIndex >= 0; outIndex -= 1) {
    result[outIndex] = sessions[0]!;
    remaining -= 1;
    if (remaining > 0) {
      sessions[0] = sessions[remaining]!;
      times[0] = times[remaining]!;
      indices[0] = indices[remaining]!;
      siftDownMinHeap(sessions, times, indices, 0, remaining);
    }
  }
  return result;
}

function compareCollectedCandidates(
  a: { time: number; index: number },
  b: { time: number; index: number },
): number {
  const timeA = a.time;
  const timeB = b.time;
  if (timeA !== timeB) {
    if (timeA !== timeA) {
      return timeB === timeB ? 1 : a.index - b.index;
    }
    if (timeB !== timeB) {
      return -1;
    }
    return timeB - timeA;
  }
  return a.index - b.index;
}

function countAlreadyImportedSessions(
  sessions: readonly ManagedImportableProviderSession[],
  sinceTimestamp: number | null,
  matchesRequestCwd: ((candidatePath: string) => boolean) | null,
  isImported: ImportedSessionCheck,
): number {
  let filteredAlreadyImportedCount = 0;
  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    if (sinceTimestamp !== null && session.lastActivityAt.getTime() < sinceTimestamp) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    if (isImported(session)) {
      filteredAlreadyImportedCount += 1;
    }
  }
  return filteredAlreadyImportedCount;
}

function selectTopSingleImportableSession(
  sessions: readonly ManagedImportableProviderSession[],
  sinceTimestamp: number | null,
  matchesRequestCwd: ((candidatePath: string) => boolean) | null,
  isImported: ImportedSessionCheck | null,
): SelectTopImportableSessionsResult {
  let filteredAlreadyImportedCount = 0;
  let bestSession: ManagedImportableProviderSession | null = null;
  let bestTime = Number.NaN;

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    const timestamp = session.lastActivityAt.getTime();
    if (sinceTimestamp !== null && timestamp < sinceTimestamp) {
      continue;
    }
    if (!isImported && bestSession !== null && !beatsCandidateThreshold(timestamp, bestTime)) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    if (isImported?.(session)) {
      filteredAlreadyImportedCount += 1;
      continue;
    }
    if (bestSession === null || beatsCandidateThreshold(timestamp, bestTime)) {
      bestSession = session;
      bestTime = timestamp;
    }
  }

  return {
    sessions: bestSession ? [bestSession] : [],
    filteredAlreadyImportedCount,
  };
}

function selectTopKImportableSessionsWithHeap(
  sessions: readonly ManagedImportableProviderSession[],
  maxItems: number,
  sinceTimestamp: number | null,
  matchesRequestCwd: ((candidatePath: string) => boolean) | null,
  isImported: ImportedSessionCheck | null,
): SelectTopImportableSessionsResult {
  const heapSessions: ManagedImportableProviderSession[] = [];
  heapSessions.length = maxItems;
  const heapTimes = new Float64Array(maxItems);
  const heapIndices = new Int32Array(maxItems);
  let heapSize = 0;
  let heapified = false;
  let filteredAlreadyImportedCount = 0;

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    const timestamp = session.lastActivityAt.getTime();
    if (sinceTimestamp !== null && timestamp < sinceTimestamp) {
      continue;
    }
    if (heapified && !isImported && !beatsCandidateThreshold(timestamp, heapTimes[0]!)) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    if (isImported?.(session)) {
      filteredAlreadyImportedCount += 1;
      continue;
    }
    if (!heapified) {
      heapSessions[heapSize] = session;
      heapTimes[heapSize] = timestamp;
      heapIndices[heapSize] = i;
      heapSize += 1;
      if (heapSize === maxItems) {
        buildMinHeap(heapSessions, heapTimes, heapIndices, maxItems);
        heapified = true;
      }
      continue;
    }
    if (!beatsCandidateThreshold(timestamp, heapTimes[0]!)) {
      continue;
    }
    heapSessions[0] = session;
    heapTimes[0] = timestamp;
    heapIndices[0] = i;
    siftDownMinHeap(heapSessions, heapTimes, heapIndices, 0, maxItems);
  }

  return {
    sessions: extractHeapDescending(heapSessions, heapTimes, heapIndices, heapSize, heapified),
    filteredAlreadyImportedCount,
  };
}

function selectAllImportableSessionsSorted(
  sessions: readonly ManagedImportableProviderSession[],
  maxItems: number,
  hasFiniteLimit: boolean,
  sinceTimestamp: number | null,
  matchesRequestCwd: ((candidatePath: string) => boolean) | null,
  isImported: ImportedSessionCheck | null,
): SelectTopImportableSessionsResult {
  let filteredAlreadyImportedCount = 0;
  const collected: Array<{
    session: ManagedImportableProviderSession;
    time: number;
    index: number;
  }> = [];

  for (let i = 0; i < sessions.length; i += 1) {
    const session = sessions[i]!;
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    const timestamp = session.lastActivityAt.getTime();
    if (sinceTimestamp !== null && timestamp < sinceTimestamp) {
      continue;
    }
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    if (isImported?.(session)) {
      filteredAlreadyImportedCount += 1;
      continue;
    }
    collected.push({ session, time: timestamp, index: i });
  }

  collected.sort(compareCollectedCandidates);
  const resultCount = hasFiniteLimit && collected.length > maxItems ? maxItems : collected.length;
  const result: ManagedImportableProviderSession[] = [];
  result.length = resultCount;
  for (let i = 0; i < resultCount; i += 1) {
    result[i] = collected[i]!.session;
  }

  return {
    sessions: result,
    filteredAlreadyImportedCount,
  };
}

export function selectTopImportableSessions(
  sessions: readonly ManagedImportableProviderSession[],
  options: SelectTopImportableSessionsOptions,
): SelectTopImportableSessionsResult {
  const count = sessions.length;
  if (count === 0) {
    return { sessions: [], filteredAlreadyImportedCount: 0 };
  }

  const sinceTimestamp = options.sinceTimestamp ?? null;
  const matchesRequestCwd = options.matchesRequestCwd ?? null;
  const importedHandles = options.importedHandles;
  const storeIdFor = options.sessionStoreId;
  const isImported: ImportedSessionCheck | null =
    importedHandles && importedHandles.size > 0
      ? (session) =>
          importedHandles.has(
            toProviderSessionHandleKey(
              storeIdFor ? storeIdFor(session.provider) : session.provider,
              session.providerHandleId,
            ),
          )
      : null;
  const rawLimit = options.limit;
  const hasFiniteLimit = Number.isFinite(rawLimit);
  let maxItems = count;
  if (Number.isNaN(rawLimit) || rawLimit <= 0) {
    maxItems = 0;
  } else if (hasFiniteLimit) {
    maxItems = Math.trunc(rawLimit);
  }

  if (maxItems === 0) {
    if (!isImported) {
      return { sessions: [], filteredAlreadyImportedCount: 0 };
    }
    return {
      sessions: [],
      filteredAlreadyImportedCount: countAlreadyImportedSessions(
        sessions,
        sinceTimestamp,
        matchesRequestCwd,
        isImported,
      ),
    };
  }

  if (maxItems === 1) {
    return selectTopSingleImportableSession(
      sessions,
      sinceTimestamp,
      matchesRequestCwd,
      isImported,
    );
  }

  const useBoundedHeap =
    hasFiniteLimit &&
    maxItems < count &&
    (maxItems <= TOP_K_HEAP_LIMIT_THRESHOLD || maxItems * 2 < count);

  if (useBoundedHeap) {
    return selectTopKImportableSessionsWithHeap(
      sessions,
      maxItems,
      sinceTimestamp,
      matchesRequestCwd,
      isImported,
    );
  }

  return selectAllImportableSessionsSorted(
    sessions,
    maxItems,
    hasFiniteLimit,
    sinceTimestamp,
    matchesRequestCwd,
    isImported,
  );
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
  const query = normalizeImportSessionQuery(request.query);
  const listingLimit = query ? IMPORT_SESSION_SEARCH_SCAN_LIMIT : limit + importedSessions.count;

  const listing = await agentManager.listImportableSessions({
    limit: listingLimit,
    ...(query ? { query } : {}),
    ...(query ? { scanLimit: IMPORT_SESSION_SEARCH_SCAN_LIMIT } : {}),
    providerFilter,
    cwd: request.cwd,
  });
  const matchesRequestCwd = request.cwd ? createRealpathAwarePathMatcher(request.cwd) : null;
  const { allowsCwd } = input;
  const includesCwd =
    allowsCwd && matchesRequestCwd
      ? (cwd: string) => allowsCwd(cwd) && matchesRequestCwd(cwd)
      : (allowsCwd ?? matchesRequestCwd);
  const { sessions: selectedSessions, filteredAlreadyImportedCount } = selectTopImportableSessions(
    listing.sessions,
    {
      limit,
      sinceTimestamp,
      matchesRequestCwd: includesCwd,
      importedHandles,
      sessionStoreId: (provider) => sessionStoreId(agentManager, provider),
    },
  );

  const entries = selectedSessions.map((descriptor) =>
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
      (workspace) => importProviderSessionNow(input, cwd, workspace.workspaceId),
      {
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
        timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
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
  });
  await unarchiveAgentState(input.agentStorage, input.agentManager, snapshot.id);

  return {
    snapshot,
    timelineSize: (await input.agentManager.getTimeline(snapshot.id)).length,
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
  agentStorage: Pick<AgentStorage, "listAll">,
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
  const records = await agentStorage.listAll();
  const storedRecordsById = new Map(records.map((record) => [record.id, record]));

  const collect = (
    provider: AgentProvider | StoredAgentRecord["provider"] | string,
    persistence: AgentPersistenceHandle | null | undefined,
  ) => {
    if (!persistence) return;
    const store = sessionStoreId(agentManager, provider);
    if (stores && !stores.has(store)) return;
    sessions.add(toProviderSessionHandleKey(store, persistence.sessionId));
    collectProviderSessionHandleKeys(handles, store, persistence);
  };

  for (const agent of agentManager.listAgents()) {
    const storedRecord = storedRecordsById.get(agent.id);
    if (
      storedRecord?.archivedAt &&
      !storedRecord.background &&
      !storedRecord.internal &&
      !agent.background &&
      !agent.internal
    ) {
      continue;
    }
    collect(agent.provider, agent.persistence);
  }

  for (const record of records) {
    if (record.archivedAt && !record.background && !record.internal) {
      continue;
    }
    collect(record.provider, record.persistence);
    for (const previous of record.previousSessions ?? []) {
      collect(previous.provider, previous);
    }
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

function collectProviderSessionHandleKeys(
  target: Set<string>,
  provider: AgentProvider | StoredAgentRecord["provider"] | string,
  persistence: AgentPersistenceHandle | null | undefined,
): void {
  if (!persistence) {
    return;
  }

  target.add(toProviderSessionHandleKey(provider, persistence.sessionId));
  if (persistence.nativeHandle) {
    target.add(toProviderSessionHandleKey(provider, persistence.nativeHandle));
  }
}
