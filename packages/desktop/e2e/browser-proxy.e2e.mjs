#!/usr/bin/env node

import { Agent as IpcAgent } from "undici";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { experimental_createMCPClient } from "ai";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium } from "playwright";
import { expect } from "@playwright/test";
import { WebSocket, WebSocketServer } from "ws";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { exportPublicKey, generateKeyPair, openDaemonSecureChannel } from "@getpaseo/relay/e2ee";
import { hideDeveloperToasts } from "../../app/e2e/support/developer-ui.mjs";
import { createIsolatedTestDaemonEnv } from "../../server/src/test-utils/isolated-daemon-env.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const rootDir = path.resolve(desktopDir, "../..");
const devRunner = path.join(desktopDir, "scripts", "dev-runner.mjs");
const timeoutMs = 90_000;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function reservePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error) return reject(error);
        if (!address || typeof address === "string") {
          return reject(new Error("Failed to reserve a local port"));
        }
        resolve(address.port);
      });
    });
  });
}

async function waitForPort(port, label, processInfo) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      processInfo &&
      (processInfo.child.exitCode !== null || processInfo.child.signalCode !== null)
    ) {
      throw new Error(
        `${label} process exited before opening its port; see ${processInfo.logPath}`,
      );
    }
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      socket.setTimeout(500);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected) return;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${label} on port ${port}`);
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function seedPaseoHome({
  paseoHome,
  listen,
  workspaceRoot,
  workspaceId,
  workspaceTitle,
  relay,
  mcpEnabled = false,
  extraWorkspaces = [],
}) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const specs = [{ workspaceId, workspaceTitle, dirName: workspaceId }, ...extraWorkspaces];
  const projects = [];
  const workspaces = [];
  for (const spec of specs) {
    const cwd = path.join(workspaceRoot, spec.dirName);
    fs.mkdirSync(cwd, { recursive: true });
    const projectId = `project-${spec.workspaceId}`;
    projects.push({
      projectId,
      rootPath: cwd,
      kind: "non_git",
      displayName: spec.workspaceTitle,
      customName: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
    });
    workspaces.push({
      workspaceId: spec.workspaceId,
      projectId,
      cwd,
      kind: "directory",
      displayName: spec.workspaceTitle,
      title: spec.workspaceTitle,
      branch: null,
      baseBranch: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      pinnedAt: null,
    });
  }

  writeJson(path.join(paseoHome, "config.json"), {
    version: 1,
    daemon: {
      listen,
      relay: relay ?? { enabled: false },
      mcp: { enabled: mcpEnabled, injectIntoAgents: mcpEnabled },
      browserTools: { enabled: true },
      cors: { allowedOrigins: ["*"] },
    },
  });
  writeJson(path.join(paseoHome, "projects", "projects.json"), projects);
  writeJson(path.join(paseoHome, "projects", "workspaces.json"), workspaces);
}

function spawnLogged(name, command, args, options, logDir) {
  const logPath = path.join(logDir, `${name}.log`);
  const log = fs.createWriteStream(logPath, { flags: "a" });
  const child = spawn(command, args, {
    ...options,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  let openStreams = 2;
  const closeLogStream = () => {
    openStreams -= 1;
    if (openStreams === 0) log.end();
  };
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  child.stdout.once("end", closeLogStream);
  child.stderr.once("end", closeLogStream);
  return { child, logPath };
}

function stopProcess(child) {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") child.kill("SIGTERM");
    else process.kill(-child.pid, "SIGTERM");
  } catch {
    // ignore
  }
}

async function startTargetHttpAndWsServer() {
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
      <html>
        <head><title>Proxy E2E Target</title></head>
        <body>
          <h1 id="heading">Proxied HTTP OK</h1>
          <div id="ws-result">connecting</div>
          <label for="proxy-upload">Proxy upload</label>
          <input id="proxy-upload" type="file" />
          <script>
            const ws = new WebSocket("ws://" + location.host + "/ws");
            ws.addEventListener("open", () => ws.send("hello-tunnel"));
            ws.addEventListener("message", (ev) => {
              document.getElementById("ws-result").textContent = "WS_OK:" + ev.data;
            });
            ws.addEventListener("error", () => {
              document.getElementById("ws-result").textContent = "WS_ERROR";
            });
          </script>
        </body>
      </html>`);
  });

  const wss = new WebSocketServer({ server, path: "/ws" });
  // Client ports of guest WebSockets, in arrival order, so a scenario can find
  // which process opened its connection.
  const wsClientPorts = [];
  wss.on("connection", (ws, req) => {
    wsClientPorts.push(req.socket.remotePort);
    ws.on("message", (data) => {
      ws.send(`ack:${data.toString()}`);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Target server did not bind TCP port");
  return {
    port: address.port,
    wsClientPorts,
    close: async () => {
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Multi-server local WebSocket relay bridge (untrusted binary/text forwarder)
 * that tracks per-serverId client data connections and byte counts so we can
 * verify a dedicated secondary binary tunnel WebSocket carried guest traffic.
 */
async function startLocalRelayBridge() {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  const controlByServerId = new Map();
  const controlWaiters = new Map();
  const clientSockets = new Map();
  const pendingClientMessages = new Map();
  const statsByServerId = new Map();
  const rejectNextClient = new Set();
  let nextConnSeq = 0;

  function getStats(serverId) {
    let stats = statsByServerId.get(serverId);
    if (!stats) {
      stats = { clientConnections: 0, connections: [] };
      statsByServerId.set(serverId, stats);
    }
    return stats;
  }

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url ?? "/ws", "http://127.0.0.1");
    const serverId = url.searchParams.get("serverId") ?? "";
    const role = url.searchParams.get("role");
    const connectionId = url.searchParams.get("connectionId");

    if (role === "server" && !connectionId) {
      controlByServerId.set(serverId, ws);
      ws.send(JSON.stringify({ type: "sync", connectionIds: [] }));
      const waiters = controlWaiters.get(serverId);
      if (waiters) {
        controlWaiters.delete(serverId);
        for (const resolve of waiters) resolve();
      }
      return;
    }

    if (role === "client") {
      if (rejectNextClient.delete(serverId)) {
        ws.close(1011, "Fixture relay unavailable");
        return;
      }
      const id = `conn-${++nextConnSeq}`;
      const connStats = { id, clientToServerBytes: 0, serverToClientBytes: 0, binaryFrames: 0 };
      const stats = getStats(serverId);
      stats.clientConnections += 1;
      stats.connections.push(connStats);

      clientSockets.set(id, { ws, connStats });
      pendingClientMessages.set(id, []);
      ws.on("message", (data, isBinary) => {
        const queue = pendingClientMessages.get(id);
        if (queue) queue.push({ data, isBinary });
      });
      const control = controlByServerId.get(serverId);
      control?.send(JSON.stringify({ type: "connected", connectionId: id }));
      return;
    }

    if (role === "server" && connectionId) {
      const entry = clientSockets.get(connectionId);
      if (!entry) {
        ws.close(1008, "Unknown connectionId");
        return;
      }
      const { ws: clientWs, connStats } = entry;
      const queued = pendingClientMessages.get(connectionId) ?? [];
      pendingClientMessages.delete(connectionId);

      const byteLen = (data) =>
        Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data));

      for (const item of queued) {
        if (ws.readyState === WebSocket.OPEN) {
          connStats.clientToServerBytes += byteLen(item.data);
          if (item.isBinary) connStats.binaryFrames += 1;
          ws.send(item.data, { binary: item.isBinary });
        }
      }

      clientWs.removeAllListeners("message");
      clientWs.on("message", (data, isBinary) => {
        if (ws.readyState === WebSocket.OPEN) {
          connStats.clientToServerBytes += byteLen(data);
          if (isBinary) connStats.binaryFrames += 1;
          ws.send(data, { binary: isBinary });
        }
      });
      ws.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          connStats.serverToClientBytes += byteLen(data);
          if (isBinary) connStats.binaryFrames += 1;
          clientWs.send(data, { binary: isBinary });
        }
      });
      clientWs.on("close", (code, reason) => {
        if (ws.readyState === WebSocket.OPEN) ws.close(code, reason.toString());
      });
      ws.on("close", (code, reason) => {
        if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code, reason.toString());
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  return {
    port,
    getStats,
    rejectNextClient: (serverId) => rejectNextClient.add(serverId),
    waitForServerControl: (serverId) => {
      if (controlByServerId.has(serverId)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for relay control for ${serverId}`)),
          30_000,
        );
        const list = controlWaiters.get(serverId) ?? [];
        list.push(() => {
          clearTimeout(timer);
          resolve();
        });
        controlWaiters.set(serverId, list);
      });
    },
    close: async () => {
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
      }
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function sendWebSocketAsync(ws, data) {
  return new Promise((resolve, reject) => {
    ws.send(data, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

function setLegacyDaemonVersion(text) {
  try {
    const parsed = JSON.parse(text);
    if (
      parsed?.type === "session" &&
      parsed?.message?.type === "status" &&
      parsed?.message?.payload?.status === "server_info"
    ) {
      parsed.message.payload.version = "0.17.6";
      return JSON.stringify(parsed);
    }
  } catch {
    // pass through
  }
  return text;
}

function ignoreSendError() {}

async function bridgeLegacyDaemonConnection({
  relayDataWs,
  keyPair,
  upstreamDaemonPort,
  openSockets,
}) {
  const transport = {
    send: (data) => sendWebSocketAsync(relayDataWs, data),
    close: (code, reason) => relayDataWs.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  relayDataWs.on("message", (data, isBinary) => {
    if (!isBinary) {
      transport.onmessage?.({ data: data.toString("utf8"), isBinary: false });
      return;
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    transport.onmessage?.({ data: copy.buffer, isBinary: true });
  });
  relayDataWs.on("close", (code, reason) => transport.onclose?.(code, reason.toString()));
  relayDataWs.on("error", (err) => transport.onerror?.(err));

  const pendingFromClient = [];
  let upstreamWs = null;
  let upstreamOpen = false;

  let channel;
  try {
    channel = await openDaemonSecureChannel(transport, {
      daemonKeyPair: keyPair,
      events: {
        onmessage: (data) => {
          const payload = typeof data === "string" ? data : Buffer.from(data);
          if (upstreamOpen && upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(payload);
          } else {
            pendingFromClient.push(payload);
          }
        },
        onclose: () => {
          if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) upstreamWs.close();
        },
      },
    });
  } catch {
    return;
  }

  upstreamWs = new WebSocket(`ws://127.0.0.1:${upstreamDaemonPort}/ws`);
  openSockets.push(upstreamWs);

  upstreamWs.on("message", (data, isBinary) => {
    if (!isBinary) {
      const text = setLegacyDaemonVersion(data.toString("utf8"));
      void channel.send(text).catch(ignoreSendError);
      return;
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    void channel.send(copy.buffer).catch(ignoreSendError);
  });
  upstreamWs.on("close", () => channel.close());
  upstreamWs.once("open", () => {
    upstreamOpen = true;
    for (const item of pendingFromClient.splice(0)) {
      upstreamWs.send(item);
    }
  });
}

/**
 * Connects to the local relay as `serverId` using Noise NK E2EE, forwarding to a
 * real local Paseo daemon while reporting v0.17.6 in `server_info` to exercise the version cutoff.
 */
async function startLegacyDaemonRelayAdapter({ relayPort, serverId, upstreamDaemonPort }) {
  const keyPair = generateKeyPair();
  const publicKeyB64 = exportPublicKey(keyPair.publicKey);
  const openSockets = [];

  const controlWs = new WebSocket(
    `ws://127.0.0.1:${relayPort}/ws?serverId=${encodeURIComponent(serverId)}&role=server&v=2`,
  );
  openSockets.push(controlWs);

  controlWs.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    if (msg?.type !== "connected" || typeof msg.connectionId !== "string") return;

    const relayDataWs = new WebSocket(
      `ws://127.0.0.1:${relayPort}/ws?serverId=${encodeURIComponent(serverId)}&role=server&connectionId=${encodeURIComponent(msg.connectionId)}&v=2`,
    );
    openSockets.push(relayDataWs);

    relayDataWs.once("open", () => {
      void bridgeLegacyDaemonConnection({
        relayDataWs,
        keyPair,
        upstreamDaemonPort,
        openSockets,
      });
    });
  });

  await new Promise((resolve, reject) => {
    controlWs.once("open", resolve);
    controlWs.once("error", reject);
  });

  return {
    publicKeyB64,
    close: () => {
      for (const sock of openSockets) {
        try {
          sock.terminate();
        } catch {
          // ignore
        }
      }
    },
  };
}

function hostBrowserProxyPartition(serverId) {
  const digest = createHash("sha256").update(serverId, "utf8").digest("hex").slice(0, 16);
  return `persist:paseo-browser-host-${digest}`;
}

/**
 * Registers `connection` on the daemon at `daemonPort`, so clients of that daemon
 * reach the registered host only as a routed host through it.
 */
async function connectWhenReady({ daemonPort, password }) {
  // The port opens before the daemon admits sessions; it answers 503 until then.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const client = createHostClient(`127.0.0.1:${daemonPort}`, {
      clientId: "browser-proxy-e2e-host-registration",
      reconnect: { enabled: false },
      password,
    });
    try {
      await client.connect();
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      if (Date.now() > deadline) throw error;
      await delay(500);
    }
  }
}

async function registerRoutedHost({ daemonPort, password, connection, label }) {
  const origin = await connectWhenReady({ daemonPort, password });
  const paseo = createPaseoApi(origin);
  try {
    const registration = await paseo.hosts.add({ connection, label });
    await expect
      .poll(
        async () =>
          (await paseo.hosts.list()).hosts.find(
            (host) => host.registrationId === registration.registrationId,
          )?.status,
        { timeout: 30_000, intervals: [250, 500, 1000] },
      )
      .toBe("online");
  } finally {
    await paseo.dispose();
    await origin.close();
  }
}

/** Returns the PID that owns the local end of a loopback TCP connection, found with `ss`. */
function processOwningConnection({ localPort, peerPort }) {
  const sockets = execFileSync("ss", ["-Htnp", "state", "established"], { encoding: "utf8" });
  // Both ends of a loopback connection are listed; match "local peer" in order.
  const line = sockets.split("\n").find((candidate) => {
    const fields = candidate.trim().split(/\s+/);
    return fields.some(
      (field, index) =>
        field.endsWith(`:${localPort}`) && fields[index + 1]?.endsWith(`:${peerPort}`),
    );
  });
  const pid = line?.match(/pid=(\d+)/)?.[1];
  return pid ? Number(pid) : null;
}

/** Names the daemon a process belongs to: every daemon process inherits PASEO_SERVER_ID. */
function describeProcess(pid) {
  const environ = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  const serverId = environ.find((entry) => entry.startsWith("PASEO_SERVER_ID="))?.slice(16);
  const command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
  return { pid, serverId: serverId ?? null, command };
}

async function evaluateMainProcess(inspectorPort, expression) {
  const [target] = await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.on("message", (data) => {
        const response = JSON.parse(String(data));
        if (response.id !== 1) return;
        if (response.error || response.result?.exceptionDetails) reject(new Error(String(data)));
        else resolve(response.result.result.value);
      });
      socket.once("open", () =>
        socket.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: {
              expression: `(async () => { const electron = process.mainModule.require('electron'); ${expression} })()`,
              returnByValue: true,
              awaitPromise: true,
            },
          }),
        ),
      );
    });
  } finally {
    socket.close();
  }
}

