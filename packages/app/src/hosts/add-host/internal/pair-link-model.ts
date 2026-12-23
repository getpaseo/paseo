import type { DaemonHelloRejection } from "@getpaseo/client/internal/daemon-client";
import { createStore, type StoreApi } from "zustand/vanilla";
import { isImportableConnectionLink } from "@/components/direct-connection-host";
import type { LinkPairing, PairingOutcome } from "@/runtime/host-runtime";

/** Why the sheet has not paired the link it shows. */
export type PairLinkProblem =
  | { kind: "required" }
  | { kind: "missingOffer" }
  | { kind: "rejected"; link: string; rejection: DaemonHelloRejection }
  | { kind: "failed"; error: unknown };

export interface PairLinkState {
  isPairing: boolean;
  needsPassword: boolean;
  problem: PairLinkProblem | null;
}

export interface PairLink {
  /** The link the sheet starts with. */
  initialLink: string | undefined;
  /** Whether the app was opened with that link. */
  opened: boolean;
  state: StoreApi<PairLinkState>;
  /** Pairs a typed link. A password retry continues the same pairing. */
  submit(link: string, password?: string): Promise<void>;
  /** Drops what the last attempt said, for when the sheet names another host. */
  reset(): void;
}

export interface PairLinkOptions {
  pairing: LinkPairing;
  attempt<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** A link the app was opened with, paired at once. */
  openedLink?: string;
  /** A link whose host has already asked for its password. */
  passwordLink?: string;
  onConnected(serverId: string): void;
  /** The user declined the host an opened link named. */
  onDeclined?(): void;
}

/** The pairing sheet's work: one link, pairing until its host is saved. */
export function openPairLink(options: PairLinkOptions): PairLink {
  const { pairing, attempt, openedLink, passwordLink } = options;
  const state = createStore<PairLinkState>(() => ({
    isPairing: false,
    needsPassword: passwordLink !== undefined,
    problem: null,
  }));

  function settle(link: string, outcome: PairingOutcome): void {
    state.setState({ isPairing: false });
    switch (outcome.status) {
      case "connected":
        options.onConnected(outcome.serverId);
        return;
      case "cancelled":
        return;
      case "password_required":
      case "refused":
        state.setState({
          needsPassword: outcome.status === "password_required",
          problem: { kind: "rejected", link, rejection: outcome.rejection },
        });
        return;
      case "failed":
        state.setState({ problem: { kind: "failed", error: outcome.error } });
        return;
      default:
        outcome satisfies never;
    }
  }

  async function pairOpened(link: string): Promise<void> {
    state.setState({ isPairing: true });
    const outcome = await attempt((signal) => pairing.submitExternal(link, signal));
    // With the host declined there is nothing left to show.
    if (outcome.status === "cancelled") options.onDeclined?.();
    else settle(link, outcome);
  }

  if (openedLink !== undefined) void pairOpened(openedLink);

  return {
    initialLink: openedLink ?? passwordLink,
    opened: openedLink !== undefined,
    state,
    async submit(link, password) {
      if (state.getState().isPairing) return;
      const raw = link.trim();
      if (!raw) {
        state.setState({ problem: { kind: "required" } });
        return;
      }
      if (!isImportableConnectionLink(raw)) {
        state.setState({ problem: { kind: "missingOffer" } });
        return;
      }
      state.setState({ isPairing: true, problem: null });
      settle(raw, await attempt((signal) => pairing.submit(raw, password, signal)));
    },
    reset() {
      state.setState({ needsPassword: false, problem: null });
    },
  };
}
