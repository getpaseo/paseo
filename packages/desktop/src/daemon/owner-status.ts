import { get, type IncomingMessage } from "node:http";
import { json } from "node:stream/consumers";

const OWNER_STATUS_TIMEOUT_MS = 5_000;

interface OwnerDaemonStatus {
  serverId: string;
  version: string;
}

/**
 * Reads `/api/status` through the private owner endpoint from `paseo.pid`. The socket itself
 * authenticates the owner, so this never sends a credential and must not be pointed at `listen`.
 */
export async function readOwnerDaemonStatus(ownerEndpoint: string): Promise<OwnerDaemonStatus> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(
      {
        socketPath: ownerEndpoint,
        path: "/api/status",
        agent: false,
        signal: AbortSignal.timeout(OWNER_STATUS_TIMEOUT_MS),
      },
      resolve,
    ).on("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`Daemon status request failed with HTTP ${response.statusCode}`);
  }
  const body: unknown = await json(response);
  if (
    typeof body !== "object" ||
    body === null ||
    !("serverId" in body && typeof body.serverId === "string") ||
    !("version" in body && typeof body.version === "string")
  ) {
    throw new Error("Daemon status response has no server id or version");
  }
  return { serverId: body.serverId, version: body.version };
}
