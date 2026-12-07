import type { AgentAddress } from "@getpaseo/protocol/addresses";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import type { ProviderOptions } from "@getpaseo/protocol/agent-types";

import type { AgentManager, ManagedAgent } from "./agent-manager.js";
import type { AgentMode, AgentOptionControl, AgentProvider } from "./agent-sdk-types.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import {
  checkModeCeiling,
  formatModePrivilegeLabel,
  type AgentModePrivilege,
} from "./create-agent-mode.js";
import { applyProviderOptionsPatch } from "./option-controls.js";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { PaseoToolInputError } from "./tools/types.js";

const RESERVED_AGENT_LABEL_PREFIX = "paseo.";

export type AgentCallerLineage = "self" | "descendant" | "unrelated";
export type AgentLineageScope = "descendant" | "self-or-descendant";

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

export interface LineageTarget {
  agentId: string;
  serverId?: string;
  labels?: Record<string, string>;
  lookupLabels?: (address: AgentAddress) => Promise<Record<string, string> | undefined>;
}

export type CeilingTarget =
  | {
      agentId: string;
      modeId?: string;
      featurePatch?: ProviderOptions;
    }
  | {
      provider: AgentProvider;
      cwd?: string;
      modeId?: string;
      inheritedProviderOptions?: ProviderOptions;
      providerOptions?: ProviderOptions;
      availableModes?: readonly AgentMode[];
      /** The target runs on another host, so this host's catalog must not be loaded to rank it. */
      isRemote?: boolean;
      /** When true, omitting modeId on the same provider inherits caller's mode. */
      inheritFromSameProvider?: boolean;
      /** When true, resolves the target config under `unattended: true` before checking ceiling. */
      resolveUnattended?: boolean;
    };

export interface CreateAgentCallerPolicyInput {
  callerAgentId?: string;
  serverId?: string;
  agentManager: Pick<AgentManager, "getAgent" | "effectiveOptionsFor">;
  agentStorage: Pick<AgentStorage, "get">;
  providerSnapshotManager: Pick<
    ProviderSnapshotManager,
    "classifyMode" | "listModes" | "resolveCreateConfig"
  >;
}

export interface AgentCallerPolicy {
  /** Rejects caller-supplied labels in the reserved `paseo.*` namespace. */
  assertMutableLabels(labels: Record<string, string> | undefined): void;

  /** Returns whether the target agent is a descendant of the caller (excluding self). */
  isDescendant(target: LineageTarget): Promise<boolean>;

  /** Enforces `descendant` or `self-or-descendant` lineage against a local or remote target. */
  assertLineage(target: LineageTarget, scope: AgentLineageScope, action: string): Promise<void>;

  /** Enforces the caller's mode and unattended-option ceiling against a target agent or config. */
  assertWithinCeiling(target: CeilingTarget): Promise<void>;
}

export function isReservedAgentLabel(label: string): boolean {
  return label.trim().toLowerCase().startsWith(RESERVED_AGENT_LABEL_PREFIX);
}