/** Accepts the next native confirm dialog by clicking the button labeled `label`. */
async function acceptNextDialog(inspect, label) {
  await inspect(`const { dialog } = electron; const show = dialog.showMessageBox;
    dialog.showMessageBox = async (owner, options) => {
      dialog.showMessageBox = show;
      return { response: options.buttons.indexOf(${JSON.stringify(label)}), checkboxChecked: false };
    }; return true;`);
}

async function openBrowserProfileSettings(page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .locator('[data-testid="settings-sidebar"]:visible')
    .getByRole("button", { name: "Chat & panes", exact: true })
    .click();
  await expect(page.getByTestId("settings-browser-profile-row-default")).toBeVisible();
}

/**
 * On a host-proxied tab, creates and switches profiles, and proves each profile on the
 * host has its own storage while its requests still leave through the host daemon over
 * the host's one tunnel. Then clears and removes the profile from Settings.
 */
async function verifyHostProxiedProfiles({
  page,
  inspect,
  relayBridge,
  targetServer,
  targetUrl,
  hostPartition,
  routingPill,
  userData,
}) {
  const picker = () => page.locator('[data-testid="browser-profile-picker"]:visible');
  const hostWorkPartition = `${hostPartition}-profile-work`;
  const guestAt = (partition) => readGuestState(page, { exactPartition: partition });
  const runInGuest = (partition, code) =>
    page.evaluate(
      async (input) => {
        const wv = [...document.querySelectorAll("webview")].find(
          (el) => el.getAttribute("partition") === input.partition,
        );
        return await wv.executeJavaScript(input.code);
      },
      { partition, code },
    );
  const markGuest = (partition, marker) =>
    runInGuest(
      partition,
      `localStorage.setItem("partition_marker", ${JSON.stringify(marker)}); document.cookie = "profile=${marker}; Path=/; Max-Age=86400";`,
    );
  const cookieAt = (partition) => runInGuest(partition, "document.cookie");
  const choose = async (slug, name) => {
    await picker().click();
    await page.getByTestId(`browser-profile-option-${slug}`).click();
    await expect(picker()).toHaveAttribute("aria-label", `Browser profile: ${name}`);
  };
  const tunnelStats = () => {
    const stats = relayBridge.getStats("e2e-remote-host");
    return {
      clientConnections: stats.clientConnections,
      tunnelBytes: stats.connections[1]?.serverToClientBytes ?? 0,
    };
  };
  const loadedPage = {
    found: true,
    heading: "Proxied HTTP OK",
    wsResult: "WS_OK:ack:hello-tunnel",
  };
  const poll = (fn) => expect.poll(fn, { timeout: 30_000, intervals: [250, 500, 1000] });

  // 1. The profile picker is on the host-proxied tab; create Work there.
  await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Default");
  const before = tunnelStats();
  const wsCountBefore = targetServer.wsClientPorts.length;
  await picker().click();
  await page.getByTestId("browser-profile-create-trigger").click();
  await page.getByTestId("browser-create-profile-input").fill("Work");
  await page.getByTestId("browser-create-profile-submit").click();
  await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Work");
  await poll(() => guestAt(hostWorkPartition)).toMatchObject({ ...loadedPage, marker: null });

  // 2. Work still goes through the host: same SOCKS5 port, same tunnel, host daemon egress.
  const status = await page.evaluate(
    async () => await window.paseoDesktop.browser.getHostProxyStatus("e2e-remote-host"),
  );
  assert(
    status?.status === "ready" &&
      status.profilePartitions.default === hostPartition &&
      status.profilePartitions.work === hostWorkPartition &&
      typeof status.socksPort === "number",
    `Expected Default and Work bound to the host proxy, got ${JSON.stringify(status)}`,
  );
  const resolvedProxy = await inspect(
    `return await electron.session.fromPartition(${JSON.stringify(hostWorkPartition)}).resolveProxy("http://localhost:${targetServer.port}/");`,
  );
  assert(
    resolvedProxy.includes(`SOCKS5 127.0.0.1:${status.socksPort}`),
    `Expected Work to resolve to the host SOCKS5 port ${status.socksPort}, got ${resolvedProxy}`,
  );
  const after = tunnelStats();
  assert(
    after.clientConnections === before.clientConnections && after.tunnelBytes > before.tunnelBytes,
    `Expected Work to reuse the host tunnel, before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
  );
  const workWsPort = targetServer.wsClientPorts.slice(wsCountBefore).at(-1);
  assert(workWsPort, "Expected a guest WebSocket from the Work profile");
  const egressPid =
    process.platform === "linux"
      ? processOwningConnection({ localPort: workWsPort, peerPort: targetServer.port })
      : null;
  const egressProcess = egressPid ? describeProcess(egressPid) : "skipped: needs Linux";
  assert(
    process.platform !== "linux" || egressProcess.serverId === "e2e-remote-host",
    `Expected the remote daemon to own Work's target connection, got ${JSON.stringify(egressProcess)}`,
  );

  // 3. Default and Work keep separate storage and cookies on the same host.
  await markGuest(hostWorkPartition, "host-work");
  await choose("default", "Default");
  await poll(() => guestAt(hostPartition)).toMatchObject({
    ...loadedPage,
    marker: "from-host-partition",
  });
  assert(
    !(await cookieAt(hostPartition)).includes("profile=host-work"),
    "Expected the host Default profile not to see Work's cookie",
  );
  await choose("work", "Work");
  await poll(() => guestAt(hostWorkPartition)).toMatchObject({
    ...loadedPage,
    marker: "host-work",
  });

  // 4. Work on the local route is a different partition from Work on the host route.
  await routingPill.click();
  await expect(routingPill).toHaveAttribute(
    "aria-label",
    "Switch browser routing from Local to Remote Proxy Host",
    { timeout: 15_000 },
  );
  await poll(() => guestAt("persist:paseo-profile-work")).toMatchObject({
    ...loadedPage,
    marker: null,
  });
  await routingPill.click();
  await expect(routingPill).toHaveAttribute(
    "aria-label",
    "Switch browser routing from Remote Proxy Host to Local",
    { timeout: 15_000 },
  );
  await poll(() => guestAt(hostWorkPartition)).toMatchObject({
    ...loadedPage,
    marker: "host-work",
  });

  // 5. A second host tab on Default, to prove Clear and Remove leave Default alone.
  await openNewBrowserTabAndNavigate(page, targetUrl);
  await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Default");
  await poll(() => guestAt(hostPartition)).toMatchObject({
    ...loadedPage,
    marker: "from-host-partition",
  });

  // 6. Clear Work in Settings clears it on the host route too; Default keeps its data.
  const hostWorkDir = path.join(userData, "Partitions", hostWorkPartition.slice("persist:".length));
  await poll(() => fs.existsSync(hostWorkDir)).toBe(true);
  await openBrowserProfileSettings(page);
  await acceptNextDialog(inspect, "Clear data");
  await page.getByTestId("settings-browser-profile-menu-work").click();
  await page.getByTestId("settings-browser-profile-clear-work").click();
  await expect(page.getByText("Browser data cleared", { exact: true })).toBeVisible();
  await poll(() => guestAt(hostWorkPartition)).toMatchObject({ ...loadedPage, marker: null });
  assert(
    !(await cookieAt(hostWorkPartition)).includes("profile=host-work"),
    "Expected Clear data to remove Work's cookie on the host route",
  );
  await poll(() => guestAt(hostPartition)).toMatchObject({ marker: "from-host-partition" });

  // 7. Remove Work closes its host-proxied tab, revokes its proxy partition, and allows clean re-binding.
  await acceptNextDialog(inspect, "Remove");
  await page.getByTestId("settings-browser-profile-menu-work").click();
  await page.getByTestId("settings-browser-profile-remove-work").click();
  await expect(page.getByTestId("settings-browser-profile-row-work")).toHaveCount(0);
  await poll(() => fs.existsSync(hostWorkDir)).toBe(false);
  const statusAfterRemove = await page.evaluate(
    async () => await window.paseoDesktop.browser.getHostProxyStatus("e2e-remote-host"),
  );
  assert(
    statusAfterRemove?.status === "ready" &&
      statusAfterRemove.profilePartitions.default === hostPartition &&
      !("work" in statusAfterRemove.profilePartitions),
    `Expected Work partition to be purged from host proxy status, got ${JSON.stringify(statusAfterRemove)}`,
  );
  await page.getByTestId("settings-back-to-workspace").click();
  await poll(async () => (await guestAt(hostWorkPartition)).found).toBe(false);
  await poll(() => guestAt(hostPartition)).toMatchObject({ marker: "from-host-partition" });

  // Recreate Work: the retired slug stays revoked while the new slug ("work-2") binds cleanly.
  const hostWork2Partition = `${hostPartition}-profile-work-2`;
  await picker().click();
  await page.getByTestId("browser-profile-create-trigger").click();
  await page.getByTestId("browser-create-profile-input").fill("Work");
  await page.getByTestId("browser-create-profile-submit").click();
  await expect(picker()).toHaveAttribute("aria-label", "Browser profile: Work");
  await poll(() => guestAt(hostWork2Partition)).toMatchObject({ ...loadedPage, marker: null });
  const statusAfterRebind = await page.evaluate(
    async () => await window.paseoDesktop.browser.getHostProxyStatus("e2e-remote-host"),
  );
  assert(
    statusAfterRebind?.status === "ready" &&
      !("work" in statusAfterRebind.profilePartitions) &&
      statusAfterRebind.profilePartitions["work-2"] === hostWork2Partition &&
      typeof statusAfterRebind.socksPort === "number",
    `Expected recreated Work profile ("work-2") to bind while removed "work" stays purged, got ${JSON.stringify(statusAfterRebind)}`,
  );
  const reboundResolvedProxy = await inspect(
    `return await electron.session.fromPartition(${JSON.stringify(hostWork2Partition)}).resolveProxy("http://localhost:${targetServer.port}/");`,
  );
  assert(
    reboundResolvedProxy.includes(`SOCKS5 127.0.0.1:${statusAfterRebind.socksPort}`),
    `Expected recreated Work profile to resolve to host SOCKS5 port ${statusAfterRebind.socksPort}, got ${reboundResolvedProxy}`,
  );
  await choose("default", "Default");
  await poll(() => guestAt(hostPartition)).toMatchObject({ marker: "from-host-partition" });

  return {
    hostWorkPartition,
    socksPort: status.socksPort,
    resolvedProxy,
    reboundResolvedProxy,
    tunnelConnections: after.clientConnections,
    egressProcess,
    clearAndRemove: "passed",
  };
}

