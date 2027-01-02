import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serializeRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import { afterEach, expect, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { connectToDaemon } from "./client.js";

const packageRoot = fileURLToPath(new URL("../..", import.meta.url));
const distEntry = path.join(packageRoot, "dist/index.js");

const servers: Server[] = [];
const wsServers: WebSocketServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    wsServers.splice(0).map(
      (wss) =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resolve());
        }),
    ),
  );
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createIsolatedHome(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-cli-proxy-test-"));
  tempDirs.push(dir);
  vi.stubEnv("PASEO_HOME", dir);
  return dir;
}

function clearProxyEnv(): void {
  for (const name of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "NO_PROXY",
    "no_proxy",
  ]) {
    vi.stubEnv(name, undefined);
  }
}

async function listenServer(server: Server, host = "127.0.0.1"): Promise<AddressInfo> {
  servers.push(server);
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  return address;
}

async function startRejectingConnectProxy() {
  const tunnels: string[] = [];
  const server = createServer();
  server.on("connect", (request, socket) => {
    tunnels.push(request.url ?? "");
    socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  const address = await listenServer(server);
  return { url: `http://127.0.0.1:${address.port}`, tunnels };
}

async function startForwardingConnectProxy(upstreamPort: number) {
  const tunnels: string[] = [];
  const server = createServer();
  server.on("connect", (request, socket, head) => {
    tunnels.push(request.url ?? "");
    const upstream = connect(upstreamPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    socket.on("error", () => upstream.destroy());
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  });
  const address = await listenServer(server);
  return { url: `http://127.0.0.1:${address.port}`, tunnels };
}

async function startLocalWebSocketProbe(host = "127.0.0.1") {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  wsServers.push(wss);
  const connections: string[] = [];
  wss.on("connection", (socket, request) => {
    connections.push(request.url ?? "");
    socket.close(1008, "probe-close");
  });
  const address = await listenServer(server, host);
  return { port: address.port, connections };
}

function syntheticTlsRelayUri(endpoint: string): string {
  return serializeRelayConnectionUri({
    offer: {
      v: 2,
      serverId: "srv_ProxyRepro",
      daemonPublicKeyB64: Buffer.alloc(32, 7).toString("base64"),
      relay: { endpoint, useTls: true },
    },
  });
}

test("routes remote wss:// connections through HTTPS_PROXY", async () => {
  await createIsolatedHome();
  clearProxyEnv();
  const proxy = await startRejectingConnectProxy();
  vi.stubEnv("HTTPS_PROXY", proxy.url);

  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: "wss://paseo-proxy-repro.invalid:443" },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({
    code: "DAEMON_UNREACHABLE",
    message: expect.stringContaining("502"),
  });

  expect(proxy.tunnels).toEqual(["paseo-proxy-repro.invalid:443"]);
});

test("routes TLS relay:// connections through lowercase https_proxy", async () => {
  await createIsolatedHome();
  clearProxyEnv();
  const proxy = await startRejectingConnectProxy();
  vi.stubEnv("https_proxy", proxy.url);

  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: syntheticTlsRelayUri("paseo-relay-proxy.invalid:443") },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({
    code: "DAEMON_UNREACHABLE",
    message: expect.stringContaining("502"),
  });

  expect(proxy.tunnels).toEqual(["paseo-relay-proxy.invalid:443"]);
});

test("tunnels plaintext ws:// connections through HTTP_PROXY CONNECT to upstream WebSocket", async () => {
  await createIsolatedHome();
  clearProxyEnv();
  const upstream = await startLocalWebSocketProbe();
  const proxy = await startForwardingConnectProxy(upstream.port);
  vi.stubEnv("HTTP_PROXY", proxy.url);

  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: "ws://paseo-ws-tunnel.invalid:6767" },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({
    code: "DAEMON_UNREACHABLE",
  });

  expect(proxy.tunnels).toEqual(["paseo-ws-tunnel.invalid:6767"]);
  expect(upstream.connections).toEqual(["/ws"]);
});

