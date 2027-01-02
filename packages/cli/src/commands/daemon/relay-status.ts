import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { DEFAULT_RELAY_ENDPOINT } from "@getpaseo/protocol/relay-endpoints";

/** The relay section of human `daemon status` output. */
export function describeRelayStatus(relay: DaemonRelayStatus): string {
  // COMPAT(relayControls): added in v0.23.0, remove after 2027-06-27. Older hosts report no state.
  const state = relay.state ?? (relay.enabled ? "enabled" : "off");
  const address = relayUrl(relay.endpoint, relay.useTls);
  const publicAddress = relayUrl(relay.publicEndpoint, relay.publicUseTls);

  const lines = [`relay: ${state}${setBy(relay.lockedBySource)}`];
  if (relay.lastError) lines.push(`  error: ${relay.lastError}`);
  if (address !== relayUrl(DEFAULT_RELAY_ENDPOINT, true) || relay.endpointLockedBySource) {
    lines.push(`  endpoint: ${address}${setBy(relay.endpointLockedBySource)}`);
  }
  if (publicAddress !== address || relay.publicEndpointLockedBySource) {
    lines.push(`  public endpoint: ${publicAddress}${setBy(relay.publicEndpointLockedBySource)}`);
  }
  if (relay.connectedClientCount) lines.push(`  connected clients: ${relay.connectedClientCount}`);
  return lines.join("\n");
}

function relayUrl(endpoint: string, useTls: boolean): string {
  return `${useTls ? "wss" : "ws"}://${endpoint}`;
}

function setBy(source: string | undefined): string {
  return source ? ` (Set by ${source})` : "";
}
