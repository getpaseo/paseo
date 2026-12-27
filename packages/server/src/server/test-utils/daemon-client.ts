import { connect } from "node:net";
import { WebSocket } from "ws";
import {
  DaemonClient as SharedDaemonClient,
  type DaemonClientConfig as SharedDaemonClientConfig,
  type CreateAgentRequestOptions,
  type DaemonEvent,
  type DaemonEventHandler,
  type SendMessageOptions,
  type WebSocketLike,
} from "@getpaseo/client/internal/daemon-client";

export type DaemonClientConfig = Omit<
  SharedDaemonClientConfig,
  "webSocketFactory" | "transportFactory" | "clientId"
> & { clientId?: string; socketPath?: string };
export type CreateAgentOptions = CreateAgentRequestOptions;
export { type SendMessageOptions, type DaemonEvent, type DaemonEventHandler };

let testClientCounter = 0;

function nextTestClientId(): string {
  testClientCounter += 1;
  return `clid_test_client_${testClientCounter}`;
}

/**
 * Test WebSocket client for driving an in-process daemon.
 *
 * Pass `appVersion >= "0.1.45"` when testing non-legacy providers; the daemon
 * hides them from older or missing versions (see `session.ts`). Call
 * `fetchAgents()` after `connect()` or later requests such as
 * `get_providers_snapshot_request` hang.
 */
export class DaemonClient extends SharedDaemonClient {
  constructor(config: DaemonClientConfig) {
    const clientId = config.clientId ?? nextTestClientId();
    super({
      ...config,
      clientId,
      webSocketFactory: (url, options) =>
        new WebSocket(url, options?.protocols, {
          headers: options?.headers,
          ...(config.socketPath ? { createConnection: () => connect(config.socketPath!) } : {}),
        }) as unknown as WebSocketLike,
    });
  }
}
