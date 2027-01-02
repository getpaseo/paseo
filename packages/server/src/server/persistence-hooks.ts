import { stripInternalPaseoMcpServer } from "./agent/runtime-mcp-config.js";
import type {
  AgentPersistenceHandle,
  AgentProvider,
  AgentSessionConfig,
} from "./agent/agent-sdk-types.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import type { AttentionState } from "./agent/agent-manager.js";

interface BuildSessionConfigOptions {
  validProviders?: Iterable<AgentProvider>;
}

function isProviderRegistered(
  validProviders: Iterable<AgentProvider> | undefined,
  provider: AgentProvider,
): boolean {
  if (!validProviders) {
    return true;
  }
  if (validProviders instanceof Set) {
    return validProviders.has(provider);
  }
  return new Set(validProviders).has(provider);
}

export function buildConfigOverrides(record: StoredAgentRecord): Partial<AgentSessionConfig> {
  return stripInternalPaseoMcpServer({
    provider: record.provider,
    cwd: record.cwd,
    // lastModeId is the last live mode — it also covers provider-side switches
    // (ACP current_mode_update, in-session commands) that never reach
    // record.config.modeId.
    modeId: record.lastModeId ?? record.config?.modeId ?? undefined,
    model: record.config?.model ?? undefined,
    thinkingOptionId: record.config?.thinkingOptionId ?? undefined,
    providerOptions: record.config?.providerOptions ?? undefined,
    toolPolicy: record.config?.toolPolicy ?? undefined,
    systemPrompt: record.config?.systemPrompt ?? undefined,
    mcpServers: record.config?.mcpServers ?? undefined,
  });
}

export function buildSessionConfig(
  record: StoredAgentRecord,
  options?: BuildSessionConfigOptions,
): AgentSessionConfig | null {
  if (!isProviderRegistered(options?.validProviders, record.provider)) {
    return null;
  }
  const overrides = buildConfigOverrides(record);
  return stripInternalPaseoMcpServer({
    provider: record.provider,
    cwd: record.cwd,
    modeId: overrides.modeId,
    model: overrides.model,
    thinkingOptionId: overrides.thinkingOptionId,
    providerOptions: overrides.providerOptions,
    toolPolicy: overrides.toolPolicy,
    systemPrompt: overrides.systemPrompt,
    mcpServers: overrides.mcpServers,
  });
}

export function isStoredAgentProviderAvailable(
  record: Pick<StoredAgentRecord, "provider">,
  validProviders?: Iterable<AgentProvider>,
): boolean {
  return isProviderRegistered(validProviders, record.provider);
}

/**
 * When the record last changed, from either of the two timestamps it carries. They diverge
 * because renaming, labelling, restoring from archive, marking unread, and clearing attention
 * all move `updatedAt` on an unloaded agent without touching `lastActivityAt`. Reading one
 * field alone hands consumers a time older than one they have already seen, and
 * `acceptAgentDirectoryUpdate` drops every state update that goes backwards.
 */
export function resolveStoredAgentUpdatedAt(
  record: Pick<StoredAgentRecord, "updatedAt" | "lastActivityAt">,
): string {
  const activity = record.lastActivityAt;
  if (!activity || activity === record.updatedAt) return record.updatedAt;
  const activityMs = Date.parse(activity);
  if (Number.isNaN(activityMs)) return record.updatedAt;
  const updatedMs = Date.parse(record.updatedAt);
  return Number.isNaN(updatedMs) || activityMs > updatedMs ? activity : record.updatedAt;
}

/**
 * Unread state survives a resume. Attention is set by the agent finishing or failing and
 * cleared by the user reading the chat (`workspace.clear_attention`); reloading the runtime
 * is neither, so a resumed agent that drops it silently marks the chat read.
 */
export function extractAttention(record: StoredAgentRecord): AttentionState {
  if (!record.requiresAttention || !record.attentionReason || !record.attentionTimestamp) {
    return { requiresAttention: false };
  }
  return {
    requiresAttention: true,
    attentionReason: record.attentionReason,
    attentionTimestamp: new Date(record.attentionTimestamp),
  };
}

function withStoredClaudeMetadataKeys(
  handle: AgentPersistenceHandle,
  stored: StoredAgentRecord["persistence"],
  keys: readonly string[],
): AgentPersistenceHandle {
  const sameSession = stored?.provider === handle.provider && stored.sessionId === handle.sessionId;
  const sourceMetadata = handle.metadata ?? {};
  const nextMetadata: Record<string, unknown> = { ...sourceMetadata };
  let changed = false;

  for (const key of keys) {
    const clientValue = nextMetadata[key];
    const storedValue = sameSession ? stored?.metadata?.[key] : undefined;
    if (storedValue !== undefined) {
      if (clientValue !== storedValue) {
        nextMetadata[key] = storedValue;
        changed = true;
      }
    } else if (clientValue !== undefined) {
      delete nextMetadata[key];
      changed = true;
    }
  }

  if (!changed) return handle;
  return { ...handle, metadata: nextMetadata };
}

/**
 * A client resumes with the handle it was sent, and the wire leaves out Claude's prompt
 * snapshot receipt. Take the receipt only from the stored record of the same native session,
 * never from the client. Providers that extend Claude store it under their own id.
 */
export function withStoredClaudePromptSnapshot(
  handle: AgentPersistenceHandle,
  stored: StoredAgentRecord["persistence"],
): AgentPersistenceHandle {
  return withStoredClaudeMetadataKeys(handle, stored, ["claudePromptSnapshot"]);
}

/**
 * Restores server-owned Claude persistence metadata stripped from wire handles
 * (`claudePromptSnapshot` and `claudeResolvedModel`) only from the stored record of the same
 * native session, discarding any client-supplied values.
 */
export function withStoredClaudePersistenceMetadata(
  handle: AgentPersistenceHandle,
  stored: StoredAgentRecord["persistence"],
): AgentPersistenceHandle {
  return withStoredClaudeMetadataKeys(handle, stored, [
    "claudePromptSnapshot",
    "claudeResolvedModel",
  ]);
}

export function toAgentPersistenceHandle(
  registeredProviders: Iterable<AgentProvider>,
  handle: StoredAgentRecord["persistence"],
): AgentPersistenceHandle | null {
  if (!handle) {
    return null;
  }
  const provider = handle.provider;
  if (!isProviderRegistered(registeredProviders, provider)) {
    return null;
  }
  if (!handle.sessionId) {
    return null;
  }
  return {
    provider,
    sessionId: handle.sessionId,
    ...(handle.nativeHandle !== undefined ? { nativeHandle: handle.nativeHandle } : {}),
    ...(handle.metadata !== undefined ? { metadata: handle.metadata } : {}),
  } satisfies AgentPersistenceHandle;
}