async function waitForAppPage(browser, expoPort) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (page.url().includes(`localhost:${expoPort}`)) return page;
      }
    }
    await delay(250);
  }
  throw new Error("Timed out waiting for Electron app renderer");
}

async function waitForDesktopStatus(page) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await page.evaluate(async () => {
        if (typeof window.paseoDesktop?.invoke !== "function") return null;
        return await window.paseoDesktop.invoke("desktop_daemon_status");
      });
      if (typeof status?.serverId === "string") return status;
    } catch {
      // retry
    }
    await delay(250);
  }
  throw new Error("Timed out waiting for Electron desktop bridge");
}

async function waitForFileJson(filePath) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
      } catch {
        // file may still be flushing
      }
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function readGuestState(page, filter) {
  return await page.evaluate(async (criteria) => {
    const webviews = [...document.querySelectorAll("webview")];
    const matching = webviews.find((wv) => {
      const part = wv.getAttribute("partition") ?? "";
      if (criteria.exactPartition) return part === criteria.exactPartition;
      if (criteria.partitionPrefix) return part.startsWith(criteria.partitionPrefix);
      return true;
    });
    if (!matching) {
      return {
        found: false,
        count: webviews.length,
        partitions: webviews.map((w) => w.getAttribute("partition")),
      };
    }
    try {
      const state = await matching.executeJavaScript(`(() => ({
        href: location.href,
        heading: document.getElementById("heading")?.textContent ?? null,
        wsResult: document.getElementById("ws-result")?.textContent ?? null,
        marker: localStorage.getItem("partition_marker"),
      }))()`);
      return {
        found: true,
        partition: matching.getAttribute("partition"),
        ...state,
      };
    } catch (error) {
      return {
        found: true,
        partition: matching.getAttribute("partition"),
        evalError: String(error),
      };
    }
  }, filter);
}

