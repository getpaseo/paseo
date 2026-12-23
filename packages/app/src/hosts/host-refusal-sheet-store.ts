// What the refusal sheet remembers. Kept apart from its rules so the host runtime, which they read,
// can clear it without an import cycle.
import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { create } from "zustand";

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

export interface HostRefusalSheetState {
  activeScopes: ActiveRefusalHostScope[];
  manualOpen: ManualRefusalSheetOpen | null;
  submittingServerId: string | null;
  failedAction: FailedRefusalSheetAction | null;
  dismissedEpisodes: Record<string, number>;
}

export function createInitialState(): HostRefusalSheetState {
  return {
    activeScopes: [],
    manualOpen: null,
    submittingServerId: null,
    failedAction: null,
    dismissedEpisodes: {},
  };
}

export const useHostRefusalSheetStore = create<HostRefusalSheetState>(() => createInitialState());

/** Takes `serverId` out of the sheet: asked for, being submitted, or showing a failure. */
export function withoutHostRefusalSheetFor(
  state: HostRefusalSheetState,
  serverId: string,
): Pick<HostRefusalSheetState, "manualOpen" | "submittingServerId" | "failedAction"> {
  return {
    manualOpen: state.manualOpen?.serverId === serverId ? null : state.manualOpen,
    submittingServerId: state.submittingServerId === serverId ? null : state.submittingServerId,
    failedAction: state.failedAction?.serverId === serverId ? null : state.failedAction,
  };
}

/** Drops everything remembered about a removed host, so pairing it again starts clean. */
export function forgetHostRefusal(serverId: string): void {
  const normalized = serverId.trim();
  useHostRefusalSheetStore.setState((state) => {
    const dismissedEpisodes = { ...state.dismissedEpisodes };
    delete dismissedEpisodes[normalized];
    return { ...withoutHostRefusalSheetFor(state, normalized), dismissedEpisodes };
  });
}
