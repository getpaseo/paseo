import net from "node:net";
import type { Page } from "@playwright/test";
import { installDaemonWebSocketGate } from "./daemon-websocket-gate";
import { setHostConnectionsAndReload } from "./hosts";

export interface SwitchableHost {
  /** The active connection drops. */
  loseConnection(): void;
  /** The host answers on its other connection, so the app connects to it again. */
  offerOtherConnection(): void;
  close(): void;
}

/**
 * Gives the host two connections, the first of which can be lost, as when a laptop changes
 * networks. The app then talks to the host through a client it builds for the other one. Call after
 * the first navigation; the page reloads.
 */
export async function giveHostTwoConnections(
  page: Page,
  input: { serverId: string; port: string },
): Promise<SwitchableHost> {
  // The first connection is a proxy this can cut; the second is the daemon's own port, gated shut.
  const sockets = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    const upstream = net.connect(Number(input.port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as net.AddressInfo).port;
  const otherConnection = await installDaemonWebSocketGate(page, { port: Number(input.port) });
  await otherConnection.drop();
  await setHostConnectionsAndReload(page, {
    serverId: input.serverId,
    ports: [proxyPort, Number(input.port)],
  });

  const cut = () => {
    proxy.close();
    for (const socket of sockets) socket.destroy();
  };
  return {
    loseConnection: cut,
    offerOtherConnection: () => otherConnection.restore(),
    close: cut,
  };
}