async function openNewBrowserTabAndNavigate(page, url) {
  // Click the visible workspace "+" new-tab button inside the active workspace pane
  const newTabBtn = page
    .getByRole("button", { name: "New tab", exact: true })
    .and(page.locator(":visible"))
    .first();
  await expect(newTabBtn).toBeVisible({ timeout: 30_000 });
  await newTabBtn.click();

  // An empty pane lists launchers as buttons; a pane with tabs opens a menu instead.
  const browserOption = page
    .getByRole("button", { name: /^Browser/i })
    .or(page.getByRole("menuitem", { name: /^Browser/i }))
    .and(page.locator(":visible"))
    .first();
  await expect(browserOption).toBeVisible({ timeout: 15_000 });
  await browserOption.click();

  const urlInput = page.getByLabel("Browser URL").and(page.locator(":visible")).first();
  await expect(urlInput).toBeVisible({ timeout: 30_000 });
  await urlInput.click();
  await urlInput.fill(url);
  await urlInput.press("Enter");
}

async function openScriptsMenu(page, workspace) {
  await page
    .getByTestId(`workspace-deck-entry-${workspace}`)
    .getByTestId("workspace-scripts-button")
    .click();
  const menu = page.getByTestId("workspace-scripts-menu");
  await expect(menu).toBeVisible();
  return menu;
}

async function startService(menu) {
  await menu.getByTestId("workspace-scripts-start-web").click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("button", { name: "Forward to this computer" })).toBeVisible();
}

async function openServiceForward(menu, serviceResponse) {
  await menu.getByRole("button", { name: "Forward to this computer" }).click();
  const addressButton = menu.getByRole("button", { name: /^Copy 127\.0\.0\.1:/ });
  await expect(addressButton).toBeVisible();
  const url = `http://${(await addressButton.textContent()).trim()}`;
  await expect
    .poll(async () => {
      try {
        return await (await fetch(url, { signal: AbortSignal.timeout(2000) })).text();
      } catch {
        return "";
      }
    })
    .toBe(serviceResponse);
  return url;
}

async function expectLocalForwardClosed(url) {
  await expect
    .poll(async () => {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        await response.body?.cancel();
        return response.status;
      } catch (error) {
        return error.cause?.code;
      }
    })
    .toBe("ECONNREFUSED");
}

async function verifyServiceForward(page, artifactDir) {
  const menu = await openScriptsMenu(page, "e2e-remote-host:wks-remote-proxy");
  await startService(menu);
  await menu.screenshot({ path: path.join(artifactDir, "05-service-menu.png") });
  const url = await openServiceForward(menu, "remote service");
  await menu.screenshot({ path: path.join(artifactDir, "05-forward-to-computer.png") });
  await menu.getByRole("button", { name: "Stop forwarding" }).click();
  await expect(menu.getByRole("button", { name: "Forward to this computer" })).toBeVisible();
  await expectLocalForwardClosed(url);
  await menu.getByTestId("workspace-scripts-stop-web").click();
}

async function verifyRoutedServiceForward(page, nextWorkspace) {
  const menu = await openScriptsMenu(page, "e2e-routed-host:wks-routed-proxy");
  await startService(menu);
  const stoppedUrl = await openServiceForward(menu, "routed service");
  await menu.getByTestId("workspace-scripts-stop-web").click();
  await expect(menu.getByRole("button", { name: "Forward to this computer" })).toBeHidden();
  await expectLocalForwardClosed(stoppedUrl);

  await startService(menu);
  const navigatedUrl = await openServiceForward(menu, "routed service");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await nextWorkspace.click();
  await expectLocalForwardClosed(navigatedUrl);
}

