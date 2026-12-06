import {
  AGENT_MODE_PERMISSION_TIERS,
  type AgentCreateConfigParent,
  type AgentCreateConfigUnattendedInput,
  type AgentMode,
  type AgentModePermissionTier,
  type AgentProvider,
  type ResolveAgentCreateConfigInput,
  type ResolveAgentCreateConfigResult,
} from "./agent-sdk-types.js";

export interface ResolveCreateAgentModeInput {
  requestedMode: string | undefined;
  targetProvider: AgentProvider;
  parent: AgentCreateConfigParent | null;
  unattended: boolean;
  // `undefined` = target provider's modes unknown: explicit modes pass through
  // unvalidated, but cross-provider inheritance is still refused.
  // `[]` = target provider explicitly has no modes: use its default behavior.
  availableModes: string[] | undefined;
  // Target provider's own unattended mode id, if it has one. Used to bridge
  // unattended parents into unattended children across providers.
  targetUnattendedMode: string | undefined;
}

function listModes(modes: string[] | undefined): string {
  if (modes === undefined) {
    return "unknown";
  }
  return modes.length > 0 ? modes.join(", ") : "(none)";
}

function isUnattendedCreateConfigParent(parent: AgentCreateConfigParent): boolean {
  return parent.isUnattended;
}

function formatCreateConfigParentMode(parent: AgentCreateConfigParent): string {
  return parent.modeId ?? "<none>";
}

function formatCreateConfigParentSource(parent: AgentCreateConfigParent): string {
  return `caller (provider '${parent.provider}')`;
}

export function resolveAndValidateCreateAgentMode(
  input: ResolveCreateAgentModeInput,
): string | undefined {
  const { requestedMode, targetProvider, parent, availableModes } = input;

  if (requestedMode !== undefined) {
    if (availableModes !== undefined && !availableModes.includes(requestedMode)) {
      throw new Error(
        `Invalid mode '${requestedMode}' for provider '${targetProvider}'. Available modes: ${listModes(availableModes)}`,
      );
    }
    return requestedMode;
  }

  if (!parent) {
    if (input.unattended && input.targetUnattendedMode !== undefined) {
      return input.targetUnattendedMode;
    }
    return undefined;
  }

  if (parent.provider === targetProvider) {
    return parent.modeId ?? undefined;
  }

  if (
    (input.unattended || isUnattendedCreateConfigParent(parent)) &&
    input.targetUnattendedMode !== undefined
  ) {
    return input.targetUnattendedMode;
  }

  if (availableModes?.length === 0) {
    return undefined;
  }

  throw new Error(
    `cannot inherit mode '${formatCreateConfigParentMode(parent)}' from ${formatCreateConfigParentSource(parent)} for new agent (provider '${targetProvider}'). Pass an explicit mode in settings.modeId. Available modes for '${targetProvider}': ${listModes(availableModes)}`,
  );
}

export function resolveDefaultAgentCreateConfig(
  input: ResolveAgentCreateConfigInput,
): ResolveAgentCreateConfigResult {
  const availableModeIds = input.availableModes?.map((mode) => mode.id);
  return {
    modeId: resolveAndValidateCreateAgentMode({
      requestedMode: input.requestedMode,
      targetProvider: input.provider,
      parent: input.parent,
      unattended: input.unattended,
      availableModes: availableModeIds,
      targetUnattendedMode: input.availableModes?.find(isUnattendedMode)?.id,
    }),
    providerOptions: input.providerOptions,
  };
}

export function isDefaultAgentCreateConfigUnattended(
  input: AgentCreateConfigUnattendedInput,
): boolean {
  if (input.modeId === null) {
    return false;
  }
  return input.availableModes.some((mode) => mode.id === input.modeId && isUnattendedMode(mode));
}

export type AgentModeRank = 1 | 2 | 3 | 4;

const MODE_PERMISSION_TIER_RANK: Readonly<Record<AgentModePermissionTier, AgentModeRank>> =
  Object.fromEntries(
    AGENT_MODE_PERMISSION_TIERS.map((tier, index) => [tier, (index + 1) as AgentModeRank]),
  ) as Record<AgentModePermissionTier, AgentModeRank>;

function isPermissionTier(value: string | undefined): value is AgentModePermissionTier {
  return value !== undefined && Object.hasOwn(MODE_PERMISSION_TIER_RANK, value);
}

function resolveModePermissionTier(mode: AgentMode | undefined): AgentModePermissionTier | null {
  if (!mode) return null;
  if (isPermissionTier(mode.permissionTier)) {
    return mode.permissionTier;
  }
  // COMPAT(permissionTier): added in v0.19.3, remove after 2027-06-06 once external
  // provider plugins declare explicit `permissionTier` on their modes.
  if (isPermissionTier(mode.colorTier)) {
    return mode.colorTier;
  }
  return null;
}