test("bypasses proxy when remote host matches NO_PROXY or no_proxy", async () => {
  await createIsolatedHome();
  clearProxyEnv();
  const proxy = await startRejectingConnectProxy();
  vi.stubEnv("HTTPS_PROXY", proxy.url);
  vi.stubEnv("NO_PROXY", "paseo-bypass.invalid");

  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: "wss://paseo-bypass.invalid:443" },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({
    code: "DAEMON_UNREACHABLE",
  });

  vi.stubEnv("NO_PROXY", undefined);
  vi.stubEnv("no_proxy", ".bypass-lower.invalid:443");

  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: "wss://sub.bypass-lower.invalid:443" },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({
    code: "DAEMON_UNREACHABLE",
  });

  expect(proxy.tunnels).toEqual([]);
});

test("always bypasses proxy for loopback endpoints even when NO_PROXY is empty", async () => {
  await createIsolatedHome();
  clearProxyEnv();
  const proxy = await startRejectingConnectProxy();
  const ipv4Probe = await startLocalWebSocketProbe("127.0.0.1");
  const localhostProbe = await startLocalWebSocketProbe("localhost");
  vi.stubEnv("HTTP_PROXY", proxy.url);
  vi.stubEnv("HTTPS_PROXY", proxy.url);
  vi.stubEnv("NO_PROXY", "");
  vi.stubEnv("no_proxy", "");

  for (const host of [
    `ws://127.0.0.1:${ipv4Probe.port}`,
    `ws://localhost:${localhostProbe.port}`,
  ]) {
    await expect(
      connectToDaemon({
        target: { kind: "endpoint", host },
        timeout: 5_000,
      }),
    ).rejects.toMatchObject({
      code: "DAEMON_UNREACHABLE",
    });
  }

  // IPv6 loopback must also bypass the proxy even if no IPv6 listener is running.
  let ipv6Probe: Awaited<ReturnType<typeof startLocalWebSocketProbe>> | null = null;
  try {
    ipv6Probe = await startLocalWebSocketProbe("::1");
  } catch {
    // Runners without IPv6 loopback still prove the connection never reaches the proxy.
  }
  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: `ws://[::1]:${ipv6Probe?.port ?? 1}` },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({
    code: "DAEMON_UNREACHABLE",
  });

  expect(ipv4Probe.connections).toEqual(["/ws"]);
  expect(localhostProbe.connections).toEqual(["/ws"]);
  if (ipv6Probe) expect(ipv6Probe.connections).toEqual(["/ws"]);
  expect(proxy.tunnels).toEqual([]);
});

test("reads current proxy environment per connection when process.env changes", async () => {
  await createIsolatedHome();
  clearProxyEnv();
  const firstProxy = await startRejectingConnectProxy();
  const secondProxy = await startRejectingConnectProxy();

  vi.stubEnv("HTTPS_PROXY", firstProxy.url);
  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: "wss://first-hop.invalid:443" },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({ message: expect.stringContaining("502") });

  vi.stubEnv("HTTPS_PROXY", secondProxy.url);
  await expect(
    connectToDaemon({
      target: { kind: "endpoint", host: "wss://second-hop.invalid:443" },
      timeout: 5_000,
    }),
  ).rejects.toMatchObject({ message: expect.stringContaining("502") });

  expect(firstProxy.tunnels).toEqual(["first-hop.invalid:443"]);
  expect(secondProxy.tunnels).toEqual(["second-hop.invalid:443"]);
});

test.skipIf(!existsSync(distEntry))(
  "built CLI binary routes remote wss:// and relay:// status probes through HTTPS_PROXY",
  async () => {
    const home = await createIsolatedHome();
    const proxy = await startRejectingConnectProxy();
    const relayHost = syntheticTlsRelayUri("paseo-cli-relay.invalid:443");

    async function runBuiltCli(host: string) {
      return await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [distEntry, "--host", host, "daemon", "status", "--json"],
            {
              env: {
                ...process.env,
                PASEO_HOME: home,
                HTTP_PROXY: proxy.url,
                HTTPS_PROXY: proxy.url,
                http_proxy: proxy.url,
                https_proxy: proxy.url,
                NO_PROXY: "",
                no_proxy: "",
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
          });
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, stdout, stderr }));
        },
      );
    }

    const wssResult = await runBuiltCli("wss://paseo-cli-wss.invalid:443");
    expect(wssResult.code).toBe(1);
    expect(wssResult.stderr).toContain("502");

    const relayResult = await runBuiltCli(relayHost);
    expect(relayResult.code).toBe(1);
    expect(relayResult.stderr).toContain("502");

    expect(proxy.tunnels).toEqual(["paseo-cli-wss.invalid:443", "paseo-cli-relay.invalid:443"]);
  },
);
