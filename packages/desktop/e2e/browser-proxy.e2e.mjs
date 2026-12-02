#!/usr/bin/env node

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
import { chromium } from "playwright";
import { expect } from "@playwright/test";
import { WebSocket, WebSocketServer } from "ws";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { exportPublicKey, generateKeyPair, openDaemonSecureChannel } from "@getpaseo/relay/e2ee";
import { hideDeveloperToasts } from "../../app/e2e/support/developer-ui.mjs";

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

function seedPaseoHome({ paseoHome, listen, workspaceRoot, workspaceId, workspaceTitle, relay }) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const cwd = path.join(workspaceRoot, workspaceId);
  fs.mkdirSync(cwd, { recursive: true });
  const projects = [
    {
      projectId: `project-${workspaceId}`,
      rootPath: cwd,
      kind: "non_git",
      displayName: workspaceTitle,
      customName: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
    },
  ];
  const workspaces = [
    {
      workspaceId,
      projectId: projects[0].projectId,
      cwd,
      kind: "directory",
      displayName: workspaceTitle,
      title: workspaceTitle,
      branch: null,
      baseBranch: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
      pinnedAt: null,
    },
  ];

  writeJson(path.join(paseoHome, "config.json"), {
    version: 1,
    daemon: {
      listen,
      relay: relay ?? { enabled: false },
      mcp: { enabled: false, injectIntoAgents: false },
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

  const browserOption = page
    .getByRole("button", { name: /^Browser/i })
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
      routedProxyStatus.partition === routedPartition &&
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

  const [localDaemonPort, remoteDaemonPort, oldDaemonPort, routedDaemonPort, expoPort, cdpPort] =
    await Promise.all([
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

  try {
    seedPaseoHome({
      paseoHome: localHome,
      listen: `127.0.0.1:${localDaemonPort}`,
      workspaceRoot,
      workspaceId: "wks-local-proxy",
      workspaceTitle: "Local Workspace",
    });
    seedPaseoHome({
      paseoHome: remoteHome,
      listen: `127.0.0.1:${remoteDaemonPort}`,
      workspaceRoot,
      workspaceId: "wks-remote-proxy",
      workspaceTitle: "Remote Proxy Workspace",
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

    const localDaemon = spawnLogged(
      "local-daemon",
      process.execPath,
      ["--import", "tsx", path.join(rootDir, "packages/server/scripts/dev-runner.ts")],
      {
        cwd: rootDir,
        env: {
          ...baseEnv,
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
      ["--import", "tsx", path.join(rootDir, "packages/server/scripts/dev-runner.ts")],
      {
        cwd: rootDir,
        env: {
          ...baseEnv,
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
      ["--import", "tsx", path.join(rootDir, "packages/server/scripts/dev-runner.ts")],
      {
        cwd: rootDir,
        env: {
          ...baseEnv,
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
      ["--import", "tsx", path.join(rootDir, "packages/server/scripts/dev-runner.ts")],
      {
        cwd: rootDir,
        env: {
          ...baseEnv,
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
    // 3. Daemon below v0.18.0 fails closed + Browse locally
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
    // 4. Routed host: desktop -> local daemon -> routed daemon -> target
    // -------------------------------------------------------------------------
    const routedHost = await verifyRoutedHostBrowsing({
      page,
      targetServer,
      targetUrl,
    });
    await page.screenshot({ path: path.join(artifactDir, "05-routed-host-loaded.png") });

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
          oldDaemonFailClosedAndBrowseLocally: "passed",
          routedHost,
          artifactDir,
        },
        null,
        2,
      ),
    );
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
