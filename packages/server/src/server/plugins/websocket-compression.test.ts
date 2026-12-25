import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DaemonClient, type WebSocketLike } from "@getpaseo/client/internal/daemon-client";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { BuiltinPluginLoader } from "./builtin/index.js";

const roots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function startTcpByteCounterProxy(targetPort: number): Promise<{
  port: number;
  getBytesFromServer: () => number;
  resetBytesFromServer: () => void;
  close: () => Promise<void>;
}> {
  let bytesFromServer = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((clientSocket) => {
    const upstreamSocket = net.connect(targetPort, "127.0.0.1");
    sockets.add(clientSocket);
    sockets.add(upstreamSocket);

    clientSocket.on("data", (chunk) => {
      upstreamSocket.write(chunk);
    });
    upstreamSocket.on("data", (chunk) => {
      bytesFromServer += chunk.byteLength;
      clientSocket.write(chunk);
    });

    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstreamSocket);
      clientSocket.destroy();
      upstreamSocket.destroy();
    };
    clientSocket.on("error", cleanup);
    upstreamSocket.on("error", cleanup);
    clientSocket.on("close", cleanup);
    upstreamSocket.on("close", cleanup);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected numeric proxy port");

  return {
    port: address.port,
    getBytesFromServer: () => bytesFromServer,
    resetBytesFromServer: () => {
      bytesFromServer = 0;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function fetchCatalogOverWs(
  proxy: Awaited<ReturnType<typeof startTcpByteCounterProxy>>,
  perMessageDeflate: boolean,
): Promise<{
  extensions: string;
  rawCatalogJsonBytes: number;
  wireCatalogBytes: number;
  clientBundleLength: number;
  pongReceived: boolean;
}> {
  let extensions = "";
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${proxy.port}/ws`,
    clientId: `compression-test-${perMessageDeflate ? "deflate" : "plain"}`,
    appVersion: "0.20.3",
    reconnect: { enabled: false },
    webSocketFactory: (url, options) => {
      const socket = new WebSocket(url, options?.protocols, {
        headers: options?.headers,
        perMessageDeflate,
      });
      socket.once("open", () => {
        extensions = socket.extensions;
      });
      return socket as unknown as WebSocketLike;
    },
  });

  try {
    await client.connect();
    const pong = await client.ping();

    proxy.resetBytesFromServer();
    const catalog = await client.getPluginCatalog();
    const wireCatalogBytes = proxy.getBytesFromServer();
    const bigPlugin = catalog.find((plugin) => plugin.id === "big-compression-test");
    if (!bigPlugin?.clientBundle) {
      throw new Error("Expected big-compression-test clientBundle in catalog response");
    }

    return {
      extensions,
      rawCatalogJsonBytes: Buffer.byteLength(JSON.stringify(catalog), "utf8"),
      wireCatalogBytes,
      clientBundleLength: bigPlugin.clientBundle.length,
      pongReceived: typeof pong.serverReceivedAt === "number",
    };
  } finally {
    await client.close();
  }
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

describe("/ws permessage-deflate negotiation", () => {
  it("negotiates permessage-deflate and cuts wire bytes for >4 KiB plugin.catalog.get.response", async () => {
    const root = await makeTempDir("paseo-ws-deflate-");
    const pluginDir = path.join(root, "big-plugin");
    const builtinDir = path.join(root, "builtins");
    await mkdir(pluginDir, { recursive: true });
    await mkdir(builtinDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "big-compression-test", requirements: { paseo: ">=0.20.0" } }),
    );
    const repeatedPayload = "compressed-plugin-catalog-segment-".repeat(400);
    await writeFile(
      path.join(pluginDir, "index.client.ts"),
      `export default function contribute() { return ${JSON.stringify(repeatedPayload)}; }\n`,
    );

    const daemon = await createTestPaseoDaemon({
      daemonVersion: "0.20.3",
      pluginsEnabled: true,
      builtinPlugins: new BuiltinPluginLoader(builtinDir, []),
      plugins: {
        "big-compression-test": { source: "directory", path: pluginDir, enabled: true },
      },
    });
    const proxy = await startTcpByteCounterProxy(daemon.port);

    try {
      const plain = await fetchCatalogOverWs(proxy, false);
      const deflated = await fetchCatalogOverWs(proxy, true);

      expect(plain.extensions).toBe("");
      expect(deflated.extensions).toContain("permessage-deflate");
      expect(plain.pongReceived).toBe(true);
      expect(deflated.pongReceived).toBe(true);
      expect(deflated.rawCatalogJsonBytes).toBeGreaterThan(4096);
      expect(deflated.clientBundleLength).toBeGreaterThan(4096);
      expect(deflated.wireCatalogBytes).toBeLessThan(plain.wireCatalogBytes * 0.5);
    } finally {
      await proxy.close();
      await daemon.close();
    }
  }, 30_000);
});