export async function resolveAgentLineage(input: {
  caller: AgentAddress;
  target: AgentAddress;
  targetLabels?: Record<string, string>;
  lookupLabels: (address: AgentAddress) => Promise<Record<string, string> | undefined>;
}): Promise<AgentCallerLineage> {
  if (
    input.target.serverId === input.caller.serverId &&
    input.target.agentId === input.caller.agentId
  ) {
    return "self";
  }
  const visited = new Set<string>([`${input.target.serverId}:${input.target.agentId}`]);
  let current = input.target;
  let labels = input.targetLabels ?? (await input.lookupLabels(current));
  while (labels) {
    const parent = getParentAddressFromLabels(labels, current.serverId);
    if (!parent) return "unrelated";
    if (parent.serverId === input.caller.serverId && parent.agentId === input.caller.agentId) {
      return "descendant";
    }
    const key = `${parent.serverId}:${parent.agentId}`;
    if (visited.has(key)) return "unrelated";
    visited.add(key);
    current = parent;
    labels = await input.lookupLabels(current);
  }
  return "unrelated";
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

function summarizeStoredAgent(
  record: StoredAgentRecord,
  providerOptions: ProviderOptions | undefined,
): AgentRecordSummary {
  return {
    id: record.id,
    provider: record.provider,
    cwd: record.cwd,
    labels: record.labels,
    modeId: record.lastModeId ?? record.config?.modeId ?? null,
    providerOptions,
    controls: record.controls,
    availableModes: undefined,
  };
}

const OWNER_POLICY: AgentCallerPolicy = {
  assertMutableLabels() {},
  async isDescendant() {
    return true;
  },
  async assertLineage() {},
  async assertWithinCeiling() {},
};

export function createAgentCallerPolicy(input: CreateAgentCallerPolicyInput): AgentCallerPolicy {
  const { callerAgentId, agentManager, agentStorage, providerSnapshotManager } = input;
  if (!callerAgentId) return OWNER_POLICY;

  const localServerId = input.serverId ?? "self";
  const callerAddress: AgentAddress = { serverId: localServerId, agentId: callerAgentId };

  function effectiveOptions(
    provider: AgentProvider,
    own: ProviderOptions | undefined,
  ): ProviderOptions | undefined {
    const resolved = agentManager.effectiveOptionsFor(provider, own);
    return Object.keys(resolved).length > 0 ? resolved : undefined;
  }

  function applyEffectiveOptionPatch(
    provider: AgentProvider,
    currentEffective: ProviderOptions | undefined,
    patch: ProviderOptions | undefined,
  ): ProviderOptions | undefined {
    if (!patch) return currentEffective;
    const nonNull = Object.fromEntries(Object.entries(patch).filter(([, value]) => value != null));
    const resolved = agentManager.effectiveOptionsFor(provider, nonNull);
    const sent = Object.fromEntries(Object.keys(patch).map((key) => [key, resolved[key] ?? null]));
    const next = applyProviderOptionsPatch({ options: currentEffective, patch: sent });
    return Object.keys(next).length > 0 ? next : undefined;
  }

  async function lookupLocalAgent(agentId: string): Promise<AgentRecordSummary | null> {
    const live = agentManager.getAgent(agentId);
    if (live) return summarizeLiveAgent(live);
    const stored = await agentStorage.get(agentId);
    if (!stored) return null;
    return summarizeStoredAgent(
      stored,
      effectiveOptions(stored.provider, stored.config?.providerOptions ?? undefined),
    );
  }

  function classifyAgent(
    agent: AgentRecordSummary,
    overrides: {
      modeId?: string | null;
      providerOptions?: ProviderOptions;
      useDefaultModeFallback?: boolean;
    } = {},
  ): AgentModePrivilege {
    return providerSnapshotManager.classifyMode({
      provider: agent.provider,
      cwd: agent.cwd,
      modeId: overrides.modeId !== undefined ? overrides.modeId : agent.modeId,
      providerOptions:
        overrides.providerOptions !== undefined ? overrides.providerOptions : agent.providerOptions,
      controls: agent.controls,
      availableModes: agent.availableModes,
      useDefaultModeFallback: overrides.useDefaultModeFallback,
    });
  }

  async function requireCaller(): Promise<{
    agent: AgentRecordSummary;
    privilege: AgentModePrivilege;
  }> {
    const agent = await lookupLocalAgent(callerAgentId!);
    if (!agent) throw new PaseoToolInputError(`Parent agent ${callerAgentId} not found`);
    return { agent, privilege: classifyAgent(agent, { useDefaultModeFallback: true }) };
  }

  async function lineageOf(target: LineageTarget): Promise<AgentCallerLineage> {
    const targetServerId = target.serverId ?? localServerId;
    return resolveAgentLineage({
      caller: callerAddress,
      target: { serverId: targetServerId, agentId: target.agentId },
      targetLabels: target.labels,
      lookupLabels: async (address) =>
        address.serverId === localServerId
          ? (await lookupLocalAgent(address.agentId))?.labels
          : target.lookupLabels?.(address),
    });
  }

  function assertMutableLabels(labels: Record<string, string> | undefined): void {
    if (!labels) return;
    const reserved = Object.keys(labels).filter(isReservedAgentLabel);
    if (reserved.length > 0) {
      throw new PaseoToolInputError(
        `Agent callers cannot write reserved Paseo labels: ${reserved.join(", ")}`,
      );
    }
  }

  async function isDescendant(target: LineageTarget): Promise<boolean> {
    return (await lineageOf(target)) === "descendant";
  }

  async function assertLineage(
    target: LineageTarget,
    scope: AgentLineageScope,
    action: string,
  ): Promise<void> {
    const lineage = await lineageOf(target);
    if (scope === "descendant") {
      if (lineage === "self") {
        throw new PaseoToolInputError(`Agent ${callerAgentId} cannot ${action} itself`);
      }
      if (lineage !== "descendant") {
        throw new PaseoToolInputError(
          `Agent ${callerAgentId} is not allowed to ${action} agent ${target.agentId}: target must be a descendant agent`,
        );
      }
      return;
    }
    if (lineage === "unrelated") {
      throw new PaseoToolInputError(
        `Agent ${callerAgentId} is not allowed to ${action} agent ${target.agentId}: target must be the caller or a descendant agent`,
      );
    }
  }

  function assertAllowed(caller: AgentModePrivilege, target: AgentModePrivilege): void {
    const check = checkModeCeiling(caller, target);
    if (!check.allowed) throw new PaseoToolInputError(check.reason);
  }

  async function assertTargetWithinCeiling(
    callerPrivilege: AgentModePrivilege,
    targetConfig: Parameters<ProviderSnapshotManager["classifyMode"]>[0],
    options: { isRemote?: boolean } = {},
  ): Promise<void> {
    let targetPrivilege = providerSnapshotManager.classifyMode(targetConfig);
    // classifyMode reads only catalogs already loaded for this cwd, and plugin providers define no
    // static modes, so load the catalog before refusing a mode as unclassified.
    if (
      !options.isRemote &&
      targetPrivilege.rank === null &&
      !checkModeCeiling(callerPrivilege, targetPrivilege).allowed
    ) {
      targetPrivilege = providerSnapshotManager.classifyMode({
        ...targetConfig,
        availableModes: await providerSnapshotManager.listModes({
          provider: targetConfig.provider,
          cwd: targetConfig.cwd,
          wait: true,
        }),
      });
    }
    assertAllowed(callerPrivilege, targetPrivilege);
  }

  async function assertExistingAgentCeiling(
    target: Extract<CeilingTarget, { agentId: string }>,
  ): Promise<void> {
    if (target.modeId === undefined && target.featurePatch === undefined) return;
    const { agent: caller, privilege: callerPrivilege } = await requireCaller();
    if (callerPrivilege.isUnattended) return;

    const existing = target.agentId === caller.id ? caller : await lookupLocalAgent(target.agentId);
    if (!existing) throw new PaseoToolInputError(`Agent ${target.agentId} not found`);

    const mergedFeatures = applyEffectiveOptionPatch(
      existing.provider,
      existing.providerOptions,
      target.featurePatch,
    );
    if (target.modeId !== undefined) {
      await assertTargetWithinCeiling(callerPrivilege, {
        provider: existing.provider,
        cwd: existing.cwd,
        modeId: target.modeId,
        providerOptions: mergedFeatures,
        controls: existing.controls,
        availableModes: existing.availableModes,
      });
      return;
    }

    if (
      !classifyAgent(existing).isUnattended &&
      classifyAgent(existing, { providerOptions: mergedFeatures }).isUnattended
    ) {
      throw new PaseoToolInputError(
        `Agent caller in mode '${formatModePrivilegeLabel(callerPrivilege)}' (${caller.provider}) cannot enable unattended options on '${existing.provider}'`,
      );
    }
  }

  async function resolveScheduleConfig(
    callerPrivilege: AgentModePrivilege,
    provider: AgentProvider,
    cwd: string,
    modeId: string | undefined,
    providerOptions: ProviderOptions | undefined,
  ): Promise<{ modeId: string; providerOptions: ProviderOptions | undefined }> {
    let resolvedModeId = modeId;
    let resolvedOptions = providerOptions;
    try {
      const resolved = await providerSnapshotManager.resolveCreateConfig({
        cwd,
        provider,
        requestedMode: modeId,
        providerOptions,
        parent: null,
        unattended: true,
      });
      resolvedModeId = resolved.modeId;
      resolvedOptions = resolved.providerOptions;
    } catch (error) {
      throw new PaseoToolInputError(error instanceof Error ? error.message : String(error));
    }
    if (resolvedModeId === undefined) {
      throw new PaseoToolInputError(
        `Agent caller in constrained mode '${formatModePrivilegeLabel(callerPrivilege)}' (${callerPrivilege.provider}) cannot schedule '${provider}' without a classified mode within its ceiling; this requires the user or an unattended caller`,
      );
    }
    return { modeId: resolvedModeId, providerOptions: resolvedOptions };
  }

  async function assertWithinCeiling(target: CeilingTarget): Promise<void> {
    if ("agentId" in target) {
      await assertExistingAgentCeiling(target);
      return;
    }

    const { agent: caller, privilege: callerPrivilege } = await requireCaller();
    if (callerPrivilege.isUnattended) return;

    const sameProvider = target.provider === caller.provider;
    const cwd = target.cwd ?? caller.cwd;
    let modeId = target.modeId;
    const requestedOwn =
      target.inheritedProviderOptions || target.providerOptions
        ? applyProviderOptionsPatch({
            options: target.inheritedProviderOptions,
            patch: target.providerOptions ?? {},
          })
        : undefined;
    let providerOptions = requestedOwn;

    if (target.resolveUnattended) {
      ({ modeId, providerOptions } = await resolveScheduleConfig(
        callerPrivilege,
        target.provider,
        cwd,
        modeId,
        requestedOwn,
      ));
    } else if (target.inheritFromSameProvider && modeId === undefined) {
      if (!sameProvider) {
        throw new PaseoToolInputError(
          `Pass an explicit mode in settings.modeId within the caller's mode ceiling when creating an agent on provider '${target.provider}' (caller is in '${formatModePrivilegeLabel(callerPrivilege)}' on '${caller.provider}'; providers without modes require the user or an unattended caller)`,
        );
      }
      modeId = caller.modeId ?? undefined;
    }

    const resolvedOptions =
      target.inheritFromSameProvider || target.resolveUnattended
        ? effectiveOptions(target.provider, providerOptions)
        : providerOptions;

    await assertTargetWithinCeiling(
      callerPrivilege,
      {
        provider: target.provider,
        cwd,
        modeId: modeId ?? null,
        providerOptions: resolvedOptions,
        availableModes: target.availableModes,
      },
      { isRemote: target.isRemote },
    );
  }

  return { assertMutableLabels, isDescendant, assertLineage, assertWithinCeiling };
}