/**
 * Combines runtime/session modes with definition/catalog modes so runtime entries
 * keep their dynamic fields while inheriting static metadata (`icon`, `colorTier`,
 * `permissionTier`, `isUnattended`) from provider definitions.
 */
export function mergeAgentModeMetadata(
  primary: readonly AgentMode[] | undefined,
  secondary: readonly AgentMode[] | undefined,
): AgentMode[] {
  const byId = new Map<string, AgentMode>();
  for (const mode of secondary ?? []) {
    byId.set(mode.id, mode);
  }
  const merged: AgentMode[] = [];
  for (const mode of primary ?? []) {
    const fallback = byId.get(mode.id);
    merged.push(
      fallback
        ? {
            ...mode,
            ...(mode.icon !== undefined || fallback.icon !== undefined
              ? { icon: mode.icon ?? fallback.icon }
              : {}),
            ...(mode.colorTier !== undefined || fallback.colorTier !== undefined
              ? { colorTier: mode.colorTier ?? fallback.colorTier }
              : {}),
            ...(mode.permissionTier !== undefined || fallback.permissionTier !== undefined
              ? { permissionTier: mode.permissionTier ?? fallback.permissionTier }
              : {}),
            ...(mode.isUnattended !== undefined || fallback.isUnattended !== undefined
              ? { isUnattended: mode.isUnattended ?? fallback.isUnattended }
              : {}),
          }
        : mode,
    );
    byId.delete(mode.id);
  }
  for (const remaining of byId.values()) {
    merged.push(remaining);
  }
  return merged;
}

export interface AgentModePrivilege {
  provider: AgentProvider;
  explicitModeId: string | null;
  modeId: string | null;
  isUnattended: boolean;
  rank: AgentModeRank | null;
}

export function classifyModePrivilege(input: {
  provider: AgentProvider;
  modeId: string | null;
  isUnattended: boolean;
  availableModes: readonly AgentMode[];
  defaultModeId?: string | null;
}): AgentModePrivilege {
  if (input.isUnattended) {
    return {
      provider: input.provider,
      explicitModeId: input.modeId,
      modeId: input.modeId,
      isUnattended: true,
      rank: MODE_PERMISSION_TIER_RANK.dangerous,
    };
  }
  let effectiveModeId = input.modeId;
  if (effectiveModeId === null && input.defaultModeId) {
    const defaultMode = input.availableModes.find((mode) => mode.id === input.defaultModeId);
    // Never infer unattended status from an unset mode; only inherit a constrained baseline.
    if (defaultMode && defaultMode.isUnattended !== true) {
      effectiveModeId = defaultMode.id;
    }
  }
  const matched = effectiveModeId
    ? input.availableModes.find((mode) => mode.id === effectiveModeId)
    : undefined;
  const permissionTier = resolveModePermissionTier(matched);
  const rank = permissionTier ? MODE_PERMISSION_TIER_RANK[permissionTier] : null;
  return {
    provider: input.provider,
    explicitModeId: input.modeId,
    modeId: effectiveModeId,
    isUnattended: false,
    rank,
  };
}

export function formatModePrivilegeLabel(privilege: AgentModePrivilege): string {
  return privilege.modeId ?? privilege.explicitModeId ?? "<default>";
}

export function checkModeCeiling(
  caller: AgentModePrivilege,
  target: AgentModePrivilege,
): { allowed: true } | { allowed: false; reason: string } {
  if (caller.isUnattended) return { allowed: true };
  if (target.isUnattended) {
    return {
      allowed: false,
      reason: `Agent caller in mode '${formatModePrivilegeLabel(caller)}' (${caller.provider}) cannot set unattended mode or options for '${target.provider}'`,
    };
  }
  if (target.modeId === null) return { allowed: true };
  if (
    caller.provider === target.provider &&
    caller.explicitModeId !== null &&
    caller.explicitModeId === target.modeId
  ) {
    return { allowed: true };
  }
  if (caller.rank !== null && target.rank !== null) {
    return target.rank <= caller.rank
      ? { allowed: true }
      : {
          allowed: false,
          reason: `Agent caller in mode '${formatModePrivilegeLabel(caller)}' (${caller.provider}) cannot set more permissive mode '${target.modeId}' (${target.provider})`,
        };
  }
  return {
    allowed: false,
    reason: `Agent caller in constrained mode '${formatModePrivilegeLabel(caller)}' (${caller.provider}) cannot switch to unclassified mode '${target.modeId}' (${target.provider})`,
  };
}

function isUnattendedMode(mode: AgentMode): boolean {
  return mode.isUnattended === true;
}
