import {
  parseRelayEndpointInput,
  resolveRelayEndpoints,
  type RelayEndpointSettings,
} from "@getpaseo/protocol/daemon-endpoints";
import type { DaemonRelaySetRequest } from "@getpaseo/protocol/messages";
import type { RelayRuntimeConfig } from "./relay-runtime.js";

/** The `daemon.relay` settings that a person can save and a launch override can take over. */
export interface SavedRelaySettings extends RelayEndpointSettings {
  enabled?: boolean;
}

/** The environment variable or CLI flag behind each relay setting that a launch override owns. */
export type RelayLaunchSources = Partial<Record<keyof SavedRelaySettings, string>>;

/** An address and its TLS setting are one choice, so overriding either locks both. */
export interface RelayLocks {
  enabled?: string;
  endpoint?: string;
  publicEndpoint?: string;
}

export type RelaySettingsChange = Omit<DaemonRelaySetRequest, "type" | "requestId" | "confirmed">;

export type RelaySettingsErrorCode = "config_locked_by_launch" | "invalid_input";

export class RelaySettingsError extends Error {
  constructor(
    readonly code: RelaySettingsErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RelaySettingsError";
  }
}

export function resolveRelayLocks(sources: RelayLaunchSources): RelayLocks {
  return {
    enabled: sources.enabled,
    endpoint: sources.endpoint ?? sources.useTls,
    publicEndpoint: sources.publicEndpoint ?? sources.publicUseTls,
  };
}

function assertUnlocked(setting: string, source: string | undefined): void {
  if (source === undefined) return;
  throw new RelaySettingsError(
    "config_locked_by_launch",
    `${setting} is set by ${source}. Remove it and restart the daemon to change it here.`,
  );
}

export function assertRelayEnabledUnlocked(locks: RelayLocks): void {
  assertUnlocked("Relay", locks.enabled);
}

export function assertRelayChangeUnlocked(change: RelaySettingsChange, locks: RelayLocks): void {
  if (change.enabled !== undefined) assertRelayEnabledUnlocked(locks);
  if (change.endpoint !== undefined || change.useTls !== undefined) {
    assertUnlocked("The relay address", locks.endpoint);
  }
  if (change.publicEndpoint !== undefined || change.publicUseTls !== undefined) {
    assertUnlocked("The public relay address", locks.publicEndpoint);
  }
}

/** The saved settings after `change`, with addresses stored as `host:port` plus an explicit TLS setting. */
export function applyRelaySettingsChange<T extends SavedRelaySettings>(
  saved: T,
  change: RelaySettingsChange,
): T {
  const next = { ...saved };
  if (change.enabled !== undefined) next.enabled = change.enabled;
  applyEndpointChange(next, change);
  applyPublicEndpointChange(next, change);
  return next;
}

function applyEndpointChange(next: SavedRelaySettings, change: RelaySettingsChange): void {
  if (change.endpoint === null) {
    delete next.endpoint;
    delete next.useTls;
    // A public address belongs to the custom relay it was saved with.
    delete next.publicEndpoint;
    delete next.publicUseTls;
  }
  if (typeof change.endpoint === "string") {
    const parsed = parseRelayEndpointInput(change.endpoint, change.useTls);
    if (!parsed.ok) throw new RelaySettingsError("invalid_input", parsed.error);
    next.endpoint = parsed.endpoint;
    next.useTls = parsed.useTls;
    return;
  }
  if (change.useTls !== undefined) next.useTls = change.useTls;
}

function applyPublicEndpointChange(next: SavedRelaySettings, change: RelaySettingsChange): void {
  if (change.publicEndpoint === null) {
    delete next.publicEndpoint;
    delete next.publicUseTls;
  }
  if (typeof change.publicEndpoint === "string") {
    const resolved = resolveRelayEndpoints({
      endpoint: next.endpoint,
      useTls: next.useTls,
      publicEndpoint: change.publicEndpoint,
      publicUseTls: change.publicUseTls ?? undefined,
    });
    if (!resolved.ok) throw new RelaySettingsError("invalid_input", resolved.error);
    next.publicEndpoint = resolved.publicEndpoint;
    next.publicUseTls = resolved.publicUseTls;
    return;
  }
  if (change.publicUseTls === null) delete next.publicUseTls;
  else if (change.publicUseTls !== undefined) next.publicUseTls = change.publicUseTls;
}

/** Fills in every address, so callers never decide a default themselves. */
export function resolveRelayRuntimeConfig(settings: SavedRelaySettings): RelayRuntimeConfig {
  const resolved = resolveRelayEndpoints(settings);
  if (!resolved.ok) throw new RelaySettingsError("invalid_input", resolved.error);
  const { endpoint, publicEndpoint, useTls, publicUseTls } = resolved;
  return { enabled: settings.enabled ?? true, endpoint, publicEndpoint, useTls, publicUseTls };
}
