import type { ConnectionOffer } from "@getpaseo/protocol/connection-offer";
import {
  findReplacedRelayKey,
  hostHasConnection,
  relayConnectionFromOffer,
  type HostProfile,
} from "@/types/host-connection";

/**
 * The question shown before a pairing link adds a host that is not saved,
 * adds or changes a route to a saved host, replaces a saved host's daemon
 * key, or signs a saved host in again. Fingerprints are grouped daemon public
 * keys the user can compare with the one their daemon shows.
 */
type RelayQuestion = {
  serverId: string;
  /** Fingerprint of the key in the link. */
  keyFingerprint: string;
  relayEndpoint: string;
} & (
  | { kind: "newHost" }
  /** The saved host has no relay key yet, or the link uses its key through another relay or TLS setting. */
  | { kind: "changedConnection"; savedLabel: string }
  /** The saved host uses a different relay key. Approving replaces it and clears the saved password. */
  | { kind: "keyChanged"; savedLabel: string; savedKeyFingerprint: string; replacesLogin?: true }
  /** A link from outside signs in again to a saved host, maybe over a route it does not have yet. */
  | { kind: "replaceLogin"; savedLabel: string; changesConnection?: true }
);

/**
 * Asked before a direct invite from outside signs in. A direct address does not say which host
 * answers there, so with any host saved, the invite could replace that host's login.
 */
interface DirectInviteQuestion {
  kind: "directInvite";
  directEndpoint: string;
}

type HostConfirmationQuestion = RelayQuestion | DirectInviteQuestion;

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

  /**
   * Resolves true without asking when the link matches a saved host exactly, unless it would also
   * replace that host's login.
   */
  confirmLink(
    offer: ConnectionOffer,
    savedHosts: HostProfile[],
    options: { replacesLogin: boolean },
  ): Promise<boolean> {
    const question = describeLink(offer, savedHosts, options.replacesLogin);
    if (!question) return Promise.resolve(true);
    return this.ask({ ...question, id: this.nextRequestId++ });
  }

  /** Resolves true without asking when no host is saved, as there is no login to replace. */
  confirmDirectInvite(endpoint: string, savedHosts: HostProfile[]): Promise<boolean> {
    if (savedHosts.length === 0) return Promise.resolve(true);
    return this.ask({ kind: "directInvite", directEndpoint: endpoint, id: this.nextRequestId++ });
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

/** What to ask about a pairing link, or null when there is nothing to ask. */
function describeLink(
  offer: ConnectionOffer,
  savedHosts: HostProfile[],
  replacesLogin: boolean,
): RelayQuestion | null {
  const connection = relayConnectionFromOffer(offer);
  const link = {
    serverId: offer.serverId,
    keyFingerprint: formatDaemonKeyFingerprint(connection.daemonPublicKeyB64),
    relayEndpoint: connection.relayEndpoint,
  };
  const savedHost = savedHosts.find((host) => host.serverId === offer.serverId);
  if (!savedHost) return { ...link, kind: "newHost" };
  const savedLabel = savedHost.label;
  const replacedKey = findReplacedRelayKey(savedHost.connections, connection.daemonPublicKeyB64);
  if (replacedKey !== null) {
    return {
      ...link,
      ...(replacesLogin ? { replacesLogin: true as const } : {}),
      savedLabel,
      kind: "keyChanged",
      savedKeyFingerprint: formatDaemonKeyFingerprint(replacedKey),
    };
  }
  const changesConnection = !hostHasConnection(savedHost, connection);
  if (replacesLogin) {
    return {
      ...link,
      ...(changesConnection ? { changesConnection: true as const } : {}),
      savedLabel,
      kind: "replaceLogin",
    };
  }
  return changesConnection ? { ...link, savedLabel, kind: "changedConnection" } : null;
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
