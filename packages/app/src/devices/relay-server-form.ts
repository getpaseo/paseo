import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import {
  DEFAULT_RELAY_ENDPOINT,
  parseRelayAddress,
  parseRelayEndpointInput,
  resolveRelayEndpoints,
  type RelayEndpoint,
  type RelayEndpointResult,
} from "@getpaseo/protocol/relay-endpoints";
import type { RelayChange } from "./use-relay-status";

export type RelayServerChoice = "default" | "custom";

/** What the user has picked and typed, whether or not it can be saved. */
export interface RelayServerDraft {
  choice: RelayServerChoice;
  endpoint: string;
  /** Blank while other devices use `endpoint`. */
  publicEndpoint: string;
}

export interface RelayAddressField {
  text: string;
  /** Null while there is no address to show, such as before anything is typed. */
  address: RelayEndpointResult | null;
  /** Fixed when the host started. `source` names the setting to remove. */
  lock: { source: string } | null;
}

/** What the change does to a device connected through Relay. */
export type RelayServerImpact =
  | "none"
  /** It drops, and its saved address still reaches the host. */
  | "reconnects"
  /** It drops, and its saved address no longer reaches the host. */
  | "needs_new_invite";

export interface RelayServerForm {
  choice: RelayServerChoice;
  endpoint: RelayAddressField;
  publicEndpoint: RelayAddressField;
  /** Whether other devices reach the host at an address of their own today. */
  hasSeparatePublicAddress: boolean;
  /** What saving sends. Null while the draft is invalid or matches what the host has. */
  change: Omit<RelayChange, "confirmed"> | null;
  impact: RelayServerImpact;
}

interface RelayAddresses extends RelayEndpoint {
  publicEndpoint: string;
  publicUseTls: boolean;
}

const HOSTED_RELAY: RelayEndpoint = { endpoint: DEFAULT_RELAY_ENDPOINT, useTls: true };

/** The text that reads back as `address`: a scheme is spelled out only where the port does not say. */
function addressText({ endpoint, useTls }: RelayEndpoint): string {
  const parsed = parseRelayAddress(endpoint);
  if (parsed.ok && parsed.impliedUseTls === useTls) return endpoint;
  return `${useTls ? "wss" : "ws"}://${endpoint}`;
}

function isSameRelay(a: RelayEndpoint, b: RelayEndpoint): boolean {
  return a.endpoint === b.endpoint && a.useTls === b.useTls;
}

function publicSide(addresses: RelayAddresses): RelayEndpoint {
  return { endpoint: addresses.publicEndpoint, useTls: addresses.publicUseTls };
}

/**
 * Whether a public address fixed at startup may change when the host moves to `next`. The host
 * says that it is fixed, but the setting may cover only its TLS and leave the rest to follow the
 * host's own address. Where the two agree today, they may keep agreeing.
 */
function lockedPublicSideMayFollow(status: DaemonRelayStatus, next: RelayEndpoint): boolean {
  const addressFollows =
    status.publicEndpoint === status.endpoint && next.endpoint !== status.endpoint;
  const parsed = parseRelayAddress(status.publicEndpoint);
  const portDecidesTls = parsed.ok && parsed.impliedUseTls !== null;
  const tlsFollows =
    !portDecidesTls && status.publicUseTls === status.useTls && next.useTls !== status.useTls;
  return addressFollows || tlsFollows;
}

/** What the host has now, which is how the sheet opens. */
export function savedRelayServerDraft(status: DaemonRelayStatus): RelayServerDraft {
  const sharesAddress = isSameRelay(publicSide(status), status);
  // A public address fixed at startup is not the user's choice, so it does not make one custom.
  const isDefault =
    isSameRelay(status, HOSTED_RELAY) &&
    (sharesAddress || status.publicEndpointLockedBy === "launch");
  return {
    choice: isDefault ? "default" : "custom",
    endpoint: isDefault ? "" : addressText(status),
    publicEndpoint: sharesAddress || isDefault ? "" : addressText(publicSide(status)),
  };
}

function startupLocks(status: DaemonRelayStatus): {
  endpointLock: RelayAddressField["lock"];
  publicLock: RelayAddressField["lock"];
} {
  return {
    endpointLock:
      status.endpointLockedBy === "launch"
        ? { source: status.endpointLockedBySource ?? "PASEO_RELAY_ENDPOINT" }
        : null,
    publicLock:
      status.publicEndpointLockedBy === "launch"
        ? { source: status.publicEndpointLockedBySource ?? "PASEO_RELAY_PUBLIC_ENDPOINT" }
        : null,
  };
}