async function verifyServiceForwardRecovery(page, relayBridge) {
  const menu = await openScriptsMenu(page, "e2e-remote-host:wks-remote-proxy");
  await startService(menu);
  relayBridge.rejectNextClient("e2e-remote-host");
  await menu.getByRole("button", { name: "Forward to this computer" }).click();
  const error = menu.getByRole("alert");
  await expect(error).toHaveText(
    "Couldn’t start forwarding. Check the host connection and try again.",
  );
  const url = await openServiceForward(menu, "remote service");
  await expect(error).toBeHidden();
  await menu.getByRole("button", { name: "Stop forwarding" }).click();
  await expectLocalForwardClosed(url);
}

/**
 * Opens a browser tab on the routed host and proves the guest page loaded
 * through desktop -> local daemon -> routed daemon -> target.
 */
async function verifyRoutedHostBrowsing({ page, targetServer, targetUrl }) {
  const routedProfile = await page.evaluate(() =>
    JSON.parse(localStorage.getItem("@paseo:daemon-registry") ?? "[]").find(
      (host) => host.serverId === "e2e-routed-host",
    ),
  );
  assert(
    routedProfile?.connections.length === 1 &&
      routedProfile.connections[0].type === "routed" &&
      routedProfile.connections[0].originServerId === "e2e-local-host",
    `Expected the routed host to have only a route through the local host, got ${JSON.stringify(routedProfile)}`,
  );

  const routedWsButton = page
    .getByRole("button", {
      name: /^Routed Proxy Workspace(?:,|$)/,
    })
    .first();
  await expect(routedWsButton).toBeVisible({ timeout: timeoutMs });
  await routedWsButton.click();

  const wsCountBeforeRouted = targetServer.wsClientPorts.length;
  await openNewBrowserTabAndNavigate(page, targetUrl);

  const routedRoutingPill = page
    .getByTestId("browser-routing-pill")
    .and(page.locator(":visible"))
    .first();
  await expect(routedRoutingPill).toBeVisible({ timeout: 30_000 });
  await expect(routedRoutingPill).toHaveAttribute(
    "aria-label",
    "Switch browser routing from Routed Proxy Host to Local",
    { timeout: 30_000 },
  );

  const routedPartition = hostBrowserProxyPartition("e2e-routed-host");
  await expect
    .poll(async () => await readGuestState(page, { exactPartition: routedPartition }), {
      timeout: 30_000,
      intervals: [250, 500, 1000],
    })
    .toMatchObject({
      found: true,
      partition: routedPartition,
      heading: "Proxied HTTP OK",
      wsResult: "WS_OK:ack:hello-tunnel",
    });

  const routedProxyStatus = await page.evaluate(
    async () => await window.paseoDesktop.browser.getHostProxyStatus("e2e-routed-host"),
  );
  assert(
    routedProxyStatus?.status === "ready" &&
      routedProxyStatus.profilePartitions.default === routedPartition &&
      typeof routedProxyStatus.socksPort === "number",
    `Expected a ready routed host proxy, got ${JSON.stringify(routedProxyStatus)}`,
  );

  // The routed daemon, not the desktop or the local daemon, opened the guest's
  // WebSocket to the target.
  // The newest connection is the one the loaded page holds open.
  const routedWsClientPort = targetServer.wsClientPorts.slice(wsCountBeforeRouted).at(-1);
  assert(routedWsClientPort, "Expected a guest WebSocket from the routed tab");
  // Socket ownership comes from `ss` and `/proc`, so this proof runs on Linux only.
  const egressPid =
    process.platform === "linux"
      ? processOwningConnection({ localPort: routedWsClientPort, peerPort: targetServer.port })
      : null;
  const egressProcess = egressPid ? describeProcess(egressPid) : "skipped: needs Linux";
  assert(
    process.platform !== "linux" || egressProcess.serverId === "e2e-routed-host",
    `Expected the routed daemon to own the target connection, got ${JSON.stringify(egressProcess)}`,
  );

  return {
    partition: routedPartition,
    proxyStatus: routedProxyStatus.status,
    socksPort: routedProxyStatus.socksPort,
    egressProcess,
  };
}

async function createMcpClient({ daemonPort, password, paseoHome, callerAgentId }) {
  const url = new URL(`http://127.0.0.1:${daemonPort}/_internal/mcp/agents`);
  if (callerAgentId) {
    url.searchParams.set("callerAgentId", callerAgentId);
  }
  let requestInit;
  if (password) requestInit = { headers: { Authorization: `Bearer ${password}` } };
  else if (paseoHome) {
    const pidLock = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8"));
    requestInit = { dispatcher: new IpcAgent({ socketPath: pidLock.ownerEndpoint }) };
  }
  const transport = new StreamableHTTPClientTransport(url, { requestInit });
  return await experimental_createMCPClient({ transport });
}

async function createMcpCallerAgent({ daemonPort, password, paseoHome, workspaceId }) {
  const client = await createMcpClient({ daemonPort, password, paseoHome });
  try {
    const response = await client.callTool({
      name: "create_agent",
      args: {
        relationship: { kind: "detached" },
        workspace: { kind: "existing", workspaceId },
        title: `Browser boundary E2E caller (${workspaceId})`,
        provider: "mock/ten-second-stream",
        settings: { modeId: "load-test" },
        initialPrompt: "Remain available while browser automation checks run.",
      },
    });
    const agentId = response.structuredContent?.agentId;
    assert(
      typeof agentId === "string",
      `create_agent returned no agentId: ${JSON.stringify(response)}`,
    );
    return agentId;
  } finally {
    await client.close();
  }
}

async function callMcpBrowserTool(client, name, args = {}) {
  const response = await client.callTool({ name, args });
  const payload = response.structuredContent;
  assert(payload && payload.ok === true, `${name} failed: ${JSON.stringify(response)}`);
  return payload.result;
}

/**
 * Verifies cross-host tab isolation when local and remote daemons share an identical
 * workspaceId, and verifies remote browser_upload fails closed with browser_unsupported.
 */
