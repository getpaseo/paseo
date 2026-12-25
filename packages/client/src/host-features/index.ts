import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import { HostFeatureUnsupportedError, type DaemonClient } from "../daemon-client.js";

/**
 * Rejects a call the connected host cannot serve. Without a connection the host has said nothing,
 * so `hostFeatures()` throws the transport error instead.
 */
export function requireHostFeature(
  client: Pick<DaemonClient, "hostFeatures">,
  feature: keyof NonNullable<ServerInfoStatusPayload["features"]>,
  message: string,
): void {
  if (client.hostFeatures()?.[feature] !== true) {
    throw new HostFeatureUnsupportedError(feature, message);
  }
}
