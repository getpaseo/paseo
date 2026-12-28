import type { ConnectionOffer } from "@getpaseo/protocol/connection-offer";
import {
  findReplacedRelayKey,
  hostHasConnection,
  relayConnectionFromOffer,
  type HostProfile,
} from "@/types/host-connection";

/** What a relay link says about where it connects. */
interface RelayLinkDetails {
  /** Fingerprint of the key in the link. */
  keyFingerprint: string;
  relayEndpoint: string;
}

/** An opened or scanned link would sign in to a saved host again. */
type ReplaceLoginQuestion = { kind: "replaceLogin"; savedLabel: string } & (
  | RelayLinkDetails
  /** A direct link names no key, only the address it dials. */
  | { directEndpoint: string }
);

/**
 * The question shown before a pairing link adds a host that is not saved,
 * adds or changes a route to a saved host, replaces a saved host's daemon
 * key, or, when the link was opened or scanned, replaces a saved host's login.
 * Fingerprints are grouped daemon public keys the user can compare with the one
 * their daemon shows.
 */
type HostConfirmationQuestion = { serverId: string } & (
  | ({ kind: "newHost" } & RelayLinkDetails)
  /** The saved host has no relay key yet, or the link uses its key through another relay or TLS setting. */
  | ({ kind: "changedConnection"; savedLabel: string } & RelayLinkDetails)
  | ReplaceLoginQuestion
  /** The saved host uses a different relay key. Approving replaces it and clears the saved password. */
  | ({ kind: "keyChanged"; savedLabel: string; savedKeyFingerprint: string } & RelayLinkDetails)
);

export type HostConfirmationRequest = HostConfirmationQuestion & {
  /** Identifies this question, so an answer shown for it never answers a newer one. */
  id: number;
};

/** `external` was opened or scanned; `typed` was pasted or typed into the pairing form. */
export type LinkSource = "external" | "typed";

/** What the rule needs to know about a link besides where it connects. */
export interface LinkSubmission {
  source: LinkSource;
  /** The link has an invite or password of its own. */
  carriesLogin: boolean;
}

interface PendingConfirmation {
  request: HostConfirmationRequest;
  resolve: (approved: boolean) => void;
}

/**
 * Owns the one host confirmation the app is waiting on. The host runtime asks
 * through `confirmLink` and `confirmDirectLogin`; the view reads `getPending` and
 * replies with `answer`.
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
   * Resolves true without asking when the link matches a saved host exactly,
   * unless it is an external link with a login of its own. Once `signal` aborts,
   * its question is withdrawn, which answers it no, and it asks no other.
   */
  confirmLink(
    offer: ConnectionOffer,
    savedHosts: HostProfile[],
    submission: LinkSubmission,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const question = describeLink(offer, savedHosts, submission);
    if (!question) return Promise.resolve(!signal?.aborted);
    return this.askUntilAborted(question, signal);
  }

  /**
   * Asks before an opened or scanned direct link signs in to `savedHost`, which
   * only the host at its address can name. `signal` works as in `confirmLink`.
   */
  confirmDirectLogin(
    savedHost: Pick<HostProfile, "serverId" | "label">,
    directEndpoint: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const { serverId, label: savedLabel } = savedHost;
    return this.askUntilAborted(
      { kind: "replaceLogin", serverId, savedLabel, directEndpoint },
      signal,
    );
  }

  private askUntilAborted(
    question: HostConfirmationQuestion,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    // Asking would cancel the question a newer attempt is waiting on.
    if (signal?.aborted) return Promise.resolve(false);
    const id = this.nextRequestId++;
    const answered = this.ask({ ...question, id });
    const withdraw = () => this.answer(id, false);
    signal?.addEventListener("abort", withdraw, { once: true });
    return answered.finally(() => signal?.removeEventListener("abort", withdraw));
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
  { source, carriesLogin }: LinkSubmission,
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
  if (!hostHasConnection(savedHost, connection)) {
    return { ...link, kind: "changedConnection", savedLabel: savedHost.label };
  }
  if (source === "external" && carriesLogin) {
    return { ...link, kind: "replaceLogin", savedLabel: savedHost.label };
  }
  return null;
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
