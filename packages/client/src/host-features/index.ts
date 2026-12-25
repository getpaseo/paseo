import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
// The core module, not `daemon-client.js`: that one carries the strict codec, which lean entry
// points must not load.
import { HostFeatureUnsupportedError, type DaemonClientCore } from "../daemon-client-core.js";

/**
 * Rejects a call the connected host cannot serve. Without a connection the host has said nothing,
 * so `hostFeatures()` throws the transport error instead.
 */
export function requireHostFeature(
  client: Pick<DaemonClientCore, "hostFeatures">,
  feature: keyof NonNullable<ServerInfoStatusPayload["features"]>,
  message: string,
): void {
  if (client.hostFeatures()?.[feature] !== true) {
    throw new HostFeatureUnsupportedError(feature, message);
  }
}
