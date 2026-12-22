import { useRef } from "react";
import type { AgentCapabilityFlags, AgentProvider } from "@getpaseo/protocol/agent-types";
import type { Agent } from "@/stores/session-store";
import type { ViewedTimelineStatus } from "@/timeline/viewed-timeline-sync";

export interface AgentScreenAgent {
  serverId: string;
  id: string;
  provider?: AgentProvider;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  cwd: string;
  workspaceId?: string;
  capabilities?: AgentCapabilityFlags;
  currentModeId?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  runtimeInfo?: {
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
  } | null;
  options?: Agent["options"];
  controls?: Agent["controls"];
  lastError?: string | null;
  projectPlacement?: {
    projectKey?: string;
    projectName?: string;
    checkout?: {
      cwd?: string;
      isGit?: boolean;
    };
  } | null;
}

export type AgentScreenMissingState =
  | { kind: "idle" }
  | { kind: "resolving" }
  | { kind: "not_found"; message: string }
  | { kind: "error"; message: string };

export interface AgentScreenMachineInput {
  agent: AgentScreenAgent | null;
  isArchived: boolean;
  missingAgentState: AgentScreenMissingState;
  isConnected: boolean;
  isConnectionRefused?: boolean;
  isArchivingCurrentAgent: boolean;
  isHistorySyncing: boolean;
  needsAuthoritativeSync: boolean;
  visibilityCatchUpStatus: ViewedTimelineStatus;
  visibilityCatchUpError: string | null;
  continuity: AgentScreenContinuity;
  hasHydratedHistoryBefore: boolean;
}

export type AgentScreenContinuity =
  | { kind: "none" }
  | { kind: "optimistic-create"; agent: AgentScreenAgent };

function hasOptimisticCreateContinuity(input: AgentScreenMachineInput): boolean {
  return input.continuity.kind === "optimistic-create";
}

export interface AgentScreenMachineMemory {
  hasRenderedReady: boolean;
  lastReadyAgent: AgentScreenAgent | null;
  hadInitialSyncFailure: boolean;
}

export type AgentScreenReadySyncState =
  | { status: "idle" }
  | { status: "reconnecting" }
  | {
      status: "catching_up";
      ui: "overlay" | "status" | "silent";
    }
  | { status: "sync_error"; isRetrying: boolean };

/** Why a ready chat has none of its history to show. */
export type UnavailableHistory =
  | { reason: "offline" }
  | { reason: "load-failed"; message: string | null };

export type AgentScreenViewState =
  | {
      tag: "boot";
      reason: "loading" | "resolving";
      source: "none";
    }
  | {
      tag: "not_found";
      message: string;
    }
  | {
      tag: "error";
      message: string;
    }
  | {
      tag: "ready";
      agent: AgentScreenAgent;
      source: "authoritative" | "optimistic" | "stale";
      sync: AgentScreenReadySyncState;
      unavailableHistory: UnavailableHistory | null;
      isArchiving: boolean;
    };

function updateInitialSyncFailureMemory(args: {
  input: AgentScreenMachineInput;
  nextMemory: AgentScreenMachineMemory;
}): void {
  if (args.input.hasHydratedHistoryBefore) {
    args.nextMemory.hadInitialSyncFailure = false;
  }
  if (args.input.missingAgentState.kind === "error" && !args.input.hasHydratedHistoryBefore) {
    args.nextMemory.hadInitialSyncFailure = true;
  }
  if (
    args.input.visibilityCatchUpStatus === "error" &&
    args.input.visibilityCatchUpError &&
    !args.input.hasHydratedHistoryBefore
  ) {
    args.nextMemory.hadInitialSyncFailure = true;
  }
}

function shouldUseOptimisticCreateFlowAgent(input: AgentScreenMachineInput): boolean {
  return (
    input.continuity.kind === "optimistic-create" && (!input.agent || input.agent.status === "idle")
  );
}

function resolveCandidateAgent(args: {
  input: AgentScreenMachineInput;
  useOptimisticCreateFlowAgent: boolean;
}): AgentScreenAgent | null {
  const { input, useOptimisticCreateFlowAgent } = args;
  const continuityAgent =
    input.continuity.kind === "optimistic-create" ? input.continuity.agent : null;
  if (input.agent && useOptimisticCreateFlowAgent && continuityAgent) {
    return { ...input.agent, status: continuityAgent.status };
  }
  return input.agent ?? continuityAgent;
}

function resolveAgentScreenSource(args: {
  useOptimisticCreateFlowAgent: boolean;
  hasAgent: boolean;
  hasOptimisticCreateContinuity: boolean;
}): "authoritative" | "optimistic" | "stale" {
  if (args.useOptimisticCreateFlowAgent) return "optimistic";
  if (args.hasAgent) return "authoritative";
  if (args.hasOptimisticCreateContinuity) return "optimistic";
  return "stale";
}

function resolveCatchingUpUi(args: {
  hasOptimisticCreateContinuity: boolean;
  isFreshnessCheckPending: boolean;
  isVisibilityCatchUpPending: boolean;
  hasHydratedHistoryBefore: boolean;
  hadInitialSyncFailure: boolean;
}): "overlay" | "status" | "silent" {
  if (args.hasOptimisticCreateContinuity) return "silent";
  if (args.hasHydratedHistoryBefore) return args.isFreshnessCheckPending ? "silent" : "status";
  if (args.isVisibilityCatchUpPending) return "overlay";
  if (args.hadInitialSyncFailure) return "silent";
  return "overlay";
}

