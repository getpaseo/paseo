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

interface AgentRecordSummary {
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
  labels?: Record<string, string>;
}

export interface SelfModeChange {
  agentId: string;
  modeId?: string;
  featurePatch?: ProviderOptions;
}

export interface CreateAgentCallerPolicyInput {
  callerAgentId?: string;
  serverId?: string;
  agentManager: Pick<AgentManager, "getAgent" | "effectiveOptionsFor">;
  agentStorage: Pick<AgentStorage, "get">;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "classifyMode">;
}

/**
 * The invariants the daemon owns for an agent calling Paseo tools. Which providers, modes, and
 * other agents a caller may act on is the caller's harness decision, as it is for any shell tool.
 */
export interface AgentCallerPolicy {
  /** Rejects caller-supplied labels in the reserved `paseo.*` namespace. */
  assertMutableLabels(labels: Record<string, string> | undefined): void;

  /** Returns whether the target agent is a descendant of the caller (excluding self). */
  isDescendant(target: LineageTarget): Promise<boolean>;

  /** Rejects the action unless the target is a descendant of the caller (excluding self). */
  assertDescendant(target: LineageTarget, action: string): Promise<void>;

  /**
   * When the caller targets itself, rejects a mode or option change that is more permissive
   * than its current mode. Changes to other agents pass through.
   */
  assertSelfWithinCeiling(change: SelfModeChange): Promise<void>;
}

function isReservedAgentLabel(label: string): boolean {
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
  async assertDescendant() {},
  async assertSelfWithinCeiling() {},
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

  function assertMutableLabels(labels: Record<string, string> | undefined): void {
    if (!labels) return;
    const reserved = Object.keys(labels).filter(isReservedAgentLabel);
    if (reserved.length > 0) {
      throw new PaseoToolInputError(
        `Agent callers cannot write reserved Paseo labels: ${reserved.join(", ")}`,
      );
    }
  }

  async function lineageOf(target: LineageTarget): Promise<AgentCallerLineage> {
    return resolveAgentLineage({
      caller: callerAddress,
      target: { serverId: localServerId, agentId: target.agentId },
      targetLabels: target.labels,
      lookupLabels: async (address) =>
        address.serverId === localServerId
          ? (await lookupLocalAgent(address.agentId))?.labels
          : undefined,
    });
  }

  async function isDescendant(target: LineageTarget): Promise<boolean> {
    return (await lineageOf(target)) === "descendant";
  }

  async function assertDescendant(target: LineageTarget, action: string): Promise<void> {
    const lineage = await lineageOf(target);
    if (lineage === "self") {
      throw new PaseoToolInputError(`Agent ${callerAgentId} cannot ${action} itself`);
    }
    if (lineage !== "descendant") {
      throw new PaseoToolInputError(
        `Agent ${callerAgentId} is not allowed to ${action} agent ${target.agentId}: target must be a descendant agent`,
      );
    }
  }

  async function assertSelfWithinCeiling(change: SelfModeChange): Promise<void> {
    if (change.agentId !== callerAgentId) return;
    if (change.modeId === undefined && change.featurePatch === undefined) return;
    const caller = await lookupLocalAgent(callerAgentId);
    if (!caller) throw new PaseoToolInputError(`Agent ${callerAgentId} not found`);
    const current = classifyAgent(caller, { useDefaultModeFallback: true });
    if (current.isUnattended) return;

    const providerOptions = applyEffectiveOptionPatch(
      caller.provider,
      caller.providerOptions,
      change.featurePatch,
    );
    if (change.modeId !== undefined) {
      const check = checkModeCeiling(
        current,
        classifyAgent(caller, { modeId: change.modeId, providerOptions }),
      );
      if (!check.allowed) throw new PaseoToolInputError(check.reason);
      return;
    }
    if (classifyAgent(caller, { providerOptions }).isUnattended) {
      throw new PaseoToolInputError(
        `Agent caller in mode '${formatModePrivilegeLabel(current)}' (${caller.provider}) cannot enable unattended options on itself`,
      );
    }
  }

  return { assertMutableLabels, isDescendant, assertDescendant, assertSelfWithinCeiling };
}
