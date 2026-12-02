import {
  getParentAgentIdFromLabels,
  PARENT_SERVER_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";
import {
  AGENT_PROVIDER_DEFINITIONS,
  DEV_AGENT_PROVIDER_DEFINITIONS,
  type AgentProviderDefinition,
} from "@getpaseo/protocol/provider-manifest";

import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type {
  AgentMode,
  AgentOptionControl,
  AgentProvider,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import {
  isDefaultAgentCreateConfigUnattended,
  mergeAgentModeMetadata,
} from "./create-agent-mode.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { PaseoToolInputError } from "./tools/types.js";

const RESERVED_AGENT_LABEL_PREFIX = "paseo.";

const BUILTIN_PROVIDER_DEFINITIONS_BY_ID = new Map<string, AgentProviderDefinition>(
  [...AGENT_PROVIDER_DEFINITIONS, ...DEV_AGENT_PROVIDER_DEFINITIONS].map((definition) => [
    definition.id,
    definition,
  ]),
);

const MODE_COLOR_TIER_RANK = {
  planning: 1,
  safe: 2,
  moderate: 3,
  dangerous: 4,
} as const;

type KnownModeRank = (typeof MODE_COLOR_TIER_RANK)[keyof typeof MODE_COLOR_TIER_RANK];

export type AgentCallerLineage = "self" | "descendant" | "unrelated";

interface AgentRecordSummary {
  id: string;
  provider: AgentProvider;
  cwd: string;
  labels: Record<string, string>;
  modeId: string | null;
  providerOptions: ProviderOptions | undefined;
  controls: AgentOptionControl[] | undefined;
  availableModes: readonly AgentMode[] | undefined;
}

interface ModePrivilege {
  provider: AgentProvider;
  explicitModeId: string | null;
  modeId: string | null;
  isUnattended: boolean;
  rank: KnownModeRank | null;
}

export interface AgentCallerPolicyProviderSource {
  listModes?: ProviderSnapshotManager["listModes"];
  getProviderModes?: ProviderSnapshotManager["getProviderModes"];
  isConfigUnattended?: ProviderSnapshotManager["isConfigUnattended"];
  resolveCreateConfig?: ProviderSnapshotManager["resolveCreateConfig"];
}

export interface CreateAgentCallerPolicyInput {
  callerAgentId?: string;
  serverId?: string;
  agentManager: Pick<AgentManager, "getAgent">;
  agentStorage: Pick<AgentStorage, "get">;
  providerSnapshotManager: AgentCallerPolicyProviderSource;
}

export interface RemoteAgentSummary {
  id: string;
  provider: AgentProvider;
  cwd: string;
  labels?: Record<string, string>;
  availableModes?: readonly AgentMode[];
}

export interface AgentCallerPolicy {
  /** Rejects caller-supplied labels in the reserved `paseo.*` namespace. */
  assertMutableLabels(labels: Record<string, string> | undefined): void;

  /**
   * Enforces lineage (`self` or `descendant`), reserved label rules, and mode/option
   * ceilings before mutating an agent's mode, runtime settings, or metadata.
   */
  assertCanModifyAgent(input: {
    targetAgentId: string;
    requestedModeId?: string;
    requestedFeatures?: ProviderOptions;
    labels?: Record<string, string>;
    action: string;
  }): Promise<void>;

  /**
   * Enforces remote descendant lineage and mode ceiling before applying a mode change
   * on an agent running on a connected host.
   */
  assertCanModifyRemoteAgent(input: {
    target: RemoteAgentSummary;
    remoteServerId: string;
    fetchRemoteAgent: (
      agentId: string,
    ) => Promise<{ id: string; labels?: Record<string, string> } | null>;
    requestedModeId: string;
    action: string;
  }): Promise<void>;

  /**
   * Enforces reserved label rules and mode/option ceilings before creating a child agent.
   */
  assertCanCreateAgent(input: {
    targetProvider: AgentProvider;
    targetCwd?: string;
    requestedModeId?: string;
    requestedFeatures?: ProviderOptions;
    labels?: Record<string, string>;
  }): Promise<void>;

  /**
   * Enforces mode/option ceilings for `new-agent` schedules, which `ScheduleService`
   * executes with `unattended: true`.
   */
  assertCanScheduleAgent(input: {
    provider: AgentProvider;
    cwd: string;
    modeId?: string;
    providerOptions?: ProviderOptions;
  }): Promise<void>;

  /**
   * Enforces descendant-only lineage (blocking self-approval and cross-tree responses)
   * before answering a pending permission request.
   */
  assertCanRespondToPermission(targetAgentId: string): Promise<void>;

  /**
   * Filters agents whose pending permissions the caller may list.
   * Agent callers see descendants only (excluding self and unrelated agents).
   */
  filterAgentsForPendingPermissions<T extends { id: string; labels?: Record<string, string> }>(
    agents: readonly T[],
  ): Promise<T[]>;
}

export function isReservedAgentLabel(label: string): boolean {
  return label.trim().toLowerCase().startsWith(RESERVED_AGENT_LABEL_PREFIX);
}

function summarizeLiveAgent(agent: ManagedAgent): AgentRecordSummary {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    labels: agent.labels ?? {},
    modeId: agent.currentModeId ?? agent.config?.modeId ?? null,
    providerOptions: agent.effectiveOptions ?? agent.config?.providerOptions,
    controls: agent.controls,
    availableModes: agent.availableModes,
  };
}

function summarizeStoredAgent(record: StoredAgentRecord): AgentRecordSummary {
  return {
    id: record.id,
    provider: record.provider,
    cwd: record.cwd,
    labels: record.labels,
    modeId: record.lastModeId ?? record.config?.modeId ?? null,
    providerOptions: record.config?.providerOptions ?? undefined,
    controls: record.controls,
    availableModes: undefined,
  };
}

function colorTierToRank(colorTier: string | undefined): KnownModeRank | null {
  if (!colorTier) {
    return null;
  }
  if (Object.hasOwn(MODE_COLOR_TIER_RANK, colorTier)) {
    return MODE_COLOR_TIER_RANK[colorTier as keyof typeof MODE_COLOR_TIER_RANK];
  }
  return null;
}

function mergeProviderOptions(
  base: ProviderOptions | undefined,
  patch: ProviderOptions | undefined,
): ProviderOptions | undefined {
  if (!base && !patch) {
    return undefined;
  }
  return { ...base, ...patch };
}

function formatModeLabel(privilege: ModePrivilege): string {
  return privilege.modeId ?? privilege.explicitModeId ?? "<default>";
}

function checkModeCeiling(
  caller: ModePrivilege,
  target: ModePrivilege,
): { allowed: true } | { allowed: false; reason: string } {
  // Unattended callers sit at the top ceiling and may select any mode or options.
  if (caller.isUnattended) {
    return { allowed: true };
  }

  // Constrained callers may never escalate into unattended modes or options.
  if (target.isUnattended) {
    return {
      allowed: false,
      reason: `Agent caller in mode '${formatModeLabel(caller)}' (${caller.provider}) cannot set unattended mode or options for '${target.provider}'`,
    };
  }

  // No mode change requested (unattended feature escalation was already checked above).
  if (target.modeId === null) {
    return { allowed: true };
  }

  // Keeping the exact same mode on the same provider is never an escalation, even for
  // custom or provider-specific modes without a static tier.
  if (
    caller.provider === target.provider &&
    caller.explicitModeId !== null &&
    caller.explicitModeId === target.modeId
  ) {
    return { allowed: true };
  }

  if (caller.rank !== null && target.rank !== null) {
    if (target.rank <= caller.rank) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Agent caller in mode '${formatModeLabel(caller)}' (${caller.provider}) cannot set more permissive mode '${target.modeId}' (${target.provider})`,
    };
  }

  return {
    allowed: false,
    reason: `Agent caller in constrained mode '${formatModeLabel(caller)}' (${caller.provider}) cannot switch to unclassified mode '${target.modeId}' (${target.provider})`,
  };
}

const OWNER_POLICY: AgentCallerPolicy = {
  assertMutableLabels() {},
  async assertCanModifyAgent() {},
  async assertCanModifyRemoteAgent() {},
  async assertCanCreateAgent() {},
  async assertCanScheduleAgent() {},
  async assertCanRespondToPermission() {},
  async filterAgentsForPendingPermissions(agents) {
    return [...agents];
  },
};

export function createAgentCallerPolicy(input: CreateAgentCallerPolicyInput): AgentCallerPolicy {
  const { callerAgentId, serverId, agentManager, agentStorage, providerSnapshotManager } = input;
  if (!callerAgentId) {
    return OWNER_POLICY;
  }

  async function lookupAgent(agentId: string): Promise<AgentRecordSummary | null> {
    const live = agentManager.getAgent(agentId);
    if (live) {
      return summarizeLiveAgent(live);
    }
    const stored = await agentStorage.get(agentId);
    if (!stored) {
      return null;
    }
    return summarizeStoredAgent(stored);
  }

  async function requireCaller(): Promise<AgentRecordSummary> {
    const caller = await lookupAgent(callerAgentId!);
    if (!caller) {
      throw new PaseoToolInputError(`Parent agent ${callerAgentId} not found`);
    }
    return caller;
  }

  async function resolveLineage(
    targetAgentId: string,
    targetLabels?: Record<string, string>,
  ): Promise<AgentCallerLineage> {
    if (targetAgentId === callerAgentId) {
      return "self";
    }
    const visited = new Set<string>([targetAgentId]);
    let currentLabels: Record<string, string> | undefined = targetLabels;
    if (currentLabels === undefined) {
      currentLabels = (await lookupAgent(targetAgentId))?.labels;
    }
    while (currentLabels) {
      const parentAgentId = getParentAgentIdFromLabels(currentLabels);
      if (!parentAgentId) {
        return "unrelated";
      }
      const rawParentServerId = currentLabels[PARENT_SERVER_ID_LABEL];
      const parentServerId =
        typeof rawParentServerId === "string" && rawParentServerId.trim().length > 0
          ? rawParentServerId.trim()
          : null;
      if (serverId && parentServerId && parentServerId !== serverId) {
        return "unrelated";
      }
      if (parentAgentId === callerAgentId) {
        return "descendant";
      }
      if (visited.has(parentAgentId)) {
        return "unrelated";
      }
      visited.add(parentAgentId);
      currentLabels = (await lookupAgent(parentAgentId))?.labels;
    }
    return "unrelated";
  }

  async function resolveModesForProvider(
    provider: AgentProvider,
    cwd: string | undefined,
    runtimeModes: readonly AgentMode[] | undefined,
  ): Promise<AgentMode[]> {
    const definitionModes = providerSnapshotManager.getProviderModes?.(provider);
    const builtinModes = BUILTIN_PROVIDER_DEFINITIONS_BY_ID.get(provider)?.modes;
    let catalogModes: AgentMode[] | undefined;
    if (providerSnapshotManager.listModes) {
      try {
        catalogModes = await providerSnapshotManager.listModes({ provider, cwd, wait: false });
      } catch {
        catalogModes = undefined;
      }
    }
    const staticModes = mergeAgentModeMetadata(definitionModes, builtinModes);
    const knownModes = mergeAgentModeMetadata(catalogModes, staticModes);
    return mergeAgentModeMetadata(runtimeModes, knownModes);
  }

  function isUnattendedConfig(params: {
    provider: AgentProvider;
    cwd: string;
    modeId: string | null;
    providerOptions: ProviderOptions | undefined;
    controls: AgentOptionControl[] | undefined;
    availableModes: AgentMode[];
  }): boolean {
    const config: AgentSessionConfig = {
      provider: params.provider,
      cwd: params.cwd,
      ...(params.modeId ? { modeId: params.modeId } : {}),
      ...(params.providerOptions ? { providerOptions: params.providerOptions } : {}),
    };
    if (typeof providerSnapshotManager.isConfigUnattended === "function") {
      return providerSnapshotManager.isConfigUnattended({
        provider: params.provider,
        modeId: params.modeId,
        config,
        controls: params.controls,
        availableModes: params.availableModes,
      });
    }
    return isDefaultAgentCreateConfigUnattended({
      modeId: params.modeId,
      config,
      controls: params.controls,
      availableModes: params.availableModes,
    });
  }

  async function classifyPrivilege(params: {
    provider: AgentProvider;
    cwd: string;
    explicitModeId: string | null;
    providerOptions: ProviderOptions | undefined;
    controls?: AgentOptionControl[];
    runtimeModes?: readonly AgentMode[];
    useDefaultModeFallback: boolean;
  }): Promise<ModePrivilege> {
    const modes = await resolveModesForProvider(params.provider, params.cwd, params.runtimeModes);
    const isUnattended = isUnattendedConfig({
      provider: params.provider,
      cwd: params.cwd,
      modeId: params.explicitModeId,
      providerOptions: params.providerOptions,
      controls: params.controls,
      availableModes: modes,
    });
    if (isUnattended) {
      return {
        provider: params.provider,
        explicitModeId: params.explicitModeId,
        modeId: params.explicitModeId,
        isUnattended: true,
        rank: MODE_COLOR_TIER_RANK.dangerous,
      };
    }

    let modeId = params.explicitModeId;
    if (modeId === null && params.useDefaultModeFallback) {
      const defaultModeId = BUILTIN_PROVIDER_DEFINITIONS_BY_ID.get(params.provider)?.defaultModeId;
      const defaultMode = defaultModeId
        ? modes.find((candidate) => candidate.id === defaultModeId)
        : undefined;
      // Never infer unattended status from an unset mode; only inherit a constrained baseline.
      if (defaultMode && defaultMode.isUnattended !== true) {
        modeId = defaultMode.id;
      }
    }

    const matchedMode = modeId ? modes.find((candidate) => candidate.id === modeId) : undefined;
    return {
      provider: params.provider,
      explicitModeId: params.explicitModeId,
      modeId,
      isUnattended: false,
      rank: colorTierToRank(matchedMode?.colorTier),
    };
  }

  function assertMutableLabels(labels: Record<string, string> | undefined): void {
    if (!labels) {
      return;
    }
    const reserved = Object.keys(labels).filter(isReservedAgentLabel);
    if (reserved.length > 0) {
      throw new PaseoToolInputError(
        `Agent callers cannot write reserved Paseo labels: ${reserved.join(", ")}`,
      );
    }
  }

  async function assertCanModifyAgent(params: {
    targetAgentId: string;
    requestedModeId?: string;
    requestedFeatures?: ProviderOptions;
    labels?: Record<string, string>;
    action: string;
  }): Promise<void> {
    assertMutableLabels(params.labels);

    const lineage = await resolveLineage(params.targetAgentId);
    if (lineage === "unrelated") {
      throw new PaseoToolInputError(
        `Agent ${callerAgentId} is not allowed to ${params.action} agent ${params.targetAgentId}: target must be the caller or a descendant agent`,
      );
    }

    if (params.requestedModeId === undefined && params.requestedFeatures === undefined) {
      return;
    }

    const caller = await requireCaller();
    const target =
      params.targetAgentId === caller.id ? caller : await lookupAgent(params.targetAgentId);
    if (!target) {
      throw new PaseoToolInputError(`Agent ${params.targetAgentId} not found`);
    }

    const callerPrivilege = await classifyPrivilege({
      provider: caller.provider,
      cwd: caller.cwd,
      explicitModeId: caller.modeId,
      providerOptions: caller.providerOptions,
      controls: caller.controls,
      runtimeModes: caller.availableModes,
      useDefaultModeFallback: true,
    });
    if (callerPrivilege.isUnattended) {
      return;
    }

    const mergedFeatures = mergeProviderOptions(target.providerOptions, params.requestedFeatures);

    if (params.requestedModeId !== undefined) {
      const targetPrivilege = await classifyPrivilege({
        provider: target.provider,
        cwd: target.cwd,
        explicitModeId: params.requestedModeId,
        providerOptions: mergedFeatures,
        controls: target.controls,
        runtimeModes: target.availableModes,
        useDefaultModeFallback: false,
      });
      const check = checkModeCeiling(callerPrivilege, targetPrivilege);
      if (!check.allowed) {
        throw new PaseoToolInputError(check.reason);
      }
      return;
    }

    // Only feature options changed: block turning a non-unattended agent into an unattended one.
    const beforePrivilege = await classifyPrivilege({
      provider: target.provider,
      cwd: target.cwd,
      explicitModeId: target.modeId,
      providerOptions: target.providerOptions,
      controls: target.controls,
      runtimeModes: target.availableModes,
      useDefaultModeFallback: false,
    });
    const afterPrivilege = await classifyPrivilege({
      provider: target.provider,
      cwd: target.cwd,
      explicitModeId: target.modeId,
      providerOptions: mergedFeatures,
      controls: target.controls,
      runtimeModes: target.availableModes,
      useDefaultModeFallback: false,
    });
    if (!beforePrivilege.isUnattended && afterPrivilege.isUnattended) {
      throw new PaseoToolInputError(
        `Agent caller in mode '${formatModeLabel(callerPrivilege)}' (${caller.provider}) cannot enable unattended options on '${target.provider}'`,
      );
    }
  }

  async function isRemoteDescendant(params: {
    target: RemoteAgentSummary;
    localServerId: string;
    remoteServerId: string;
    fetchRemoteAgent: (
      agentId: string,
    ) => Promise<{ id: string; labels?: Record<string, string> } | null>;
  }): Promise<boolean> {
    const visited = new Set<string>([params.target.id]);
    let currentLabels: Record<string, string> | undefined = params.target.labels;
    while (currentLabels) {
      const parentAgentId = getParentAgentIdFromLabels(currentLabels);
      if (!parentAgentId) {
        return false;
      }
      const rawParentServerId = currentLabels[PARENT_SERVER_ID_LABEL];
      const parentServerId =
        typeof rawParentServerId === "string" && rawParentServerId.trim().length > 0
          ? rawParentServerId.trim()
          : params.remoteServerId;
      if (parentAgentId === callerAgentId && parentServerId === params.localServerId) {
        return true;
      }
      if (parentServerId !== params.remoteServerId) {
        return false;
      }
      if (visited.has(parentAgentId)) {
        return false;
      }
      visited.add(parentAgentId);
      currentLabels = (await params.fetchRemoteAgent(parentAgentId))?.labels;
    }
    return false;
  }

  async function assertCanModifyRemoteAgent(params: {
    target: RemoteAgentSummary;
    remoteServerId: string;
    fetchRemoteAgent: (
      agentId: string,
    ) => Promise<{ id: string; labels?: Record<string, string> } | null>;
    requestedModeId: string;
    action: string;
  }): Promise<void> {
    const localServerId = serverId ?? "self";
    const descendant = await isRemoteDescendant({
      target: params.target,
      localServerId,
      remoteServerId: params.remoteServerId,
      fetchRemoteAgent: params.fetchRemoteAgent,
    });
    if (!descendant) {
      throw new PaseoToolInputError(
        `Agent ${callerAgentId} is not allowed to ${params.action} remote agent ${params.target.id}: target must be a descendant agent`,
      );
    }

    const caller = await requireCaller();
    const callerPrivilege = await classifyPrivilege({
      provider: caller.provider,
      cwd: caller.cwd,
      explicitModeId: caller.modeId,
      providerOptions: caller.providerOptions,
      controls: caller.controls,
      runtimeModes: caller.availableModes,
      useDefaultModeFallback: true,
    });
    if (callerPrivilege.isUnattended) {
      return;
    }

    const targetPrivilege = await classifyPrivilege({
      provider: params.target.provider,
      cwd: params.target.cwd,
      explicitModeId: params.requestedModeId,
      providerOptions: undefined,
      runtimeModes: params.target.availableModes,
      useDefaultModeFallback: false,
    });
    const check = checkModeCeiling(callerPrivilege, targetPrivilege);
    if (!check.allowed) {
      throw new PaseoToolInputError(check.reason);
    }
  }

  async function assertCanCreateAgent(params: {
    targetProvider: AgentProvider;
    targetCwd?: string;
    requestedModeId?: string;
    requestedFeatures?: ProviderOptions;
    labels?: Record<string, string>;
  }): Promise<void> {
    assertMutableLabels(params.labels);

    const caller = await requireCaller();

    // Same-provider creation with no explicit mode or features inherits the caller's exact
    // mode and options, so it stays within the caller's ceiling.
    if (
      params.targetProvider === caller.provider &&
      params.requestedModeId === undefined &&
      params.requestedFeatures === undefined
    ) {
      return;
    }

    const callerPrivilege = await classifyPrivilege({
      provider: caller.provider,
      cwd: caller.cwd,
      explicitModeId: caller.modeId,
      providerOptions: caller.providerOptions,
      controls: caller.controls,
      runtimeModes: caller.availableModes,
      useDefaultModeFallback: true,
    });
    if (callerPrivilege.isUnattended) {
      return;
    }

    if (params.targetProvider !== caller.provider && params.requestedModeId === undefined) {
      throw new PaseoToolInputError(
        `Agent caller in constrained mode '${formatModeLabel(callerPrivilege)}' (${caller.provider}) must specify settings.modeId within its ceiling when creating an agent on provider '${params.targetProvider}'`,
      );
    }

    const inheritedOptions =
      caller.provider === params.targetProvider ? caller.providerOptions : undefined;
    const effectiveFeatures = mergeProviderOptions(inheritedOptions, params.requestedFeatures);
    const targetPrivilege = await classifyPrivilege({
      provider: params.targetProvider,
      cwd: params.targetCwd ?? caller.cwd,
      explicitModeId:
        params.requestedModeId ??
        (params.targetProvider === caller.provider ? caller.modeId : null),
      providerOptions: effectiveFeatures,
      useDefaultModeFallback: false,
    });
    const check = checkModeCeiling(callerPrivilege, targetPrivilege);
    if (!check.allowed) {
      throw new PaseoToolInputError(check.reason);
    }
  }

  async function assertCanScheduleAgent(params: {
    provider: AgentProvider;
    cwd: string;
    modeId?: string;
    providerOptions?: ProviderOptions;
  }): Promise<void> {
    const caller = await requireCaller();
    const callerPrivilege = await classifyPrivilege({
      provider: caller.provider,
      cwd: caller.cwd,
      explicitModeId: caller.modeId,
      providerOptions: caller.providerOptions,
      controls: caller.controls,
      runtimeModes: caller.availableModes,
      useDefaultModeFallback: true,
    });
    if (callerPrivilege.isUnattended) {
      return;
    }

    let resolvedModeId: string | undefined = params.modeId;
    let resolvedOptions: ProviderOptions | undefined = params.providerOptions;
    if (typeof providerSnapshotManager.resolveCreateConfig === "function") {
      try {
        const resolved = await providerSnapshotManager.resolveCreateConfig({
          cwd: params.cwd,
          provider: params.provider,
          requestedMode: params.modeId,
          providerOptions: params.providerOptions,
          parent: null,
          unattended: true,
        });
        resolvedModeId = resolved.modeId;
        resolvedOptions = resolved.providerOptions;
      } catch (error) {
        throw new PaseoToolInputError(error instanceof Error ? error.message : String(error));
      }
    }

    if (resolvedModeId === undefined) {
      throw new PaseoToolInputError(
        `Agent caller in constrained mode '${formatModeLabel(callerPrivilege)}' (${caller.provider}) cannot schedule '${params.provider}' without an explicit mode within its ceiling`,
      );
    }

    const targetPrivilege = await classifyPrivilege({
      provider: params.provider,
      cwd: params.cwd,
      explicitModeId: resolvedModeId,
      providerOptions: resolvedOptions,
      useDefaultModeFallback: false,
    });
    const check = checkModeCeiling(callerPrivilege, targetPrivilege);
    if (!check.allowed) {
      throw new PaseoToolInputError(check.reason);
    }
  }

  async function assertCanRespondToPermission(targetAgentId: string): Promise<void> {
    const lineage = await resolveLineage(targetAgentId);
    if (lineage === "self") {
      throw new PaseoToolInputError(
        `Agent ${callerAgentId} cannot respond to its own permission requests`,
      );
    }
    if (lineage !== "descendant") {
      throw new PaseoToolInputError(
        `Agent ${callerAgentId} is not allowed to respond to permissions for agent ${targetAgentId}: target must be a descendant agent`,
      );
    }
  }

  async function filterAgentsForPendingPermissions<
    T extends { id: string; labels?: Record<string, string> },
  >(agents: readonly T[]): Promise<T[]> {
    const visible: T[] = [];
    for (const agent of agents) {
      if ((await resolveLineage(agent.id, agent.labels)) === "descendant") {
        visible.push(agent);
      }
    }
    return visible;
  }

  return {
    assertMutableLabels,
    assertCanModifyAgent,
    assertCanModifyRemoteAgent,
    assertCanCreateAgent,
    assertCanScheduleAgent,
    assertCanRespondToPermission,
    filterAgentsForPendingPermissions,
  };
}