async function verifyCrossHostAutomationAndUploadBoundary({
  localDaemonPort,
  localDaemonPassword,
  remoteDaemonPort,
  remoteHome,
  sharedWorkspaceId,
  targetUrl,
  runtimeDir,
}) {
  const localOnlyFile = path.join(runtimeDir, "local-host-file.txt");
  fs.writeFileSync(localOnlyFile, "local-host-file-content");

  const localAgentId = await createMcpCallerAgent({
    daemonPort: localDaemonPort,
    password: localDaemonPassword,
    workspaceId: sharedWorkspaceId,
  });
  const remoteAgentId = await createMcpCallerAgent({
    daemonPort: remoteDaemonPort,
    paseoHome: remoteHome,
    workspaceId: sharedWorkspaceId,
  });

  const localClient = await createMcpClient({
    daemonPort: localDaemonPort,
    password: localDaemonPassword,
    callerAgentId: localAgentId,
  });
  const remoteClient = await createMcpClient({
    daemonPort: remoteDaemonPort,
    paseoHome: remoteHome,
    callerAgentId: remoteAgentId,
  });

  let localBrowserId = null;
  let remoteBrowserId = null;
  try {
    const localTab = await callMcpBrowserTool(localClient, "browser_new_tab", { url: targetUrl });
    localBrowserId = localTab.browserId;
    await callMcpBrowserTool(localClient, "browser_wait", {
      browserId: localBrowserId,
      text: "Proxied HTTP OK",
      timeoutMs: 15_000,
    });

    const remoteTab = await callMcpBrowserTool(remoteClient, "browser_new_tab", { url: targetUrl });
    remoteBrowserId = remoteTab.browserId;
    await callMcpBrowserTool(remoteClient, "browser_wait", {
      browserId: remoteBrowserId,
      text: "Proxied HTTP OK",
      timeoutMs: 15_000,
    });

    // Each host sees only its own tab even though both share the same workspaceId.
    const localTabs = await callMcpBrowserTool(localClient, "browser_list_tabs");
    const remoteTabs = await callMcpBrowserTool(remoteClient, "browser_list_tabs");
    assert(
      localTabs.tabs.map((tab) => tab.browserId).includes(localBrowserId) &&
        !localTabs.tabs.map((tab) => tab.browserId).includes(remoteBrowserId),
      `Local list_tabs leaked cross-host tab: ${JSON.stringify(localTabs)}`,
    );
    assert(
      remoteTabs.tabs.map((tab) => tab.browserId).includes(remoteBrowserId) &&
        !remoteTabs.tabs.map((tab) => tab.browserId).includes(localBrowserId),
      `Remote list_tabs leaked cross-host tab: ${JSON.stringify(remoteTabs)}`,
    );

    // Direct tab commands across hosts with matching workspaceId return browser_tab_not_found.
    const remoteToLocal = await remoteClient.callTool({
      name: "browser_snapshot",
      args: { browserId: localBrowserId },
    });
    assert(
      remoteToLocal.structuredContent?.ok === false &&
        remoteToLocal.structuredContent?.error?.code === "browser_tab_not_found",
      `Expected cross-host snapshot to fail with browser_tab_not_found, got ${JSON.stringify(remoteToLocal.structuredContent)}`,
    );

    const localToRemote = await localClient.callTool({
      name: "browser_snapshot",
      args: { browserId: remoteBrowserId },
    });
    assert(
      localToRemote.structuredContent?.ok === false &&
        localToRemote.structuredContent?.error?.code === "browser_tab_not_found",
      `Expected local->remote snapshot to fail with browser_tab_not_found, got ${JSON.stringify(localToRemote.structuredContent)}`,
    );

    // Remote browser_upload targeting a local file fails closed with browser_unsupported.
    const remoteSnapshot = await callMcpBrowserTool(remoteClient, "browser_snapshot", {
      browserId: remoteBrowserId,
    });
    const refMatch = remoteSnapshot.snapshot.match(/Proxy upload"[^\n]*ref=(@e\d+)/);
    assert(
      refMatch,
      `Could not find file input ref in remote snapshot:\n${remoteSnapshot.snapshot}`,
    );
    const remoteUpload = await remoteClient.callTool({
      name: "browser_upload",
      args: {
        browserId: remoteBrowserId,
        ref: refMatch[1],
        filePaths: [localOnlyFile],
      },
    });
    assert(
      remoteUpload.structuredContent?.ok === false &&
        remoteUpload.structuredContent?.error?.code === "browser_unsupported",
      `Expected remote browser_upload to fail with browser_unsupported, got ${JSON.stringify(remoteUpload.structuredContent)}`,
    );
    const attachedCount = await callMcpBrowserTool(remoteClient, "browser_evaluate", {
      browserId: remoteBrowserId,
      function: "() => document.getElementById('proxy-upload')?.files?.length ?? -1",
    });
    assert(
      JSON.parse(attachedCount.resultJson) === 0,
      `Expected remote file input to remain empty, got ${attachedCount.resultJson}`,
    );

    return {
      crossHostTabIsolation: "passed",
      remoteUploadRejected: "passed",
    };
  } finally {
    if (localBrowserId) {
      await localClient
        .callTool({ name: "browser_close_tab", args: { browserId: localBrowserId } })
        .catch(() => undefined);
    }
    if (remoteBrowserId) {
      await remoteClient
        .callTool({ name: "browser_close_tab", args: { browserId: remoteBrowserId } })
        .catch(() => undefined);
    }
    await localClient.close().catch(() => undefined);
    await remoteClient.close().catch(() => undefined);
    fs.rmSync(localOnlyFile, { force: true });
  }
}

async function main() {
  const artifactDir =
    process.env.PASEO_DESKTOP_BROWSER_PROXY_E2E_ARTIFACT_DIR ??
    fs.mkdtempSync(path.join(os.tmpdir(), "paseo-browser-proxy-e2e-artifacts-"));
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-browser-proxy-e2e-"));
  fs.mkdirSync(artifactDir, { recursive: true });

  const localHome = path.join(runtimeDir, "local-home");
  const remoteHome = path.join(runtimeDir, "remote-home");
  const oldHome = path.join(runtimeDir, "old-home");
  const routedHome = path.join(runtimeDir, "routed-home");
  const userData = path.join(runtimeDir, "electron-user-data");
  const workspaceRoot = path.join(runtimeDir, "workspaces");

  const [
    localDaemonPort,
    remoteDaemonPort,
    oldDaemonPort,
    routedDaemonPort,
    expoPort,
    cdpPort,
    inspectorPort,
  ] = await Promise.all([
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
    reservePort(),
  ]);
  // The local daemon requires a password the renderer never sees, so the routed
  // tunnel can only authenticate to it with the desktop-managed local credential.
  const localDaemonPassword = "browser-proxy-e2e-local-password";

  const targetServer = await startTargetHttpAndWsServer();
  const relayBridge = await startLocalRelayBridge();
  const children = [];
  let legacyAdapter = null;
  let browser = null;
  let appPage = null;

  try {
    const sharedWorkspaceId = "wks-shared-scope";
    seedPaseoHome({
      paseoHome: localHome,
      listen: `127.0.0.1:${localDaemonPort}`,
      workspaceRoot,
      workspaceId: "wks-local-proxy",
      workspaceTitle: "Local Workspace",
      mcpEnabled: true,
      extraWorkspaces: [
        {
          workspaceId: sharedWorkspaceId,
          workspaceTitle: "Shared Local Scope",
          dirName: "shared-local",
        },
      ],
    });
    seedPaseoHome({
      paseoHome: remoteHome,
      listen: `127.0.0.1:${remoteDaemonPort}`,
      workspaceRoot,
      workspaceId: "wks-remote-proxy",
      workspaceTitle: "Remote Proxy Workspace",
      mcpEnabled: true,
      extraWorkspaces: [
        {
          workspaceId: sharedWorkspaceId,
          workspaceTitle: "Shared Remote Scope",
          dirName: "shared-remote",
        },
      ],
      relay: {
        enabled: true,
        endpoint: `127.0.0.1:${relayBridge.port}`,
        useTls: false,
      },
    });
    seedPaseoHome({
      paseoHome: oldHome,
      listen: `127.0.0.1:${oldDaemonPort}`,
      workspaceRoot,
      workspaceId: "wks-old-proxy",
      workspaceTitle: "Old Legacy Workspace",
    });
    seedPaseoHome({
      paseoHome: routedHome,
      listen: `127.0.0.1:${routedDaemonPort}`,
      workspaceRoot,
      workspaceId: "wks-routed-proxy",
      workspaceTitle: "Routed Proxy Workspace",
    });

    for (const [workspace, response] of [
      ["wks-remote-proxy", "remote service"],
      ["wks-routed-proxy", "routed service"],
    ]) {
      writeJson(path.join(workspaceRoot, workspace, "paseo.json"), {
        scripts: {
          web: {
            type: "service",
            command: `node -e "require('node:http').createServer((req,res) => res.end('${response}')).listen(Number(process.env.PASEO_PORT),'127.0.0.1')"`,
          },
        },
      });
    }

    const baseEnv = {
      ...process.env,
      PASEO_CORS_ORIGINS: "*",
      PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      PASEO_NODE_ENV: "development",
    };

    const supervisorEntry = path.join(rootDir, "packages/server/scripts/supervisor-entrypoint.ts");
    const daemonEnvFor = (name) => {
      const home = path.join(runtimeDir, `${name}-home`);
      fs.mkdirSync(home, { recursive: true });
      return createIsolatedTestDaemonEnv(baseEnv, home);
    };

    const localDaemon = spawnLogged(
      "local-daemon",
      process.execPath,
      ["--import", "tsx", supervisorEntry, "--dev"],
      {
        cwd: rootDir,
        env: {
          ...daemonEnvFor("local-daemon"),
          PASEO_HOME: localHome,
          PASEO_LISTEN: `127.0.0.1:${localDaemonPort}`,
          PASEO_SERVER_ID: "e2e-local-host",
          PASEO_PASSWORD: localDaemonPassword,
          PASEO_DESKTOP_MANAGED: "1",
        },
      },
      artifactDir,
    );
    children.push(localDaemon.child);

    const remoteDaemon = spawnLogged(
      "remote-daemon",
      process.execPath,
      ["--import", "tsx", supervisorEntry, "--dev"],
      {
        cwd: rootDir,
        env: {
          ...daemonEnvFor("remote-daemon"),
          PASEO_HOME: remoteHome,
          PASEO_LISTEN: `127.0.0.1:${remoteDaemonPort}`,
          PASEO_SERVER_ID: "e2e-remote-host",
        },
      },
      artifactDir,
    );
    children.push(remoteDaemon.child);

    const oldDaemon = spawnLogged(
      "old-daemon",
      process.execPath,
      ["--import", "tsx", supervisorEntry, "--dev"],
      {
        cwd: rootDir,
        env: {
          ...daemonEnvFor("old-daemon"),
          PASEO_HOME: oldHome,
          PASEO_LISTEN: `127.0.0.1:${oldDaemonPort}`,
          PASEO_SERVER_ID: "e2e-old-host",
        },
      },
      artifactDir,
    );
    children.push(oldDaemon.child);

    const routedDaemon = spawnLogged(
      "routed-daemon",
      process.execPath,
      ["--import", "tsx", supervisorEntry, "--dev"],
      {
        cwd: rootDir,
        env: {
          ...daemonEnvFor("routed-daemon"),
          PASEO_HOME: routedHome,
          PASEO_LISTEN: `127.0.0.1:${routedDaemonPort}`,
          PASEO_SERVER_ID: "e2e-routed-host",
        },
      },
      artifactDir,
    );
    children.push(routedDaemon.child);

    await Promise.all([
      waitForPort(localDaemonPort, "local daemon", localDaemon),
      waitForPort(remoteDaemonPort, "remote daemon", remoteDaemon),
      waitForPort(oldDaemonPort, "old daemon", oldDaemon),
      waitForPort(routedDaemonPort, "routed daemon", routedDaemon),
    ]);

    // The app gets no direct entry for the routed host; it discovers it on the local daemon.
    await registerRoutedHost({
      daemonPort: localDaemonPort,
      password: localDaemonPassword,
      connection: `127.0.0.1:${routedDaemonPort}`,
      label: "Routed Proxy Host",
    });

    await relayBridge.waitForServerControl("e2e-remote-host");
    const remoteKeyPair = await waitForFileJson(path.join(remoteHome, "daemon-keypair.json"));

    legacyAdapter = await startLegacyDaemonRelayAdapter({
      relayPort: relayBridge.port,
      serverId: "e2e-old-host",
      upstreamDaemonPort: oldDaemonPort,
    });
    await relayBridge.waitForServerControl("e2e-old-host");

    const desktopArgs = [
      process.execPath,
      devRunner,
      `--inspect=127.0.0.1:${inspectorPort}`,
      ...(process.platform === "linux" ? ["--no-sandbox"] : []),
    ];
    const desktopCommand = process.platform === "linux" ? "xvfb-run" : desktopArgs.shift();
    const desktopCommandArgs =
      process.platform === "linux"
        ? ["-a", "--server-args=-screen 0 1280x800x24", ...desktopArgs]
        : desktopArgs;

    const desktop = spawnLogged(
      "desktop",
      desktopCommand,
      desktopCommandArgs,
      {
        cwd: rootDir,
        env: {
          ...baseEnv,
          PASEO_HOME: localHome,
          PASEO_LISTEN: `127.0.0.1:${localDaemonPort}`,
          PASEO_DAEMON_ENDPOINT: `localhost:${localDaemonPort}`,
          EXPO_UNSTABLE_HEADLESS: "1",
          EXPO_PORT: String(expoPort),
          EXPO_DEV_URL: `http://localhost:${expoPort}`,
          PASEO_ELECTRON_REMOTE_DEBUGGING_PORT: String(cdpPort),
          PASEO_ELECTRON_USER_DATA_DIR: userData,
          PASEO_ELECTRON_FLAGS: `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${cdpPort}`,
        },
      },
      artifactDir,
    );
    children.push(desktop.child);
    await waitForPort(cdpPort, "Electron CDP", desktop);

    browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
    const page = await waitForAppPage(browser, expoPort);
    appPage = page;
    await hideDeveloperToasts(page);
    await waitForDesktopStatus(page);

    await expect(page.getByRole("button", { name: "Local Workspace", exact: true })).toBeVisible({
      timeout: timeoutMs,
    });
    const connectionPrompt = page.getByTestId("add-host-method-modal");
    if (await connectionPrompt.isVisible()) {
      await connectionPrompt.getByRole("button", { name: "Close", exact: true }).click();
    }

    // Register both remote hosts (connected via our local relay bridge)
    await page.evaluate(
      ({ relayPort, remotePubKey, oldPubKey }) => {
        const key = "@paseo:daemon-registry";
        const registry = JSON.parse(localStorage.getItem(key) ?? "[]");
        const now = new Date().toISOString();
        const remoteConn = {
          id: `relay:127.0.0.1:${relayPort}:remote`,
          type: "relay",
          relayEndpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          daemonPublicKeyB64: remotePubKey,
          minimumSecurityMode: "protected",
        };
        const oldConn = {
          id: `relay:127.0.0.1:${relayPort}:old`,
          type: "relay",
          relayEndpoint: `127.0.0.1:${relayPort}`,
          useTls: false,
          daemonPublicKeyB64: oldPubKey,
        };
        registry.push(
          {
            serverId: "e2e-remote-host",
            label: "Remote Proxy Host",
            connections: [remoteConn],
            preferredConnectionId: remoteConn.id,
            createdAt: now,
            updatedAt: now,
          },
          {
            serverId: "e2e-old-host",
            label: "Old Legacy Host",
            connections: [oldConn],
            preferredConnectionId: oldConn.id,
            createdAt: now,
            updatedAt: now,
          },
        );
        localStorage.setItem(key, JSON.stringify(registry));
      },
      {
        relayPort: relayBridge.port,
        remotePubKey: remoteKeyPair.publicKeyB64,
        oldPubKey: legacyAdapter.publicKeyB64,
      },
    );

    await page.reload();
    await hideDeveloperToasts(page);

    const targetUrl = `http://localhost:${targetServer.port}/`;

    // -------------------------------------------------------------------------
    // 1. Proxied <webview> loads HTTP + WebSocket through real daemon tunnel
    // -------------------------------------------------------------------------
    const remoteWsButton = page
      .getByRole("button", {
        name: /^Remote Proxy Workspace(?:,|$)/,
      })
      .first();
    await expect(remoteWsButton).toBeVisible({ timeout: timeoutMs });
    await remoteWsButton.click();

    if (process.env.PASEO_DESKTOP_SERVICE_FORWARD_ONLY === "1") {
      await verifyServiceForwardRecovery(page, relayBridge);
      console.log("PASS: displayed a translated forwarding error and recovered on retry.");
      return;
    }

    await openNewBrowserTabAndNavigate(page, targetUrl);

    const routingPill = page
      .getByTestId("browser-routing-pill")
      .and(page.locator(":visible"))
      .first();
    await expect(routingPill).toBeVisible({ timeout: 30_000 });
    await expect(routingPill).toHaveAttribute(
      "aria-label",
      "Switch browser routing from Remote Proxy Host to Local",
    );

    await expect
      .poll(
        async () => await readGuestState(page, { partitionPrefix: "persist:paseo-browser-host-" }),
        { timeout: 30_000, intervals: [250, 500, 1000] },
      )
      .toMatchObject({
        found: true,
        heading: "Proxied HTTP OK",
        wsResult: "WS_OK:ack:hello-tunnel",
      });

    const hostGuest = await readGuestState(page, {
      partitionPrefix: "persist:paseo-browser-host-",
    });
    assert(
      /^persist:paseo-browser-host-[0-9a-f]{16}$/.test(hostGuest.partition),
      `Expected deterministic host proxy partition, got ${hostGuest.partition}`,
    );

    // Prove traffic genuinely traversed a dedicated secondary E2EE binary tunnel
    // WebSocket on the relay bridge (connection #1 is control; connection #2 is tunnel!).
    const remoteRelayStats = relayBridge.getStats("e2e-remote-host");
    assert(
      remoteRelayStats.clientConnections >= 2,
      `Expected >= 2 relay connections (control + secondary tunnel), got ${remoteRelayStats.clientConnections}`,
    );
    const secondaryTunnelConn = remoteRelayStats.connections[1];
    assert(
      secondaryTunnelConn &&
        secondaryTunnelConn.clientToServerBytes > 0 &&
        secondaryTunnelConn.serverToClientBytes > 0 &&
        secondaryTunnelConn.binaryFrames > 0,
      `Expected binary traffic on secondary tunnel WebSocket, got ${JSON.stringify(secondaryTunnelConn)}`,
    );

    // Write storage marker in host proxy partition to verify isolation on toggle
    await page.evaluate(async () => {
      const wv = [...document.querySelectorAll("webview")].find((el) =>
        (el.getAttribute("partition") ?? "").startsWith("persist:paseo-browser-host-"),
      );
      await wv.executeJavaScript('localStorage.setItem("partition_marker", "from-host-partition")');
    });

    await page.screenshot({ path: path.join(artifactDir, "01-proxied-host-loaded.png") });

    // -------------------------------------------------------------------------
    // 2. Toggling <host> <-> Local switches partition cleanly with isolation
    // -------------------------------------------------------------------------
    await routingPill.click();
    await expect(routingPill).toHaveAttribute(
      "aria-label",
      "Switch browser routing from Local to Remote Proxy Host",
      { timeout: 15_000 },
    );

    await expect
      .poll(async () => await readGuestState(page, { exactPartition: "persist:paseo-browser" }), {
        timeout: 30_000,
        intervals: [250, 500, 1000],
      })
      .toMatchObject({
        found: true,
        partition: "persist:paseo-browser",
        heading: "Proxied HTTP OK",
        wsResult: "WS_OK:ack:hello-tunnel",
        marker: null,
      });

    await page.screenshot({ path: path.join(artifactDir, "02-toggled-local.png") });

    // Toggle back to <host>
    await routingPill.click();
    await expect(routingPill).toHaveAttribute(
      "aria-label",
      "Switch browser routing from Remote Proxy Host to Local",
      { timeout: 15_000 },
    );

    await expect
      .poll(async () => await readGuestState(page, { exactPartition: hostGuest.partition }), {
        timeout: 30_000,
        intervals: [250, 500, 1000],
      })
      .toMatchObject({
        found: true,
        partition: hostGuest.partition,
        heading: "Proxied HTTP OK",
        wsResult: "WS_OK:ack:hello-tunnel",
        marker: "from-host-partition",
      });

    // -------------------------------------------------------------------------
    // 3. Browser profiles on the host-proxied tab
    // -------------------------------------------------------------------------
    const hostProfiles = await verifyHostProxiedProfiles({
      page,
      inspect: (expression) => evaluateMainProcess(inspectorPort, expression),
      relayBridge,
      targetServer,
      targetUrl,
      hostPartition: hostGuest.partition,
      routingPill,
      userData,
    });
    await page.screenshot({ path: path.join(artifactDir, "03-host-profiles.png") });

    // -------------------------------------------------------------------------
    // 4. Daemon below v0.18.0 fails closed + Browse locally
    // -------------------------------------------------------------------------
    const oldWsButton = page
      .getByRole("button", {
        name: /^Old Legacy Workspace(?:,|$)/,
      })
      .first();
    await expect(oldWsButton).toBeVisible({ timeout: timeoutMs });
    await oldWsButton.click();

    await openNewBrowserTabAndNavigate(page, targetUrl);

    const statusPanel = page
      .getByTestId("browser-proxy-status")
      .and(page.locator(":visible"))
      .first();
    await expect(statusPanel).toBeVisible({ timeout: 20_000 });
    await expect(statusPanel).toContainText("Update Old Legacy Host");

    // Verify NO webview was created for the old daemon tab while failing closed!
    const oldTabWebviewCount = await page.evaluate(() => {
      const statusEl = document.querySelector('[data-testid="browser-proxy-status"]');
      const clip = statusEl?.closest('[data-testid^="browser-webview-clip-"]');
      const browserId = clip?.getAttribute("data-testid")?.replace("browser-webview-clip-", "");
      if (!browserId) return -1;
      return document.querySelectorAll(`webview[data-paseo-browser-id="${browserId}"]`).length;
    });
    assert(
      oldTabWebviewCount === 0,
      `Expected 0 mounted webviews while failing closed on old daemon, got ${oldTabWebviewCount}`,
    );

    await page.screenshot({ path: path.join(artifactDir, "03-old-daemon-fail-closed.png") });

    // Click Browse locally -> switches cleanly to Local partition and loads page
    await page
      .getByTestId("browser-proxy-browse-locally")
      .and(page.locator(":visible"))
      .first()
      .click();
    await expect(statusPanel).toBeHidden({ timeout: 15_000 });
    const oldRoutingPill = page
      .getByTestId("browser-routing-pill")
      .and(page.locator(":visible"))
      .first();
    await expect(oldRoutingPill).toHaveAttribute(
      "aria-label",
      /Switch browser routing from Local to /,
      { timeout: 15_000 },
    );
    await expect
      .poll(async () => await readGuestState(page, { exactPartition: "persist:paseo-browser" }), {
        timeout: 30_000,
        intervals: [250, 500, 1000],
      })
      .toMatchObject({
        found: true,
        partition: "persist:paseo-browser",
        heading: "Proxied HTTP OK",
      });

    await page.screenshot({ path: path.join(artifactDir, "04-old-daemon-browse-locally.png") });

    // -------------------------------------------------------------------------
    // 5. Routed host: desktop -> local daemon -> routed daemon -> target
    // -------------------------------------------------------------------------
    const routedHost = await verifyRoutedHostBrowsing({
      page,
      targetServer,
      targetUrl,
    });
    await page.screenshot({ path: path.join(artifactDir, "05-routed-host-loaded.png") });

    // -------------------------------------------------------------------------
    // 6. Cross-host tab isolation & remote browser_upload rejection
    // -------------------------------------------------------------------------
    const crossHostBoundary = await verifyCrossHostAutomationAndUploadBoundary({
      localDaemonPort,
      localDaemonPassword,
      remoteDaemonPort,
      remoteHome,
      sharedWorkspaceId,
      targetUrl,
      runtimeDir,
    });

    await verifyRoutedServiceForward(page, remoteWsButton);
    await verifyServiceForward(page, artifactDir);

    console.log(
      JSON.stringify(
        {
          status: "PASS",
          hostPartition: hostGuest.partition,
          remoteRelayConnections: remoteRelayStats.clientConnections,
          secondaryTunnelBytes: {
            clientToServer: secondaryTunnelConn.clientToServerBytes,
            serverToClient: secondaryTunnelConn.serverToClientBytes,
            binaryFrames: secondaryTunnelConn.binaryFrames,
          },
          togglePartitionIsolation: "passed",
          hostProfiles,
          oldDaemonFailClosedAndBrowseLocally: "passed",
          routedHost,
          crossHostBoundary,
          serviceForwards: "passed",
          artifactDir,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    await appPage
      ?.screenshot({ path: path.join(artifactDir, "failure.png") })
      .catch(() => undefined);
    throw error;
  } finally {
    await browser?.close().catch(() => undefined);
    legacyAdapter?.close();
    for (const child of children.toReversed()) stopProcess(child);
    await relayBridge.close().catch(() => undefined);
    await targetServer.close().catch(() => undefined);
    await delay(500);
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // ignore
    }
  }
}

await main();
