import { RELAY_UPLOAD_MAX_BYTES } from "@/attachments/upload-limit";
import { getHostRuntimeStore, type HostRuntimeStore } from "@/runtime/host-runtime";

/** The upload limit of the connection this device uses to reach a host, or null for none. */
export function getUploadMaxBytes(
  serverId: string,
  hosts: Pick<HostRuntimeStore, "getSnapshot"> = getHostRuntimeStore(),
): number | null {
  let connection = hosts.getSnapshot(serverId)?.activeConnection;
  // This device reaches a routed host through its origin host, over the origin's connection.
  if (connection?.type === "routed") {
    connection = hosts.getSnapshot(connection.endpoint)?.activeConnection;
  }
  return connection?.type === "relay" ? RELAY_UPLOAD_MAX_BYTES : null;
}
