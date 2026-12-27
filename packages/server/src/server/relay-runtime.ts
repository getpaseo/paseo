import type pino from "pino";
import type { ExternalSocketMetadata } from "./websocket-server.js";
import {
  startRelayTransport,
  type RelaySocketLike,
  type RelayTransportController,
  type RelayTransportStatus,
} from "./relay-transport.js";

export interface RelayRuntimeConfig {
  enabled: boolean;
  endpoint: string;
  publicEndpoint: string;
  useTls: boolean;
  publicUseTls: boolean;
}

export interface RelayRuntimeStatus {
  state: "off" | RelayTransportStatus["state"];
  lastError: string | null;
  /** Clients connected through the relay the daemon is configured to use now. */
  connectedClientCount: number;
}

/** The sessions and tunnels that reached the daemon over the relay. */
export interface RelayClients {
  count(): number;
  disconnect(): void;
}

interface RelayRuntimeOptions {
  config: RelayRuntimeConfig;
  logger: pino.Logger;
  attachSocket(ws: RelaySocketLike, metadata?: ExternalSocketMetadata): Promise<void>;
  clients: RelayClients;
  serverId: string;
  startTransport?: typeof startRelayTransport;
}

export interface RelayRuntime {
  getConfig(): RelayRuntimeConfig;
  status(): RelayRuntimeStatus;
  /** Whether switching to `next` drops everyone connected through the relay. */
  interruptsClients(next: RelayRuntimeConfig): boolean;
  /** Connects with the current config. Until then `reconfigure` only records the config. */
  start(): void;
  /**
   * Applies `next`. The config and status change now. Old clients are dropped and the new relay is
   * dialed on the next event loop turn, so a reply to a client on the old relay goes out first.
   */
  reconfigure(next: RelayRuntimeConfig): void;
  stop(): Promise<void>;
}

interface Connection {
  endpoint: string;
  useTls: boolean;
  transport: RelayTransportController;
}

export function createRelayRuntime(options: RelayRuntimeOptions): RelayRuntime {
  const startTransport = options.startTransport ?? startRelayTransport;
  const retiring = new Set<Promise<void>>();
  let config = options.config;
  let phase: "idle" | "running" | "stopped" = "idle";
  let connection: Connection | null = null;
  let scheduledSwitch: NodeJS.Immediate | null = null;
  let startError: string | null = null;

  function connectionServes(target: RelayRuntimeConfig): boolean {
    if (!connection) return !target.enabled;
    return (
      target.enabled &&
      connection.endpoint === target.endpoint &&
      connection.useTls === target.useTls
    );
  }

  function connect(): void {
    startError = null;
    const { endpoint, useTls } = config;
    try {
      const transport = startTransport({
        logger: options.logger,
        attachSocket: options.attachSocket,
        relayEndpoint: endpoint,
        relayUseTls: useTls,
        serverId: options.serverId,
      });
      connection = { endpoint, useTls, transport };
    } catch (error) {
      startError = error instanceof Error ? error.message : String(error);
      options.logger.error({ err: error }, "Failed to start relay transport");
    }
  }

  function disconnect(): void {
    if (!connection) return;
    const { transport } = connection;
    connection = null;
    // Sessions go first. A session whose socket closed on its own would wait for a reconnect.
    options.clients.disconnect();
    const stopped = transport
      .stop()
      .catch((error) => {
        options.logger.warn({ err: error }, "Failed to stop relay transport");
      })
      .finally(() => retiring.delete(stopped));
    retiring.add(stopped);
  }

  function switchConnection(): void {
    scheduledSwitch = null;
    if (connectionServes(config)) return;
    disconnect();
    if (config.enabled) connect();
  }

  function reconfigure(next: RelayRuntimeConfig): void {
    config = next;
    if (phase !== "running" || scheduledSwitch || connectionServes(next)) return;
    scheduledSwitch = setImmediate(switchConnection);
  }

  function status(): RelayRuntimeStatus {
    if (!config.enabled) return { state: "off", lastError: null, connectedClientCount: 0 };
    if (connection && connectionServes(config)) {
      return { ...connection.transport.status(), connectedClientCount: options.clients.count() };
    }
    if (startError !== null && !scheduledSwitch) {
      return { state: "error", lastError: startError, connectedClientCount: 0 };
    }
    return { state: "connecting", lastError: null, connectedClientCount: 0 };
  }

  async function stop(): Promise<void> {
    phase = "stopped";
    if (scheduledSwitch) clearImmediate(scheduledSwitch);
    scheduledSwitch = null;
    const current = connection;
    connection = null;
    await Promise.all([current?.transport.stop(), ...retiring]);
  }

  return {
    getConfig: () => config,
    status,
    interruptsClients: (next) => connection !== null && !connectionServes(next),
    start() {
      if (phase !== "idle") return;
      phase = "running";
      if (config.enabled) connect();
    },
    reconfigure,
    stop,
  };
}
