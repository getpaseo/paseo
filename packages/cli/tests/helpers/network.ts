import { createServer } from "node:net";

// Pick below every OS's ephemeral range (Linux starts at 32768, macOS and
// Windows at 49152) so the kernel will not hand out a released port to an
// unrelated port-0 listener or outbound socket before the caller binds it.
const RESERVED_PORT_FIRST = 20_000;
const RESERVED_PORT_COUNT = 12_000;
const MAX_PROBE_ATTEMPTS = 100;
const claimedPorts = new Set<number>();

function tryBindPort(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const server = createServer();
    server.unref();

    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") {
        resolve(false);
        return;
      }
      reject(error);
    });

    server.listen(port, host, () => {
      server.close((closeError) => {
        if (closeError) {
          reject(closeError);
          return;
        }
        resolve(true);
      });
    });
  });
}

/**
 * Find a free TCP port outside the OS ephemeral range for tests that must pass
 * a fixed port before the server starts. Prefer `127.0.0.1:0` when the server
 * can bind its own port and publish the address.
 */
export async function getAvailablePort(host = "127.0.0.1"): Promise<number> {
  for (let attempt = 0; attempt < MAX_PROBE_ATTEMPTS; attempt++) {
    const port = RESERVED_PORT_FIRST + Math.floor(Math.random() * RESERVED_PORT_COUNT);
    if (claimedPorts.has(port)) {
      continue;
    }
    claimedPorts.add(port);
    if (await tryBindPort(port, host)) {
      return port;
    }
  }
  throw new Error(`Failed to find an available TCP port on ${host}`);
}
