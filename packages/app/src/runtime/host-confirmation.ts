import type { ConnectionOffer } from "@getpaseo/protocol/connection-offer";
import {
  findReplacedRelayKey,
  hostHasConnection,
  relayConnectionFromOffer,
  type HostProfile,
} from "@/types/host-connection";

/**
 * The question shown before a pairing link adds a host that is not saved,
 * adds or changes a route to a saved host, or replaces a saved host's daemon
 * key. Fingerprints are grouped daemon public keys the user can compare with
 * the one their daemon shows.
 */
type HostConfirmationQuestion = {
  serverId: string;
  /** Fingerprint of the key in the link. */
  keyFingerprint: string;
  relayEndpoint: string;
} & (
  | { kind: "newHost" }
  /** The saved host has no relay key yet, or the link uses its key through another relay or TLS setting. */
  | { kind: "changedConnection"; savedLabel: string }
  /** The saved host uses a different relay key. Approving replaces it and clears the saved password. */
  | { kind: "keyChanged"; savedLabel: string; savedKeyFingerprint: string }
);

export type HostConfirmationRequest = HostConfirmationQuestion & {
  /** Identifies this question, so an answer shown for it never answers a newer one. */
  id: number;
};

interface PendingConfirmation {
  request: HostConfirmationRequest;
  resolve: (approved: boolean) => void;
}

/**
 * Owns the one host confirmation the app is waiting on. The host runtime asks
 * through `confirmLink`; the view reads `getPending` and replies with `answer`.
 * A question waits until it is answered, whether or not a view is showing it.
 */
export class HostConfirmations {
  private pending: PendingConfirmation | null = null;
  private nextRequestId = 1;
  private listeners = new Set<() => void>();

  getPending(): HostConfirmationRequest | null {
    return this.pending?.request ?? null;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Answers the request with `requestId`; an answer for any other request is ignored. */
  answer(requestId: number, approved: boolean): void {
    const current = this.pending;
    if (!current || current.request.id !== requestId) return;
    this.pending = null;
    this.emit();
    current.resolve(approved);
  }

  /** Plugin invitations can change the account even on an unchanged route. */
  async confirmLink(
    offer: ConnectionOffer,
    savedHosts: HostProfile[],
    options?: { alwaysAsk: boolean; signal: AbortSignal },
  ): Promise<boolean> {
    const signal = options?.signal;
    if (signal?.aborted) return false;
    const question = describeLink(offer, savedHosts, options?.alwaysAsk);
    if (!question) return true;
    const id = this.nextRequestId++;
    const cancel = () => this.answer(id, false);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.ask({ ...question, id });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  private ask(request: HostConfirmationRequest): Promise<boolean> {
    // One question at a time: a newer one cancels the unanswered one.
    this.pending?.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.pending = { request, resolve };
      this.emit();
    });
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

/** What to ask about a pairing link, or null when it matches a saved host exactly. */
function describeLink(
  offer: ConnectionOffer,
  savedHosts: HostProfile[],
  alwaysAsk = false,
): HostConfirmationQuestion | null {
  const connection = relayConnectionFromOffer(offer);
  const link = {
    serverId: offer.serverId,
    keyFingerprint: formatDaemonKeyFingerprint(connection.daemonPublicKeyB64),
    relayEndpoint: connection.relayEndpoint,
  };
  const savedHost = savedHosts.find((host) => host.serverId === offer.serverId);
  if (!savedHost) return { ...link, kind: "newHost" };
  const replacedKey = findReplacedRelayKey(savedHost.connections, connection.daemonPublicKeyB64);
  if (replacedKey !== null) {
    return {
      ...link,
      kind: "keyChanged",
      savedLabel: savedHost.label,
      savedKeyFingerprint: formatDaemonKeyFingerprint(replacedKey),
    };
  }
  if (!alwaysAsk && hostHasConnection(savedHost, connection)) return null;
  return { ...link, kind: "changedConnection", savedLabel: savedHost.label };
}

/**
 * Shows the key material itself (not a re-hash) in groups of four. Keys longer
 * than 16 characters show only their first and last 8, so two keys that share
 * both ends show the same value.
 */
function formatDaemonKeyFingerprint(daemonPublicKeyB64: string): string {
  const normalized = daemonPublicKeyB64.replace(/[^A-Za-z0-9]/g, "");
  const group = (value: string): string => value.replace(/(.{4})/g, "$1 ").trim();
  if (normalized.length <= 16) return group(normalized);
  return `${group(normalized.slice(0, 8))} … ${group(normalized.slice(-8))}`;
}
