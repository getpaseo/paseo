import { useEffect } from "react";
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { create } from "zustand";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export interface ActiveRefusalHostScope {
  id: number;
  serverId: string;
}

export interface ManualRefusalSheetOpen {
  serverId: string;
  episode: number;
  /** Open on the password form rather than the refusal's own first step. */
  preferPassword: boolean;
}

export interface FailedRefusalSheetAction {
  serverId: string;
  message: string;
  rejection: DaemonHelloRejection;
  connectionEpoch: number;
}

export interface HostRefusalSnapshotSummary {
  rejection: DaemonHelloRejection | null;
  episode: number;
  connectionEpoch?: number;
  isOnline?: boolean;
}

export interface HostRefusalSheetState {
  activeScopes: ActiveRefusalHostScope[];
  manualOpen: ManualRefusalSheetOpen | null;
  submittingServerId: string | null;
  failedAction: FailedRefusalSheetAction | null;
  dismissedEpisodes: Record<string, number>;
}

export interface ResolveHostRefusalSheetTargetInput {
  activeServerId: string | null;
  activeSnapshot: HostRefusalSnapshotSummary;
  manualOpen: ManualRefusalSheetOpen | null;
  manualSnapshot: HostRefusalSnapshotSummary;
  submittingServerId: string | null;
  submittingSnapshot: HostRefusalSnapshotSummary;
  failedAction: FailedRefusalSheetAction | null;
  failedSnapshot: HostRefusalSnapshotSummary;
  dismissedEpisodes: Readonly<Record<string, number>>;
  hasPendingConfirmation: boolean;
}

export interface HostRefusalSheetTarget {
  serverId: string;
  rejection: DaemonHelloRejection | null;
  episode: number;
  isManual: boolean;
  /** The sheet starts on the password form even when the refusal leads with an invite. */
  preferPassword: boolean;
  actionErrorMessage: string | null;
}

let nextScopeId = 1;

function createInitialState(): HostRefusalSheetState {
  return {
    activeScopes: [],
    manualOpen: null,
    submittingServerId: null,
    failedAction: null,
    dismissedEpisodes: {},
  };
}

export const useHostRefusalSheetStore = create<HostRefusalSheetState>(() => createInitialState());

export function getActiveRefusalHostServerId(
  activeScopes: readonly ActiveRefusalHostScope[],
): string | null {
  return activeScopes.length > 0 ? activeScopes[activeScopes.length - 1].serverId : null;
}

export function resolveHostRefusalSheetTarget(
  input: ResolveHostRefusalSheetTargetInput,
): HostRefusalSheetTarget | null {
  if (input.hasPendingConfirmation) return null;

  if (input.submittingServerId) {
    return {
      serverId: input.submittingServerId,
      rejection: input.submittingSnapshot.rejection,
      episode: input.submittingSnapshot.episode,
      isManual: input.manualOpen?.serverId === input.submittingServerId,
      preferPassword: wantsPassword(input.manualOpen, input.submittingServerId),
      actionErrorMessage: null,
    };
  }

  if (
    input.failedAction &&
    !input.failedSnapshot.isOnline &&
    (input.failedSnapshot.connectionEpoch ?? 0) === input.failedAction.connectionEpoch
  ) {
    return {
      serverId: input.failedAction.serverId,
      rejection: input.failedSnapshot.rejection ?? input.failedAction.rejection,
      episode: input.failedSnapshot.episode,
      isManual: true,
      preferPassword: wantsPassword(input.manualOpen, input.failedAction.serverId),
      actionErrorMessage: input.failedAction.message,
    };
  }

  if (
    input.manualOpen &&
    input.manualSnapshot.rejection !== null &&
    input.manualSnapshot.episode === input.manualOpen.episode
  ) {
    return {
      serverId: input.manualOpen.serverId,
      rejection: input.manualSnapshot.rejection,
      episode: input.manualSnapshot.episode,
      isManual: true,
      preferPassword: wantsPassword(input.manualOpen, input.manualOpen.serverId),
      actionErrorMessage: null,
    };
  }

  if (
    input.activeServerId &&
    input.activeSnapshot.rejection !== null &&
    input.dismissedEpisodes[input.activeServerId] !== input.activeSnapshot.episode
  ) {
    return {
      serverId: input.activeServerId,
      rejection: input.activeSnapshot.rejection,
      episode: input.activeSnapshot.episode,
      isManual: false,
      preferPassword: false,
      actionErrorMessage: null,
    };
  }

  return null;
}

// Only the user's request. `resolveHostRefusal` decides whether the refusal can honor it.
function wantsPassword(manualOpen: ManualRefusalSheetOpen | null, serverId: string): boolean {
  return manualOpen?.serverId === serverId && manualOpen.preferPassword;
}

