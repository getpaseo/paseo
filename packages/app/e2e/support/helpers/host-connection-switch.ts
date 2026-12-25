import net from "node:net";
import type { Page } from "@playwright/test";
import { daemonWsRoutePattern } from "./daemon-port";
import { buildDirectTcpConnection, buildSeededHost } from "./daemon-registry";
import { keepStorageOnNextLoad } from "./hosts";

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
  // The first connection is a proxy this can cut; the second is the daemon's own port.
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
  let daemonOffered = false;
  await page.routeWebSocket(daemonWsRoutePattern(), async (socket) => {
    if (!daemonOffered) {
      await socket.close();
      return;
    }
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => socket.send(message));
  });

  const host = buildSeededHost({
    serverId: input.serverId,
    endpoint: `127.0.0.1:${proxyPort}`,
    nowIso: new Date().toISOString(),
  });
  host.connections.push(buildDirectTcpConnection(`127.0.0.1:${input.port}`));
  await page.evaluate(
    (registry) => localStorage.setItem("@paseo:daemon-registry", registry),
    JSON.stringify([host]),
  );
  await keepStorageOnNextLoad(page);
  await page.reload();

  const cut = () => {
    proxy.close();
    for (const socket of sockets) socket.destroy();
  };
  return {
    loseConnection: cut,
    offerOtherConnection: () => {
      daemonOffered = true;
    },
    close: cut,
  };
}
