import { createServer, type Server } from "node:net";

const NON_EPHEMERAL_PORT_START = 20_000;
const NON_EPHEMERAL_PORT_RANGE = 12_000;
const MAX_PORT_ATTEMPTS = 50;

function isPortUnavailableError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EADDRINUSE" || code === "EACCES";
}

function listenOn(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

export interface LoopbackListener {
  port: number;
  close(): Promise<void>;
}

/**
 * Listens on `::1` at a port nothing holds on `127.0.0.1`.
 *
 * `resolveLocalServiceHost` probes `127.0.0.1` before `::1`, so another parallel test listening on
 * `127.0.0.1` at the same port would win the probe. Picking a port below the OS ephemeral range
 * (`32768+` on Linux, `49152+` on macOS/Windows) keeps `listen(0)` listeners out of the way, and
 * binding `::1` before checking `127.0.0.1` prevents concurrent callers of this helper from
 * colliding on each other's IPv4 probe socket.
 */
export async function listenOnIpv6LoopbackOnly(): Promise<LoopbackListener> {
  for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt += 1) {
    const port = NON_EPHEMERAL_PORT_START + Math.floor(Math.random() * NON_EPHEMERAL_PORT_RANGE);
    const server = createServer((socket) => socket.destroy());
    try {
      await listenOn(server, port, "::1");
    } catch (error) {
      await closeServer(server);
      if (isPortUnavailableError(error)) {
        continue;
      }
      throw error;
    }

    const ipv4Probe = createServer((socket) => socket.destroy());
    try {
      await listenOn(ipv4Probe, port, "127.0.0.1");
    } catch (error) {
      await closeServer(ipv4Probe);
      await closeServer(server);
      if (isPortUnavailableError(error)) {
        continue;
      }
      throw error;
    }
    await closeServer(ipv4Probe);

    return {
      port,
      close: () => closeServer(server),
    };
  }
  throw new Error("No port is free on both loopback addresses");
}
