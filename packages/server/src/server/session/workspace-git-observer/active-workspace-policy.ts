import { resolve } from "node:path";
import type { WorkspaceStateBucket } from "@getpaseo/protocol/agent-state-bucket";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import {
  compareWorkspaceObservationPriority,
  latestWorkspaceActivityMs,
  type WorkspaceObservationPriorityInput,
} from "../../workspace-directory.js";

export const ACTIVE_WORKSPACE_POLICY_DEFAULTS = {
  /** Explicit checkout/mutation demand keeps a workspace active this long without focus. */
  demandLeaseMs: 5 * 60_000,
  /** Unpinned idle ("done") workspaces stay eligible for live watching within this window. */
  recencyWindowMs: 24 * 60 * 60_000,
  /** Hard ceiling on non-demanded ambient workspaces watched per session. */
  maxAmbientObserved: 20,
} as const;

export interface ActiveWorkspaceCandidate extends WorkspaceObservationPriorityInput {
  id: string;
  workspaceDirectory: string;
  workspaceKind: WorkspaceDescriptorPayload["workspaceKind"];
}

export interface ActiveWorkspacePolicyConfig {
  recencyWindowMs: number;
  maxAmbientObserved: number;
}

export interface ActiveWorkspaceSelectionInput {
  candidates: Iterable<ActiveWorkspaceCandidate>;
  /** Tier 1: directly viewed, subscribed, or recently demanded workspace IDs. */
  demandedWorkspaceIds: ReadonlySet<string>;
  /** Tier 1: directly subscribed or recently demanded workspace directories (resolved paths). */
  demandedCwds?: ReadonlySet<string>;
  nowMs: number;
  config?: ActiveWorkspacePolicyConfig;
}

const LIVE_STATUS_BUCKETS: ReadonlySet<WorkspaceStateBucket> = new Set([
  "needs_input",
  "failed",
  "running",
  "waiting",
  "attention",
]);

function isCandidateDemanded(
  candidate: ActiveWorkspaceCandidate,
  demandedWorkspaceIds: ReadonlySet<string>,
  demandedCwds: ReadonlySet<string> | undefined,
): boolean {
  if (demandedWorkspaceIds.has(candidate.id)) {
    return true;
  }
  if (!demandedCwds || demandedCwds.size === 0) {
    return false;
  }
  return demandedCwds.has(resolve(candidate.workspaceDirectory));
}

function hasLiveWorkspaceStatus(candidate: ActiveWorkspaceCandidate): boolean {
  return candidate.status !== undefined && LIVE_STATUS_BUCKETS.has(candidate.status);
}

/**
 * Selects which workspaces should be live-observed for Git and paseo.json changes.
 *
 * Tier 1 (Directly Demanded, uncapped): focused, subscribed, or holding an unexpired demand lease.
 * Tier 2 (Ambient Working Set, hard-capped): non-background workspaces that are pinned, in a live
 * non-idle status bucket, or active within `recencyWindowMs`, ranked by observation priority.
 * Everything else is idle and remains unwatched until demanded or made active again.
 */
export function selectObservedWorkspaces(
  input: ActiveWorkspaceSelectionInput,
): ActiveWorkspaceCandidate[] {
  const {
    demandedWorkspaceIds,
    demandedCwds,
    nowMs,
    config = ACTIVE_WORKSPACE_POLICY_DEFAULTS,
  } = input;
  const recencyCutoffMs = nowMs - config.recencyWindowMs;

  const demanded: ActiveWorkspaceCandidate[] = [];
  const ambient: ActiveWorkspaceCandidate[] = [];
  const seen = new Set<string>();

  for (const candidate of input.candidates) {
    if (seen.has(candidate.id)) {
      continue;
    }
    seen.add(candidate.id);

    if (isCandidateDemanded(candidate, demandedWorkspaceIds, demandedCwds)) {
      demanded.push(candidate);
      continue;
    }

    if (candidate.background) {
      continue;
    }

    const isPinned = Boolean(candidate.pinnedAt);
    const isRecent = latestWorkspaceActivityMs(candidate) >= recencyCutoffMs;
    if (hasLiveWorkspaceStatus(candidate) || isPinned || isRecent) {
      ambient.push(candidate);
    }
  }

  demanded.sort(compareWorkspaceObservationPriority);
  ambient.sort(compareWorkspaceObservationPriority);

  return [...demanded, ...ambient.slice(0, Math.max(0, config.maxAmbientObserved))];
}

/**
 * Returns the earliest timestamp at which any currently selected ambient workspace will age out
 * of the recency window, or null when no selected workspace depends on recency alone.
 */
export function nextAmbientRecencyExpiryMs(input: {
  selected: Iterable<ActiveWorkspaceCandidate>;
  demandedWorkspaceIds: ReadonlySet<string>;
  demandedCwds?: ReadonlySet<string>;
  config?: Pick<ActiveWorkspacePolicyConfig, "recencyWindowMs">;
}): number | null {
  const recencyWindowMs =
    input.config?.recencyWindowMs ?? ACTIVE_WORKSPACE_POLICY_DEFAULTS.recencyWindowMs;
  let earliestExpiryMs: number | null = null;

  for (const candidate of input.selected) {
    if (isCandidateDemanded(candidate, input.demandedWorkspaceIds, input.demandedCwds)) {
      continue;
    }
    if (candidate.pinnedAt || hasLiveWorkspaceStatus(candidate)) {
      continue;
    }
    const activityMs = latestWorkspaceActivityMs(candidate);
    if (!Number.isFinite(activityMs)) {
      continue;
    }
    const expiresAtMs = activityMs + recencyWindowMs;
    if (earliestExpiryMs === null || expiresAtMs < earliestExpiryMs) {
      earliestExpiryMs = expiresAtMs;
    }
  }

  return earliestExpiryMs;
}