export function registerActiveRefusalHost(serverId: string): () => void {
  const normalized = serverId.trim();
  if (!normalized) return () => {};
  const id = nextScopeId++;
  useHostRefusalSheetStore.setState((state) => ({
    activeScopes: [...state.activeScopes, { id, serverId: normalized }],
  }));
  return () => {
    useHostRefusalSheetStore.setState((state) => ({
      activeScopes: state.activeScopes.filter((entry) => entry.id !== id),
    }));
  };
}

export function useActiveRefusalHost(serverId: string | null | undefined, enabled = true): void {
  const normalized = serverId?.trim() ?? "";
  useEffect(() => {
    if (!enabled || !normalized) return;
    return registerActiveRefusalHost(normalized);
  }, [enabled, normalized]);
}

export interface OpenHostRefusalSheetOptions {
  episode?: number;
  /** Start on the password form. The "Enter password" action asks for this. */
  preferPassword?: boolean;
}

export function openHostRefusalSheet(
  serverId: string,
  options: OpenHostRefusalSheetOptions = {},
): void {
  const normalized = serverId.trim();
  if (!normalized) return;
  const resolvedEpisode =
    options.episode ?? getHostRuntimeStore().getSnapshot(normalized)?.helloRejectionEpisode ?? 0;
  useHostRefusalSheetStore.setState((state) => {
    const nextDismissed = { ...state.dismissedEpisodes };
    delete nextDismissed[normalized];
    return {
      manualOpen: {
        serverId: normalized,
        episode: resolvedEpisode,
        preferPassword: options.preferPassword === true,
      },
      failedAction: null,
      dismissedEpisodes: nextDismissed,
    };
  });
}

export function dismissHostRefusalSheet(serverId: string, episode: number): void {
  const normalized = serverId.trim();
  if (!normalized) return;
  useHostRefusalSheetStore.setState((state) => ({
    manualOpen: state.manualOpen?.serverId === normalized ? null : state.manualOpen,
    submittingServerId: state.submittingServerId === normalized ? null : state.submittingServerId,
    failedAction: state.failedAction?.serverId === normalized ? null : state.failedAction,
    dismissedEpisodes: {
      ...state.dismissedEpisodes,
      [normalized]: episode,
    },
  }));
}

export function setHostRefusalSubmitting(serverId: string | null): void {
  useHostRefusalSheetStore.setState((state) => ({
    submittingServerId: serverId,
    failedAction:
      serverId !== null && state.failedAction?.serverId === serverId ? null : state.failedAction,
  }));
}

export function setHostRefusalFailed(input: {
  serverId: string;
  message: string;
  rejection: DaemonHelloRejection;
  connectionEpoch?: number;
}): void {
  const normalized = input.serverId.trim();
  if (!normalized) return;
  const connectionEpoch =
    input.connectionEpoch ?? getHostRuntimeStore().getSnapshot(normalized)?.connectionEpoch ?? 0;
  useHostRefusalSheetStore.setState({
    failedAction: {
      serverId: normalized,
      message: input.message,
      rejection: input.rejection,
      connectionEpoch,
    },
  });
}

export function clearHostRefusalFailed(serverId: string): void {
  useHostRefusalSheetStore.setState((state) =>
    state.failedAction?.serverId === serverId ? { failedAction: null } : state,
  );
}

export function clearManualHostRefusalOpen(serverId: string): void {
  useHostRefusalSheetStore.setState((state) =>
    state.manualOpen?.serverId === serverId ? { manualOpen: null } : state,
  );
}

/** Drops what the sheet remembers about hosts that are no longer saved. */
function retainHostRefusalHosts(serverIds: ReadonlySet<string>): void {
  useHostRefusalSheetStore.setState((state) => ({
    manualOpen:
      state.manualOpen && serverIds.has(state.manualOpen.serverId) ? state.manualOpen : null,
    submittingServerId:
      state.submittingServerId && serverIds.has(state.submittingServerId)
        ? state.submittingServerId
        : null,
    failedAction:
      state.failedAction && serverIds.has(state.failedAction.serverId) ? state.failedAction : null,
    // A host added again counts its refusal episodes from the start, so an old dismissal must go.
    dismissedEpisodes: Object.fromEntries(
      Object.entries(state.dismissedEpisodes).filter(([serverId]) => serverIds.has(serverId)),
    ),
  }));
}

export interface SavedHostList {
  getHosts(): ReadonlyArray<{ serverId: string }>;
  subscribeHostList(listener: () => void): () => void;
}

/**
 * A host can be removed from several places, so the sheet follows the saved list itself. The
 * listener runs before React renders the removal, so no frame shows a sheet for a missing host.
 */
export function followHostRemovals(hosts: SavedHostList): () => void {
  return hosts.subscribeHostList(() => {
    retainHostRefusalHosts(new Set(hosts.getHosts().map((host) => host.serverId)));
  });
}

export function resetHostRefusalSheetState(): void {
  nextScopeId = 1;
  useHostRefusalSheetStore.setState(createInitialState());
}