function resolveAgentScreenSync(args: {
  input: AgentScreenMachineInput;
  hadInitialSyncFailure: boolean;
}): AgentScreenReadySyncState {
  const { input, hadInitialSyncFailure } = args;
  if (
    input.isArchived &&
    input.visibilityCatchUpStatus !== "error" &&
    input.visibilityCatchUpStatus !== "retrying"
  ) {
    return { status: "idle" };
  }
  if (input.isConnectionRefused) {
    return { status: "idle" };
  }
  // A reconnected chat is not back until the daemon answers whether it is current.
  if (
    (!input.isConnected || input.visibilityCatchUpStatus === "reattaching") &&
    !input.isArchived
  ) {
    return { status: "reconnecting" };
  }
  if (input.missingAgentState.kind === "error") {
    return { status: "sync_error", isRetrying: input.visibilityCatchUpStatus === "retrying" };
  }
  if (input.visibilityCatchUpStatus === "error" || input.visibilityCatchUpStatus === "retrying") {
    return { status: "sync_error", isRetrying: input.visibilityCatchUpStatus === "retrying" };
  }
  const isFreshnessCheckPending = input.visibilityCatchUpStatus === "checking";
  const isVisibilityCatchUpPending =
    input.visibilityCatchUpStatus === "pending" || isFreshnessCheckPending;
  if (isVisibilityCatchUpPending || input.needsAuthoritativeSync || input.isHistorySyncing) {
    return {
      status: "catching_up",
      ui: resolveCatchingUpUi({
        hasOptimisticCreateContinuity: hasOptimisticCreateContinuity(input),
        isFreshnessCheckPending,
        isVisibilityCatchUpPending,
        hasHydratedHistoryBefore: input.hasHydratedHistoryBefore,
        hadInitialSyncFailure,
      }),
    };
  }
  return { status: "idle" };
}

function resolveUnavailableHistory(
  input: AgentScreenMachineInput,
  sync: AgentScreenReadySyncState,
): UnavailableHistory | null {
  // A chat being created shows the prompt that created it.
  if (input.hasHydratedHistoryBefore || hasOptimisticCreateContinuity(input)) return null;
  if (sync.status === "reconnecting") return { reason: "offline" };
  if (sync.status !== "sync_error") return null;
  const message =
    input.missingAgentState.kind === "error"
      ? input.missingAgentState.message
      : input.visibilityCatchUpError;
  return { reason: "load-failed", message };
}

export function deriveAgentScreenViewState({
  input,
  memory,
}: {
  input: AgentScreenMachineInput;
  memory: AgentScreenMachineMemory;
}): { state: AgentScreenViewState; memory: AgentScreenMachineMemory } {
  const nextMemory: AgentScreenMachineMemory = {
    hasRenderedReady: memory.hasRenderedReady,
    lastReadyAgent: memory.lastReadyAgent,
    hadInitialSyncFailure: memory.hadInitialSyncFailure,
  };

  updateInitialSyncFailureMemory({ input, nextMemory });

  const useOptimisticCreateFlowAgent = shouldUseOptimisticCreateFlowAgent(input);
  const candidateAgent = resolveCandidateAgent({ input, useOptimisticCreateFlowAgent });

  if (input.missingAgentState.kind === "not_found") {
    return {
      state: {
        tag: "not_found",
        message: input.missingAgentState.message,
      },
      memory: nextMemory,
    };
  }

  if (input.missingAgentState.kind === "error" && !nextMemory.hasRenderedReady) {
    return {
      state: {
        tag: "error",
        message: input.missingAgentState.message,
      },
      memory: nextMemory,
    };
  }

  // With a known agent the chat stays up and reports the failure itself.
  if (
    input.visibilityCatchUpStatus === "error" &&
    input.visibilityCatchUpError &&
    !input.hasHydratedHistoryBefore &&
    !candidateAgent &&
    !nextMemory.hasRenderedReady
  ) {
    return {
      state: {
        tag: "error",
        message: input.visibilityCatchUpError,
      },
      memory: nextMemory,
    };
  }

  if (candidateAgent) {
    nextMemory.hasRenderedReady = true;
    nextMemory.lastReadyAgent = candidateAgent;
  }

  const displayAgent =
    candidateAgent ?? (nextMemory.hasRenderedReady ? nextMemory.lastReadyAgent : null);
  if (!displayAgent) {
    return {
      state: {
        tag: "boot",
        reason: input.missingAgentState.kind === "resolving" ? "resolving" : "loading",
        source: "none",
      },
      memory: nextMemory,
    };
  }

  const source = resolveAgentScreenSource({
    useOptimisticCreateFlowAgent,
    hasAgent: Boolean(input.agent),
    hasOptimisticCreateContinuity: hasOptimisticCreateContinuity(input),
  });

  const sync = resolveAgentScreenSync({
    input,
    hadInitialSyncFailure: nextMemory.hadInitialSyncFailure,
  });

  return {
    state: {
      tag: "ready",
      agent: displayAgent,
      source,
      sync,
      unavailableHistory: resolveUnavailableHistory(input, sync),
      isArchiving: input.isArchivingCurrentAgent,
    },
    memory: nextMemory,
  };
}

export function useAgentScreenStateMachine({
  routeKey,
  input,
}: {
  routeKey: string;
  input: AgentScreenMachineInput;
}): AgentScreenViewState {
  const routeKeyRef = useRef(routeKey);
  const memoryRef = useRef<AgentScreenMachineMemory>({
    hasRenderedReady: false,
    lastReadyAgent: null,
    hadInitialSyncFailure: false,
  });

  if (routeKeyRef.current !== routeKey) {
    routeKeyRef.current = routeKey;
    memoryRef.current = {
      hasRenderedReady: false,
      lastReadyAgent: null,
      hadInitialSyncFailure: false,
    };
  }

  const result = deriveAgentScreenViewState({
    input,
    memory: memoryRef.current,
  });
  memoryRef.current = result.memory;
  return result.state;
}