/** The host keeps its connection when only the address in new invite links changes. */
function relayServerImpact(moves: {
  enabled: boolean;
  relay: boolean;
  publicAddress: boolean;
}): RelayServerImpact {
  if (!moves.enabled || !moves.relay) return "none";
  return moves.publicAddress ? "needs_new_invite" : "reconnects";
}

/** Works out from a draft what the form shows, what saving sends, and what that does. */
export function describeRelayServerForm(
  status: DaemonRelayStatus,
  draft: RelayServerDraft,
): RelayServerForm {
  const { endpointLock, publicLock } = startupLocks(status);
  const { choice, endpoint: endpointText } = endpointLock ? savedRelayServerDraft(status) : draft;
  const hasSeparatePublicAddress = !isSameRelay(publicSide(status), status);
  // A locked address that may follow the endpoint is left blank, like any other that does.
  const lockedPublicText =
    status.publicEndpoint === status.endpoint ? "" : addressText(publicSide(status));
  const publicText = publicLock ? lockedPublicText : draft.publicEndpoint;

  const custom = parseRelayEndpointInput(endpointText);
  const target = choice === "default" ? { ok: true as const, ...HOSTED_RELAY } : custom;
  const publicOverride = resolvePublicOverride({ status, choice, publicText, publicLock });
  const resolved = resolveRelayEndpoints({
    ...(target.ok && { endpoint: target.endpoint, useTls: target.useTls }),
    ...publicOverride,
  });
  const publicAddress = resolved.ok
    ? { ok: true as const, ...publicSide(resolved) }
    : { ok: false as const, error: resolved.error };
  const publicMayFollow =
    publicLock !== null && resolved.ok && lockedPublicSideMayFollow(status, resolved);

  const form = {
    choice,
    endpoint: {
      text: endpointText,
      address: endpointText.trim() ? custom : null,
      lock: endpointLock,
    },
    publicEndpoint: {
      text: publicText,
      // Without an override this is the endpoint above, once that is one.
      address:
        !publicMayFollow && (publicOverride.publicEndpoint || custom.ok) ? publicAddress : null,
      lock: publicLock,
    },
    hasSeparatePublicAddress,
  };
  if (!target.ok || !resolved.ok) return { ...form, change: null, impact: "none" };

  const movesRelay = !isSameRelay(resolved, status);
  // Not knowing, the form warns of the worse outcome.
  const movesPublicAddress =
    publicMayFollow || !isSameRelay(publicSide(resolved), publicSide(status));
  if (!movesRelay && !movesPublicAddress) return { ...form, change: null, impact: "none" };

  const impact = relayServerImpact({
    enabled: status.enabled,
    relay: movesRelay,
    publicAddress: movesPublicAddress,
  });
  const change = relayServerChange({
    choice,
    addresses: resolved,
    overridesPublicAddress: publicOverride.publicEndpoint !== undefined,
    endpointLocked: endpointLock !== null,
    publicLocked: publicLock !== null,
  });
  return { ...form, change, impact };
}

function resolvePublicOverride(input: {
  status: DaemonRelayStatus;
  choice: RelayServerChoice;
  publicText: string;
  publicLock: RelayAddressField["lock"];
}): { publicEndpoint?: string; publicUseTls?: boolean } {
  const { status, choice, publicText, publicLock } = input;
  if (publicLock) {
    return { publicEndpoint: status.publicEndpoint, publicUseTls: status.publicUseTls };
  }
  return choice === "custom" && publicText.trim() ? { publicEndpoint: publicText } : {};
}

/** Leaves out what is locked, because the host refuses a change that names it. */
function relayServerChange(input: {
  choice: RelayServerChoice;
  addresses: RelayAddresses;
  overridesPublicAddress: boolean;
  endpointLocked: boolean;
  publicLocked: boolean;
}): Omit<RelayChange, "confirmed"> {
  const { choice, addresses, overridesPublicAddress, endpointLocked, publicLocked } = input;
  const { endpoint, useTls, publicEndpoint, publicUseTls } = addresses;
  if (publicLocked) return { endpoint, useTls };
  // `endpoint: null` also drops the public address, which a locked one refuses.
  if (choice === "default") return { endpoint: null };
  return {
    ...(endpointLocked ? null : { endpoint, useTls }),
    ...(overridesPublicAddress ? { publicEndpoint, publicUseTls } : { publicEndpoint: null }),
  };
}
