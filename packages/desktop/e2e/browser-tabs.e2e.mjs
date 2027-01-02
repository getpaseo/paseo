#!/usr/bin/env node

import { Agent as IpcAgent } from "undici";
import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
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
import { hideDeveloperToasts } from "../../app/e2e/support/developer-ui.mjs";
import { startStaticWebServer } from "../../app/e2e/support/static-web-server.mjs";
import { createIsolatedTestDaemonEnv } from "../../server/src/test-utils/isolated-daemon-env.mjs";
import { resolveDevElectronArgs } from "../scripts/dev-runner-args.mjs";
import { runProfileJourney, accountFixture } from "./browser-profiles.electron.mjs";
import { runAdaptiveThemeRegression } from "./appearance-theme.electron.mjs";
import { runCompactComposerRegression } from "./compact-composer.electron.mjs";
import { buildFillFixture, verifyReactFormFill } from "./browser-fill.electron.mjs";
import {
  buildFocusFixture,
  FOCUS_FIXTURE_PATH,
  runBrowserFocusIsolationRegression,
} from "./browser-focus.electron.mjs";
import { runBrowserPermissionsRegression } from "./browser-permissions.electron.mjs";
import { runBrowserTabDragRegression } from "./browser-tab-drag.electron.mjs";
import { runSettingsMemoryRegression } from "./settings-memory.electron.mjs";

import {
  seedAuthenticationFixtures,
  runAuthenticationRegression,
} from "./provider-authentication.electron.mjs";

import { seedPluginLinks, runPluginLinksRegression } from "./plugin-links.electron.mjs";
import { runWorkspaceSwitcherDesktopRegression } from "./workspace-switcher.electron.mjs";
import { readComposerText } from "./support/composer.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(scriptDir, "..");
const rootDir = path.resolve(desktopDir, "../..");
const devRunner = path.join(desktopDir, "scripts", "dev-runner.mjs");
const workspaceIds = [
  "desktop-browser-original",
  "desktop-browser-evict-one",
  "desktop-browser-evict-two",
  "desktop-browser-evict-three",
];
const timeoutMs = 90_000;
// A cold Metro bundle must finish before the renderer can show its first workspace. With an
// empty Metro cache on Linux/Xvfb, the workspace row took 141.8 s, 132.3 s of it in Metro.
const desktopStartupTimeoutMs = 240_000;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// Holds every listener until all are bound, so the ports differ from each other. They are picked
// below the range the kernel serves port 0 from, so a daemon that opens a server on a free port is
// never handed one of these before the child it belongs to binds it.
async function reservePorts(count) {
  const servers = [];
  try {
    while (servers.length < count) {
      const server = net.createServer();
      server.unref();
      const bound = await new Promise((resolve, reject) => {
        server.once("error", (error) => {
          if (error.code === "EADDRINUSE") resolve(false);
          else reject(error);
        });
        server.listen(randomInt(20_000, 30_000), "127.0.0.1", () => resolve(true));
      });
      if (bound) servers.push(server);
    }
    return servers.map((server) => server.address().port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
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

async function waitForPortClosed(port, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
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
    if (!connected) return;
    await delay(150);
  }
  throw new Error(`Timed out waiting for ${label} on port ${port} to close`);
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function seedPaseoHome(paseoHome, listen, workspaceRoot, useSiblingWorkspace = false) {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const projects = workspaceIds.map((workspaceId, index) => {
    const cwd = path.join(workspaceRoot, `workspace-${index + 1}`);
    fs.mkdirSync(cwd, { recursive: true });
    return {
      projectId: `project-${workspaceId}`,
      rootPath: cwd,
      kind: "non_git",
      displayName: `Desktop browser project ${index + 1}`,
      customName: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      archivedAt: null,
    };
  });
  const workspaces = workspaceIds.map((workspaceId, index) => ({
    workspaceId,
    projectId: projects[useSiblingWorkspace && index === 1 ? 0 : index].projectId,
    cwd: projects[index].rootPath,
    kind: "directory",
    displayName: `Desktop browser workspace ${index + 1}`,
    title: `Desktop browser workspace ${index + 1}`,
    branch: null,
    baseBranch: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: null,
    pinnedAt: null,
  }));

  writeJson(path.join(paseoHome, "config.json"), {
    version: 1,
    daemon: {
      listen,
      relay: { enabled: false },
      mcp: { enabled: true, injectIntoAgents: true },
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
    // The process may exit between the liveness check and signal delivery.
  }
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
  throw new Error("Timed out waiting for the real Electron app renderer");
}

async function waitForDesktopStatus(page) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const status = await page.evaluate(async () => {
        if (typeof window.paseoDesktop?.invoke !== "function") return null;
        return await window.paseoDesktop.invoke("desktop_daemon_status");
      });
      if (typeof status?.serverId === "string") return status;
    } catch (error) {
      // Metro may replace the renderer execution context during its initial load.
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(
    `Timed out waiting for the Electron desktop bridge${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

async function settleDesktopStartup(page, { approveSeededPlugin = false } = {}) {
  // The plugin-links regression adds a second host with the same workspace IDs.
  await expect(
    page.getByTestId(/^sidebar-workspace-row-.*:desktop-browser-original$/).first(),
  ).toBeVisible({ timeout: desktopStartupTimeoutMs });
  if (approveSeededPlugin) {
    const approvalPrompt = page.getByTestId("plugin-execution-approval");
    await expect(approvalPrompt).toBeVisible({ timeout: desktopStartupTimeoutMs });
    await expect(page.getByTestId("plugin-execution-approval-plugin")).toContainText("link-check");
    await approvalPrompt.getByRole("button", { name: "Allow", exact: true }).click();
    await expect(approvalPrompt).toBeHidden();
  }
  await expect(page.getByRole("button", { name: "Plugin links QA", exact: true })).toBeVisible({
    timeout: desktopStartupTimeoutMs,
  });
  // The dev launcher supplies its package directory as an open-project request.
  // Before the local host connects, that request opens the connection prompt.
  // Finish startup before exercising the unrelated Settings/browser workflows.
  const connectionPrompt = page.getByTestId("add-host-method-modal");
  if (await connectionPrompt.isVisible()) {
    await connectionPrompt.getByRole("button", { name: "Close", exact: true }).click();
    await expect(connectionPrompt).toBeHidden();
  }
}

const CSP_PAGE_PATH = "/csp-no-eval";
const SANDBOXED_TEXT_PATH = "/sandboxed-text";
const UPLOAD_FIXTURE_PATH = "/upload-fixture";

async function startTargetPage() {
  const fillFixture = await buildFillFixture();
  const focusFixture = buildFocusFixture();
  const server = createServer((request, response) => {
    if (request.url?.startsWith("/profile-account")) {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(accountFixture(request.headers.cookie ?? ""));
      return;
    }
    if (request.url === "/react-fill") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(fillFixture);
      return;
    }
    if (request.url === FOCUS_FIXTURE_PATH) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(focusFixture);
      return;
    }
    if (request.url === UPLOAD_FIXTURE_PATH) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(`<!doctype html>
        <html>
          <head><title>Upload fixture</title></head>
          <body>
            <h1>Upload fixture</h1>
            <label for="file-upload">File upload</label>
            <input id="file-upload" type="file" />
            <button>Browse files</button>
            <input type="file" hidden aria-label="Direct upload" />
            <div hidden>
              <input id="attachment" type="file" aria-label="Attachment" />
              <input type="file" disabled aria-label="Disabled upload" />
              <button>Hidden action</button>
            </div>
          </body>
        </html>`);
      return;
    }
    if (request.url === CSP_PAGE_PATH) {
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self'; script-src 'self'",
      });
      response.end("<!doctype html><title>CSP page</title><h1>CSP page heading</h1>");
      return;
    }
    if (request.url === SANDBOXED_TEXT_PATH) {
      response.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      });
      response.end("Sandboxed text document");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(`<!doctype html>
      <html>
        <head><title>Desktop browser target</title>
          <style>body { min-height: 100vh; background: rgb(255, 0, 0); }</style>
          <script>
            window.firstCookie = ${JSON.stringify(request.headers.cookie ?? "").replaceAll("<", "\\u003c")};
            window.frameCount = 0;
            function tick() { window.frameCount++; requestAnimationFrame(tick); }
            requestAnimationFrame(tick);
          </script>
        </head>
        <body>
          <button id="bridge-target" onclick="this.textContent = 'Clicked'">Bridge target</button>
          <label for="typing-target">Typing target</label>
          <input id="typing-target" />
          <button id="selector-target" onclick="this.textContent = 'Clicked'">Selector target</button>
          <div style="position: relative">
            <button id="covered-target" onclick="this.textContent = 'Clicked'">Covered target</button>
            <div style="position: absolute; inset: 0; pointer-events: none">Decoration</div>
          </div>
          <fieldset disabled>
            <p id="disabled-group-status">Address validation pending</p>
          </fieldset>
        </body>
      </html>`);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Target page did not bind a TCP port");
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

// browser_logs must report what the server answered: a 404 may not look like a 200.
async function verifyNetworkLogsReportStatus(client) {
  const server = createServer((request, response) => {
    response.writeHead(request.url === "/missing" ? 404 : 200, {
      "content-type": "text/html; charset=utf-8",
    });
    response.end("<!doctype html><title>Status page</title><h1>Status page heading</h1>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert(address && typeof address !== "string", "Status page did not bind a TCP port");
  let browserId = null;
  try {
    const created = await callBrowserTool(client, "browser_new_tab", {
      url: `http://127.0.0.1:${address.port}/`,
    });
    browserId = created.browserId;
    assert(
      typeof browserId === "string",
      "browser_new_tab returned no browserId for the status page",
    );
    await callBrowserTool(client, "browser_wait", {
      browserId,
      text: "Status page heading",
      timeoutMs: 15_000,
    });
    const fetched = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function:
        "async () => { const response = await fetch('/missing'); await response.text(); return response.status; }",
    });
    assert(
      JSON.parse(fetched.resultJson) === 404,
      `The status page did not answer 404: ${fetched.resultJson}`,
    );
    // The browser records a request's timing entry a moment after the response completes.
    const deadline = Date.now() + 5_000;
    let seen = [];
    while (Date.now() < deadline) {
      const logs = await callBrowserTool(client, "browser_logs", { browserId });
      seen = logs.network.map((entry) => ({
        pathname: new URL(entry.url).pathname,
        status: entry.status ?? null,
      }));
      const reported = (pathname, status) =>
        seen.some((entry) => entry.pathname === pathname && entry.status === status);
      if (reported("/missing", 404) && reported("/", 200)) return;
      await delay(100);
    }
    throw new Error(
      `browser_logs did not report 404 for /missing and 200 for the page: ${JSON.stringify(seen)}`,
    );
  } finally {
    if (browserId) await callBrowserTool(client, "browser_close_tab", { browserId });
    await closeServer(server);
  }
}

function mcpPayload(result, command) {
  const payload = result.structuredContent;
  assert(
    payload && typeof payload === "object",
    `${command} returned no structured payload: ${JSON.stringify(result)}`,
  );
  assert(payload.ok === true, `${command} failed: ${JSON.stringify(payload)}`);
  return payload.result;
}

async function callBrowserTool(client, name, args = {}) {
  return mcpPayload(await client.callTool({ name, args }), name);
}

function ownerRequest(paseoHome) {
  const pidLock = JSON.parse(fs.readFileSync(path.join(paseoHome, "paseo.pid"), "utf8"));
  return { dispatcher: new IpcAgent({ socketPath: pidLock.ownerEndpoint }) };
}

async function connectBrowserToolClient(daemonPort, paseoHome, callerAgentId) {
  const transport = new StreamableHTTPClientTransport(
    new URL(
      `http://127.0.0.1:${daemonPort}/_internal/mcp/agents?callerAgentId=${encodeURIComponent(callerAgentId)}`,
    ),
    { requestInit: ownerRequest(paseoHome) },
  );
  return experimental_createMCPClient({ transport });
}

async function openBrowserWorkspace(page, workspaceKey) {
  await page.getByTestId(`sidebar-workspace-row-${workspaceKey}`).click({ timeout: timeoutMs });
  await expect(page.getByTestId(`workspace-deck-entry-${workspaceKey}`)).toBeVisible();
}

async function verifyCloseTabShortcut({ page, inspectorPort, workspaceKey }) {
  await openBrowserWorkspace(page, workspaceKey);
  const workspace = page.getByTestId(`workspace-deck-entry-${workspaceKey}`);
  await workspace.getByTestId("workspace-new-tab-button").filter({ visible: true }).first().click();
  await page.getByTestId("workspace-new-tab-menu-agent").filter({ visible: true }).first().click();
  const draft = workspace
    .locator('[data-testid^="workspace-tab-draft_"]')
    .filter({ visible: true });
  await expect(draft).toBeVisible();

  // Send the key through X11 so Electron can handle it as a native menu accelerator.
  const { DISPLAY, XAUTHORITY } = await evaluateDesktopWindow(
    inspectorPort,
    "win.focus(); win.webContents.focus(); return { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY };",
  );
  assert(DISPLAY && XAUTHORITY, "Ctrl+W regression requires the private Xvfb display");
  const pressCloseTabShortcut = () =>
    execFileSync("xdotool", ["keydown", "ctrl", "key", "w", "keyup", "ctrl"], {
      env: { ...process.env, DISPLAY, XAUTHORITY },
    });

  // Command Center disables the workspace close-tab binding.
  await page.getByTestId("sidebar-search").click();
  const commandCenterInput = page.getByTestId("command-center-input");
  await expect(commandCenterInput).toBeFocused();
  const delivery = await commandCenterInput.evaluateHandle((input) => {
    const shortcut = { received: false };
    input.addEventListener(
      "keyup",
      (event) => {
        shortcut.received = event.isTrusted && event.ctrlKey && event.code === "KeyW";
      },
      { once: true },
    );
    return shortcut;
  });
  pressCloseTabShortcut();
  await page.waitForFunction((shortcut) => shortcut.received, delivery, { timeout: 5000 });
  await delivery.dispose();
  await expect(commandCenterInput).toBeVisible();
  await expect(draft).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(commandCenterInput).toBeHidden();

  pressCloseTabShortcut();
  await expect(draft).toHaveCount(0);
  await expect(workspace).toBeVisible();
  console.log("Ctrl+W closed the workspace tab and kept the desktop window open.");
}

async function openSecondDesktopWindow(page) {
  const nextWindow = page.context().waitForEvent("page", { timeout: timeoutMs });
  await page.evaluate(() => window.paseoDesktop.window.openNew());
  return nextWindow;
}

async function listBrowserHosts(client) {
  const reply = await client.callTool({ name: "browser_list_hosts", args: {} });
  assert(Array.isArray(reply.structuredContent?.browserHosts), JSON.stringify(reply));
  return reply.structuredContent.browserHosts;
}

async function expectBrowserHostNameInCommandCenter(page, name) {
  await page.getByTestId("sidebar-search").click();
  const search = page.getByTestId("command-center-input");
  await search.fill("Copy browser host name");
  const action = page.getByRole("button", { name: /Copy browser host name/ });
  await expect(action).toContainText(name);
  await action.click();
  await expect(search).toBeHidden();
  await expect(page.getByText("Copied", { exact: true })).toBeVisible();
}

async function verifyBrowserHostRouting({ page, client, targetUrl, workspaceKey }) {
  await openBrowserWorkspace(page, workspaceKey);
  await expect.poll(async () => (await listBrowserHosts(client)).length).toBe(1);
  const [firstHost] = await listBrowserHosts(client);
  await expectBrowserHostNameInCommandCenter(page, firstHost.label);
  const secondWindow = await openSecondDesktopWindow(page);

  try {
    await openBrowserWorkspace(secondWindow, workspaceKey);
    await expect.poll(async () => (await listBrowserHosts(client)).length).toBe(2);
    const secondHost = (await listBrowserHosts(client)).find(
      (host) => host.browserHostId !== firstHost.browserHostId,
    );
    assert(secondHost?.label && secondHost.label !== firstHost.label, "Windows share a host label");
    await expectBrowserHostNameInCommandCenter(secondWindow, secondHost.label);

    const ambiguous = await client.callTool({ name: "browser_new_tab", args: { url: targetUrl } });
    expect(ambiguous.structuredContent).toMatchObject({
      ok: false,
      error: { code: "browser_host_ambiguous", browserHosts: [firstHost, secondHost] },
    });
    expect((await callBrowserTool(client, "browser_list_tabs")).tabs).toEqual([]);

    const { browserId, browserHost } = await callBrowserTool(client, "browser_new_tab", {
      url: targetUrl,
      browserHostId: firstHost.browserHostId,
    });
    expect(browserHost).toEqual(firstHost);
    // Only the tab's test ID carries the exact ID returned by the agent tool.
    await expect(page.getByTestId(`workspace-tab-browser_${browserId}`)).toBeVisible();
    await expect(secondWindow.getByTestId(`workspace-tab-browser_${browserId}`)).toHaveCount(0);
    expect((await callBrowserTool(client, "browser_list_tabs")).tabs).toMatchObject([
      { browserId, browserHost: firstHost, isActive: false },
    ]);
    await callBrowserTool(client, "browser_wait", { browserId, text: "Bridge target" });
    await callBrowserTool(client, "browser_close_tab", { browserId });
  } finally {
    await secondWindow.close();
  }

  await expect.poll(() => listBrowserHosts(client)).toEqual([firstHost]);
}

async function waitForGuestSelector(client, browserId) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const evaluated = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => Boolean(globalThis.__paseoSelector)",
    });
    if (JSON.parse(evaluated.resultJson) === true) {
      return true;
    }
    await delay(50);
  }
  return false;
}

async function waitForGuestActiveElement(client, browserId, elementId) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const evaluated = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => document.activeElement?.id ?? null",
    });
    if (JSON.parse(evaluated.resultJson) === elementId) {
      return true;
    }
    await delay(50);
  }
  return false;
}

// A wait whose condition never matches must say which condition expired, not blame the host.
async function verifyExpiredWaitNamesItsCondition(client, targetUrl) {
  const created = await callBrowserTool(client, "browser_new_tab", { url: targetUrl });
  const browserId = created.browserId;
  assert(typeof browserId === "string", "browser_new_tab returned no browserId for the wait page");
  try {
    await callBrowserTool(client, "browser_wait", { browserId, text: "Bridge target" });
    // The page title is not body text, so this wait expires.
    const response = await client.callTool({
      name: "browser_wait",
      args: { browserId, text: "Desktop browser target", timeoutMs: 1_000 },
    });
    const text = response.content?.[0]?.text;
    assert(
      response.structuredContent?.ok === false &&
        text === "Timed out waiting for browser text: Desktop browser target",
      `browser_wait did not name its expired condition: ${JSON.stringify(response.content)}`,
    );
  } finally {
    await callBrowserTool(client, "browser_close_tab", { browserId });
  }
}

// A page whose Content Security Policy omits 'unsafe-eval' refuses eval(); the tools must still work.
async function verifyEvaluateOnPageWithoutUnsafeEval(client, targetUrl) {
  const created = await callBrowserTool(client, "browser_new_tab", {
    url: new URL(CSP_PAGE_PATH, targetUrl).href,
  });
  const browserId = created.browserId;
  assert(typeof browserId === "string", "browser_new_tab returned no browserId for the CSP page");
  try {
    await callBrowserTool(client, "browser_wait", {
      browserId,
      text: "CSP page heading",
      timeoutMs: 15_000,
    });
    const title = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => document.title",
    });
    assert(
      JSON.parse(title.resultJson) === "CSP page",
      `browser_evaluate on a page without 'unsafe-eval' returned ${title.resultJson}`,
    );
    // The control: the page itself really does refuse eval().
    const probe = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function:
        '() => { try { (0, eval)("1"); return "eval allowed"; } catch (error) { return error.message; } }',
    });
    assert(
      /Content Security Policy/.test(JSON.parse(probe.resultJson)),
      `The CSP page did not refuse eval(): ${probe.resultJson}`,
    );
  } finally {
    await callBrowserTool(client, "browser_close_tab", { browserId });
  }
}

// A document sandboxed without allow-scripts refuses injected scripts; the tools must still read it.
async function verifySandboxedTextIsReadable(client, targetUrl) {
  const { browserId } = await callBrowserTool(client, "browser_new_tab", {
    url: new URL(SANDBOXED_TEXT_PATH, targetUrl).href,
  });
  try {
    await callBrowserTool(client, "browser_wait", {
      browserId,
      text: "Sandboxed text document",
      timeoutMs: 15_000,
    });
    const { snapshot } = await callBrowserTool(client, "browser_snapshot", { browserId });
    assert(
      snapshot.includes("Sandboxed text document"),
      `The snapshot lacks the text of the sandboxed document: ${snapshot}`,
    );
    const evaluated = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "async () => document.body.innerText",
    });
    assert(
      JSON.parse(evaluated.resultJson) === "Sandboxed text document",
      `browser_evaluate could not read the sandboxed document: ${evaluated.resultJson}`,
    );
  } finally {
    await callBrowserTool(client, "browser_close_tab", { browserId });
  }
}

async function verifyLocalUploadContainment({ client, targetUrl, workspaceDir, runtimeDir }) {
  const allowedPath = path.join(workspaceDir, "allowed-upload.txt");
  const outsideDir = path.join(runtimeDir, "outside-upload-target");
  const outsideFile = path.join(outsideDir, "outside.txt");
  const outsideLink = path.join(workspaceDir, "outside-link.txt");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(allowedPath, "workspace-upload-ok");
  fs.writeFileSync(outsideFile, "outside-content");
  fs.symlinkSync(outsideFile, outsideLink);

  let browserId = null;
  try {
    const created = await callBrowserTool(client, "browser_new_tab", {
      url: new URL(UPLOAD_FIXTURE_PATH, targetUrl).href,
    });
    browserId = created.browserId;
    assert(
      typeof browserId === "string",
      "browser_new_tab returned no browserId for upload fixture",
    );
    await callBrowserTool(client, "browser_wait", {
      browserId,
      text: "Upload fixture",
      timeoutMs: 15_000,
    });
    const snapshot = await callBrowserTool(client, "browser_snapshot", { browserId });
    const attachment = snapshot.snapshot.match(/"Attachment"[^\n]*ref=(@e\d+)/);
    assert(attachment, `Missing attachment ref:\n${snapshot.snapshot}`);
    assert(
      /"Direct upload" \[type=file hidden ref=@e\d+/.test(snapshot.snapshot),
      "Missing hidden input ref",
    );
    assert(!/Disabled upload|Hidden action/.test(snapshot.snapshot), "Unexpected hidden controls");
    assert(
      snapshot.snapshot.match(/"File upload"[^\n]*ref=/g)?.length === 1,
      "Duplicate visible input",
    );
    await callBrowserTool(client, "browser_upload", {
      browserId,
      ref: attachment[1],
      filePaths: ["allowed-upload.txt"],
    });
    const attached = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "async () => document.getElementById('attachment').files[0]?.text()",
    });
    assert(JSON.parse(attached.resultJson) === "workspace-upload-ok", "Missing attachment bytes");

    const refMatch = snapshot.snapshot.match(/File upload"[^\n]*ref=(@e\d+)/);
    assert(
      refMatch,
      `Could not find file input ref in upload fixture snapshot:\n${snapshot.snapshot}`,
    );
    const ref = refMatch[1];

    const uploaded = await callBrowserTool(client, "browser_upload", {
      browserId,
      ref,
      filePaths: ["allowed-upload.txt"],
    });
    assert(
      uploaded.filePaths.length === 1,
      `Expected 1 uploaded file, got ${JSON.stringify(uploaded)}`,
    );
    const readAllowed = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function:
        "async () => await document.getElementById('file-upload')?.files?.[0]?.text() ?? null",
    });
    assert(
      JSON.parse(readAllowed.resultJson) === "workspace-upload-ok",
      `Expected uploaded workspace file contents, got ${readAllowed.resultJson}`,
    );

    await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => { document.getElementById('file-upload').value = ''; return true; }",
    });
    const rejected = await client.callTool({
      name: "browser_upload",
      args: { browserId, ref, filePaths: ["outside-link.txt"] },
    });
    assert(
      rejected.structuredContent?.ok === false &&
        rejected.structuredContent?.error?.code === "browser_unsupported",
      `Expected outside-workspace symlink upload to be rejected, got ${JSON.stringify(rejected.structuredContent)}`,
    );
    const remainingFiles = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => document.getElementById('file-upload')?.files?.length ?? -1",
    });
    assert(
      JSON.parse(remainingFiles.resultJson) === 0,
      `Expected file input to stay empty after rejected symlink upload, got ${remainingFiles.resultJson}`,
    );
    return { allowedUpload: "passed", outsideSymlinkRejected: "passed" };
  } finally {
    if (browserId) await callBrowserTool(client, "browser_close_tab", { browserId });
    fs.rmSync(allowedPath, { force: true });
    fs.rmSync(outsideLink, { force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
}

async function createCallerAgent(daemonPort, paseoHome, workspaceId = workspaceIds[0]) {
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${daemonPort}/_internal/mcp/agents`),
    { requestInit: ownerRequest(paseoHome) },
  );
  const client = await experimental_createMCPClient({ transport });
  try {
    const response = await client.callTool({
      name: "create_agent",
      args: {
        relationship: { kind: "detached" },
        workspace: { kind: "existing", workspaceId },
        title: "Browser desktop browser E2E caller",
        provider: "mock/ten-second-stream",
        settings: { modeId: "load-test" },
        initialPrompt: "Remain available while the browser bridge regression runs.",
      },
    });
    const result = response.structuredContent;
    assert(
      result && typeof result === "object",
      `create_agent returned no structured payload: ${JSON.stringify(response)}`,
    );
    assert(typeof result.agentId === "string", "create_agent returned no caller agent id");
    assert(
      result.workspaceId === workspaceId,
      `MCP caller attached to unexpected workspace ${result.workspaceId}`,
    );
    return result.agentId;
  } finally {
    await client.close();
  }
}

async function readGuest(page, browserId) {
  return await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement) || typeof webview.getWebContentsId !== "function") {
      return null;
    }
    return {
      webContentsId: webview.getWebContentsId(),
      parentId: webview.parentElement?.id ?? null,
      width: Math.round(webview.getBoundingClientRect().width),
      height: Math.round(webview.getBoundingClientRect().height),
    };
  }, browserId);
}

async function readPresentation(page, browserId) {
  return await page.evaluate((id) => {
    const surface = document.querySelector(`[data-paseo-browser-surface="${id}"]`);
    const clip = document.querySelector(`[data-testid="browser-webview-clip-${id}"]`);
    if (!(surface instanceof HTMLElement) || !(clip instanceof HTMLElement)) return null;
    const surfaceRect = surface.getBoundingClientRect();
    const clipRect = clip.getBoundingClientRect();
    const webview = surface.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) return null;
    const webviewRect = webview.getBoundingClientRect();
    const outsidePoint = {
      x: Math.max(0, Math.round(clipRect.left - 1)),
      y: Math.round(clipRect.top + clipRect.height / 2),
    };
    const outsideTarget = document.elementFromPoint(outsidePoint.x, outsidePoint.y);
    return {
      surface: {
        left: Math.round(surfaceRect.left),
        top: Math.round(surfaceRect.top),
        right: Math.round(surfaceRect.right),
        bottom: Math.round(surfaceRect.bottom),
      },
      clip: {
        left: Math.round(clipRect.left),
        top: Math.round(clipRect.top),
        right: Math.round(clipRect.right),
        bottom: Math.round(clipRect.bottom),
      },
      webview: {
        left: Math.round(webviewRect.left),
        top: Math.round(webviewRect.top),
      },
      capturesOutsideInput: surface.contains(outsideTarget),
    };
  }, browserId);
}

async function readViewport(client, browserId) {
  const evaluated = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function:
      "() => ({ width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio })",
  });
  return JSON.parse(evaluated.resultJson);
}

async function clickGuestElement(page, client, browserId, selector) {
  const evaluated = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: `() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!(element instanceof HTMLElement)) return null;
      const rect = element.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }`,
  });
  const elementRect = JSON.parse(evaluated.resultJson);
  assert(elementRect, `Guest element ${selector} was unavailable`);
  await page.locator(`[data-paseo-browser-id="${browserId}"]`).click({
    position: {
      x: elementRect.x + elementRect.width / 2,
      y: elementRect.y + elementRect.height / 2,
    },
  });
}

async function assertGuestElementText(client, browserId, selector, expected) {
  const guestText = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: `() => document.querySelector(${JSON.stringify(selector)}).textContent`,
  });
  const elementText = JSON.parse(guestText.resultJson);
  assert(elementText === expected, `Picking ${expected} changed its text to ${elementText}`);
}

async function copyGuestElementScreenshot({ page, client, browserId, selector, name }) {
  await clickGuestElement(page, client, browserId, selector);
  await page.getByText("Copied screenshot to clipboard", { exact: true }).waitFor({
    state: "visible",
    timeout: timeoutMs,
  });
  await assertGuestElementText(client, browserId, selector, name);
}

async function annotateGuestElement({ page, client, browserId, deck, selector, tag, name }) {
  await deck.getByRole("button", { name: "Annotate element" }).click();
  assert(await waitForGuestSelector(client, browserId), "Element selector did not start");
  await clickGuestElement(page, client, browserId, selector);
  const annotation = page.getByRole("textbox", {
    name: "Message to the agent about this element…",
  });
  await annotation.waitFor({ state: "visible", timeout: timeoutMs });
  await page.getByText(`${tag} · ${name}`, { exact: true }).waitFor({
    state: "visible",
    timeout: timeoutMs,
  });
  await assertGuestElementText(client, browserId, selector, name);
  await page.keyboard.press("Escape");
  await annotation.waitFor({ state: "hidden", timeout: timeoutMs });
}

async function selectDeviceSize(page, label) {
  const trigger = page.getByLabel("Device size", { exact: true });
  const item = page.getByRole("menuitem", { name: label, exact: true });
  await trigger.click();
  await item.click({ trial: true, timeout: timeoutMs });
  const rect = await item.boundingBox();
  assert(rect, `Device size menu item ${label} had no bounds`);
  const clip = {
    x: Math.max(0, rect.x),
    y: Math.max(0, rect.y),
    width: rect.width,
    height: rect.height,
  };
  const openPixels = await page.screenshot({ clip });
  await page.keyboard.press("Escape");
  await item.waitFor({ state: "hidden", timeout: timeoutMs });
  const closedPixels = await page.screenshot({ clip });

  await trigger.click();
  // The reopened menu renders off-screen while measuring. Click its current position after layout.
  await item.click({ timeout: timeoutMs });
  await page.keyboard.press("Escape");
  return !openPixels.equals(closedPixels);
}

async function selectElementAndReadAnnotationPaint({ page, client, browserId, artifactDir }) {
  await clickGuestElement(page, client, browserId, "#bridge-target");
  const comment = page.getByRole("textbox", {
    name: "Message to the agent about this element…",
  });
  await comment.waitFor({ state: "visible", timeout: timeoutMs });
  const bounds = await comment.boundingBox();
  assert(bounds, "Element annotation comment box had no bounds");
  const receivesInput = await comment.evaluate((element) => {
    const elementBounds = element.getBoundingClientRect();
    const target = document.elementFromPoint(
      elementBounds.left + elementBounds.width / 2,
      elementBounds.top + elementBounds.height / 2,
    );
    return target === element || element.contains(target);
  });
  const clip = {
    x: Math.max(0, bounds.x),
    y: Math.max(0, bounds.y),
    width: bounds.width,
    height: bounds.height,
  };
  const openPixels = await page.screenshot({
    clip,
    path: path.join(artifactDir, "element-annotation-open.png"),
  });
  await page.keyboard.press("Escape");
  await comment.waitFor({ state: "hidden", timeout: timeoutMs });
  const closedPixels = await page.screenshot({
    clip,
    path: path.join(artifactDir, "element-annotation-closed.png"),
  });
  return receivesInput && !openPixels.equals(closedPixels);
}

function recordViewportMismatch(failures, label, actual, expected) {
  if (actual.width === expected.width && actual.height === expected.height) {
    return;
  }
  failures.push(
    `${label}: expected ${expected.width}x${expected.height}, received ${actual.width}x${actual.height}`,
  );
}

async function evaluateDesktopWindow(inspectorPort, expression) {
  const [target] = await (await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      socket.addEventListener("error", reject, { once: true });
      socket.addEventListener("message", ({ data }) => {
        const response = JSON.parse(data);
        if (response.id !== 1) return;
        if (response.error || response.result?.exceptionDetails) reject(new Error(data));
        else resolve(response.result.result.value);
      });
      socket.addEventListener(
        "open",
        () =>
          socket.send(
            JSON.stringify({
              id: 1,
              method: "Runtime.evaluate",
              params: {
                expression: `(() => { const win = process.mainModule.require('electron').BrowserWindow.getAllWindows().find(win => win.webContents.getURL().includes('localhost:')); ${expression} })()`,
                returnByValue: true,
                awaitPromise: true,
              },
            }),
          ),
        { once: true },
      );
    });
  } finally {
    socket.close();
  }
}

async function setWindowHidden(inspectorPort, hidden) {
  await evaluateDesktopWindow(
    inspectorPort,
    `win.${hidden ? "hide" : "show"}(); if (win.isVisible() !== ${!hidden}) throw new Error('Window visibility did not change');`,
  );
}

async function resizeDesktopWindow(inspectorPort, { width, height }) {
  return evaluateDesktopWindow(
    inspectorPort,
    `const [width, height] = win.getContentSize(); win.setContentSize(${width}, ${height}); return { width, height };`,
  );
}

async function verifyHiddenBrowserScreenshots({
  page,
  client,
  browserId,
  artifactDir,
  inspectorPort,
}) {
  const readFrames = async () => {
    const result = await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => window.frameCount",
    });
    return JSON.parse(result.resultJson);
  };
  const expectAnimation = async () => {
    const start = await readFrames();
    assert(typeof start === "number", "Animation fixture was not loaded");
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if ((await readFrames()) > start + 2) return;
      await delay(50);
    }
    throw new Error("Browser did not animate in the restored window");
  };
  const measurements = [];
  const expectIdle = async (label) => {
    await delay(500); // Let Chromium consume the visibility change before sampling.
    const start = await readFrames();
    await delay(1_000); // A fixed sampling interval is the behavior under test.
    const frames = (await readFrames()) - start;
    measurements.push({ label, frames });
    writeJson(path.join(artifactDir, "hidden-browser-frames.json"), measurements);
    assert(frames === 0, `${label}: hidden browser produced ${frames} animation frames`);
  };
  try {
    await expectAnimation();
    await setWindowHidden(inspectorPort, true);
    await expectIdle("before-capture");
    await callBrowserTool(client, "browser_evaluate", {
      browserId,
      function: "() => { document.body.style.background = 'rgb(0,255,0)'; }",
    });
    const response = await client.callTool({ name: "browser_screenshot", args: { browserId } });
    mcpPayload(response, "browser_screenshot");
    const screenshot = response.content.find((item) => item.type === "image");
    assert(screenshot, "browser_screenshot returned no image");
    fs.writeFileSync(
      path.join(artifactDir, "hidden-browser-viewport.png"),
      Buffer.from(screenshot.data, "base64"),
    );
    const pixel = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      return [
        ...context.getImageData(Math.floor(image.width / 2), Math.floor(image.height / 2), 1, 1)
          .data,
      ];
    }, screenshot.data);
    assert(
      JSON.stringify(pixel) === "[0,255,0,255]",
      `Hidden screenshot returned stale pixels: ${pixel}`,
    );
    await expectIdle("after-capture");
  } finally {
    await setWindowHidden(inspectorPort, false);
  }
  await expectAnimation();
}

async function verifyBackgroundTypingStaysInGuest({ page, client, serverId, browserId, agent }) {
  await page
    .getByTestId(`workspace-deck-entry-${serverId}:${agent.workspaceId}`)
    .getByTestId(`workspace-tab-agent_${agent.agentId}`)
    .click({ timeout: timeoutMs });
  const composer = page
    .getByRole("textbox", { name: "Message agent..." })
    .filter({ visible: true })
    .first();
  const draft = "draft the user is typing";
  await composer.click();
  await composer.pressSequentially(draft);
  assert(
    await composer.evaluate((element) => element === document.activeElement),
    "Composer did not keep focus while the user typed",
  );

  const snapshot = await callBrowserTool(client, "browser_snapshot", { browserId });
  const ref = snapshot.snapshot.match(/textbox "Typing target" \[ref=(@e\d+)\]/)?.[1];
  assert(ref, `browser_snapshot did not expose the typing target: ${snapshot.snapshot}`);
  await callBrowserTool(client, "browser_type", { browserId, ref, text: "agent text" });
  await callBrowserTool(client, "browser_keypress", { browserId, ref, key: "!" });

  // The user keeps typing in the composer while the agent types into the tab's focused field.
  await composer.click();
  await composer.press("End");
  assert(
    await composer.evaluate((element) => element === document.activeElement),
    "Composer did not take focus back from the browser tab",
  );
  await callBrowserTool(client, "browser_type", { browserId, text: " more" });
  await callBrowserTool(client, "browser_keypress", { browserId, key: "?" });

  const guestValue = JSON.parse(
    (
      await callBrowserTool(client, "browser_evaluate", {
        browserId,
        function: "() => document.getElementById('typing-target').value",
      })
    ).resultJson,
  );
  const composerValue = await readComposerText(composer);
  assert(
    composerValue === draft,
    `browser_type and browser_keypress in a background tab changed the focused composer: ${JSON.stringify(composerValue)}`,
  );
  assert(
    guestValue === "agent text! more?",
    `browser_type and browser_keypress did not reach the browser tab: ${JSON.stringify(guestValue)}`,
  );
  await composer.fill("");
}

async function runRegression({
  page,
  client,
  serverId,
  targetUrl,
  callerAgentId,
  typingAgent,
  artifactDir,
  inspectorPort,
}) {
  const failures = [];
  const originalWorkspaceId = workspaceIds[0];
  const originalWorkspaceRow = page.getByTestId(
    `sidebar-workspace-row-${serverId}:${originalWorkspaceId}`,
  );
  await originalWorkspaceRow.waitFor({ state: "visible", timeout: timeoutMs });
  await originalWorkspaceRow.click();

  await page.evaluate(() => {
    if (document.getElementById("overlay-root")) return;
    const overlayRoot = document.createElement("div");
    overlayRoot.id = "overlay-root";
    overlayRoot.style.position = "fixed";
    overlayRoot.style.inset = "0";
    overlayRoot.style.pointerEvents = "none";
    document.body.appendChild(overlayRoot);
  });

  await verifyReactFormFill((name, args) => callBrowserTool(client, name, args), targetUrl);
  await verifyEvaluateOnPageWithoutUnsafeEval(client, targetUrl);
  await verifySandboxedTextIsReadable(client, targetUrl);
  await verifyExpiredWaitNamesItsCondition(client, targetUrl);

  const created = await callBrowserTool(client, "browser_new_tab", { url: targetUrl });
  const browserId = created.browserId;
  assert(typeof browserId === "string", "browser_new_tab returned no browserId");

  const originalDeck = page.getByTestId(`workspace-deck-entry-${serverId}:${originalWorkspaceId}`);
  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).click();
  await page.waitForFunction(
    (id) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      const surface = webview?.parentElement;
      return (
        surface?.getAttribute("aria-hidden") === "false" && surface.style.pointerEvents === "auto"
      );
    },
    browserId,
    { timeout: timeoutMs },
  );
  const firstGuest = await readGuest(page, browserId);
  assert(firstGuest, "Original browser guest was not attached to its workspace pane");
  recordViewportMismatch(
    failures,
    "Responsive viewport follows the visible browser pane",
    await readViewport(client, browserId),
    { width: firstGuest.width, height: firstGuest.height },
  );

  await clickGuestElement(page, client, browserId, "#typing-target");
  assert(
    await waitForGuestActiveElement(client, browserId, "typing-target"),
    "Physical browser click did not focus the guest input",
  );
  const focusedGuest = await page.evaluate(
    (id) => window.paseoDesktop?.browser?.focus?.(id),
    browserId,
  );
  assert(focusedGuest === true, "Electron did not focus the registered browser guest");

  const deviceSizeMenuPainted = await selectDeviceSize(page, "iPhone SE · 375×667");
  assert(deviceSizeMenuPainted, "Device size menu did not paint above the browser surface");
  const deviceViewport = await readViewport(client, browserId);
  recordViewportMismatch(
    failures,
    "device size menu paints and receives input above the browser surface",
    deviceViewport,
    { width: 375, height: 667 },
  );

  await callBrowserTool(client, "browser_wait", {
    browserId,
    text: "Bridge target",
    timeoutMs: 5_000,
  });
  const resizedScreenshot = await callBrowserTool(client, "browser_screenshot", { browserId });
  assert(
    resizedScreenshot.width === Math.round(375 * deviceViewport.scale) &&
      resizedScreenshot.height === Math.round(667 * deviceViewport.scale),
    `Screenshot after resize returned ${resizedScreenshot.width}×${resizedScreenshot.height}`,
  );
  const requestedViewport = { width: 640, height: 480 };
  await callBrowserTool(client, "browser_resize", { browserId, ...requestedViewport });
  recordViewportMismatch(
    failures,
    "browser_resize updates the visible shared viewport",
    await readViewport(client, browserId),
    requestedViewport,
  );

  const oversizedViewport = { width: 2560, height: 1440 };
  await callBrowserTool(client, "browser_resize", { browserId, ...oversizedViewport });
  recordViewportMismatch(
    failures,
    "oversized preset preserves the requested guest viewport",
    await readViewport(client, browserId),
    oversizedViewport,
  );
  await page.waitForFunction(
    ({ id, width, height }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview instanceof HTMLElement &&
        Math.round(webview.getBoundingClientRect().width) === width &&
        Math.round(webview.getBoundingClientRect().height) === height
      );
    },
    { id: browserId, ...oversizedViewport },
    { timeout: timeoutMs },
  );
  const presentation = await readPresentation(page, browserId);
  assert(presentation, "Oversized browser presentation geometry was unavailable");
  if (
    presentation.surface.left < presentation.clip.left ||
    presentation.surface.top < presentation.clip.top ||
    presentation.surface.right > presentation.clip.right ||
    presentation.surface.bottom > presentation.clip.bottom
  ) {
    failures.push(
      `oversized browser surface stays inside its pane: ${JSON.stringify(presentation)}`,
    );
  }
  if (presentation.capturesOutsideInput) {
    failures.push("oversized browser surface captures input outside its pane");
  }
  await callBrowserTool(client, "browser_resize", { browserId, ...oversizedViewport });
  const repeatedResizePresentation = await readPresentation(page, browserId);
  assert(repeatedResizePresentation, "Repeated resize presentation geometry was unavailable");
  if (
    repeatedResizePresentation.webview.left !== presentation.webview.left ||
    repeatedResizePresentation.webview.top !== presentation.webview.top
  ) {
    failures.push(
      `repeating an oversized resize preserves the guest offset: before ${JSON.stringify(presentation.webview)}, after ${JSON.stringify(repeatedResizePresentation.webview)}`,
    );
  }
  await callBrowserTool(client, "browser_resize", { browserId, ...requestedViewport });
  recordViewportMismatch(
    failures,
    "browser_resize restores the smaller guest viewport before returning",
    await readViewport(client, browserId),
    requestedViewport,
  );

  await selectDeviceSize(page, "Responsive");
  const responsiveViewport = await readViewport(client, browserId);

  await originalDeck.getByTestId(`workspace-tab-agent_${callerAgentId}`).click();
  await page.waitForFunction(
    ({ id, webContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.width === "1px" &&
        webview.parentElement.style.pointerEvents === "none" &&
        webview.getWebContentsId() === webContentsId
      );
    },
    { id: browserId, webContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  const parkedAppRegions = await page.evaluate((id) => {
    const surface = document.querySelector(`[data-paseo-browser-surface="${id}"]`);
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    const shadowIframe = webview?.shadowRoot?.querySelector("iframe") ?? null;
    return [surface, webview, shadowIframe]
      .filter((node) => node instanceof Element)
      .map((node) => ({
        tag: node.tagName,
        appRegion: getComputedStyle(node).getPropertyValue("-webkit-app-region"),
      }))
      .filter((entry) => entry.appRegion !== "none");
  }, browserId);
  if (parkedAppRegions.length > 0) {
    failures.push(
      `parked browser webview must emit no window app-regions: ${JSON.stringify(parkedAppRegions)}`,
    );
  }
  try {
    await callBrowserTool(client, "browser_screenshot", { browserId });
  } catch (error) {
    failures.push(`inactive browser remains captureable: ${String(error)}`);
  }
  recordViewportMismatch(
    failures,
    "inactive browser preserves the shared viewport",
    await readViewport(client, browserId),
    responsiveViewport,
  );
  const focusContinuitySentinel = "preserve-browser-document-across-focus";
  await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: `() => {
      globalThis.__paseoFocusContinuity = ${JSON.stringify(focusContinuitySentinel)};
      globalThis.__paseoViewportTransitions = [{ width: innerWidth, height: innerHeight }];
      addEventListener('resize', () => {
        globalThis.__paseoViewportTransitions.push({ width: innerWidth, height: innerHeight });
      });
      return globalThis.__paseoFocusContinuity;
    }`,
  });
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!webview) throw new Error(`Browser webview ${id} was unavailable`);
    const events = [];
    globalThis.__paseoBrowserReactivationEvents = events;
    for (const name of [
      "did-start-loading",
      "did-navigate-in-page",
      "load-commit",
      "did-stop-loading",
    ]) {
      webview.addEventListener(name, (event) => {
        events.push({
          name,
          url: event.url ?? null,
          isMainFrame: event.isMainFrame ?? null,
        });
      });
    }
  }, browserId);

  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).click();
  await page.waitForFunction(
    ({ id, webContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.pointerEvents === "auto" &&
        webview.getWebContentsId() === webContentsId
      );
    },
    { id: browserId, webContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  await page.waitForTimeout(1_500);
  const reactivationEvents = await page.evaluate(
    () => globalThis.__paseoBrowserReactivationEvents ?? [],
  );
  const unexpectedReactivationCommits = reactivationEvents.filter(
    (event) => event.name === "did-navigate-in-page" || event.name === "load-commit",
  );
  assert(
    unexpectedReactivationCommits.length === 0,
    `responsive browser reactivation committed the current document: ${JSON.stringify(unexpectedReactivationCommits)}`,
  );
  const viewportTransitionsResult = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => globalThis.__paseoViewportTransitions ?? []",
  });
  const viewportTransitions = JSON.parse(viewportTransitionsResult.resultJson);
  const collapsedViewport = viewportTransitions.find(
    (viewport) => viewport.width <= 1 || viewport.height <= 1,
  );
  assert(
    collapsedViewport === undefined,
    `responsive browser reactivation collapsed the guest viewport: ${JSON.stringify(viewportTransitions)}`,
  );
  const continuityResult = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => globalThis.__paseoFocusContinuity ?? null",
  });
  const continuityValue = JSON.parse(continuityResult.resultJson);
  if (continuityValue !== focusContinuitySentinel) {
    failures.push(
      `focusing the browser tab preserves the current document: expected ${JSON.stringify(focusContinuitySentinel)}, received ${JSON.stringify(continuityValue)}`,
    );
  }

  for (const workspaceId of workspaceIds.slice(1)) {
    await page.getByTestId(`sidebar-workspace-row-${serverId}:${workspaceId}`).click();
    await page
      .getByTestId(`workspace-deck-entry-${serverId}:${workspaceId}`)
      .waitFor({ state: "visible" });
  }

  await page.waitForFunction(
    ({ id, previousWebContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.width === "1px" &&
        typeof webview.getWebContentsId === "function" &&
        webview.getWebContentsId() === previousWebContentsId
      );
    },
    { id: browserId, previousWebContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  const parkedGuest = await readGuest(page, browserId);
  assert(parkedGuest, "Browser guest was not parked after workspace eviction");

  await verifyHiddenBrowserScreenshots({ page, client, browserId, artifactDir, inspectorPort });

  const listed = await callBrowserTool(client, "browser_list_tabs");
  assert(
    listed.tabs.some((tab) => tab.browserId === browserId),
    "browser_list_tabs lost the original tab after workspace eviction",
  );

  const snapshot = await callBrowserTool(client, "browser_snapshot", { browserId });
  const ref = snapshot.snapshot.match(/button "Bridge target" \[ref=(@e\d+)\]/)?.[1];
  assert(ref, `browser_snapshot did not expose the target button: ${snapshot.snapshot}`);

  const clicked = await callBrowserTool(client, "browser_click", { browserId, ref });
  assert(
    clicked.browserId === browserId && clicked.ref === ref,
    "browser_click targeted another tab",
  );
  await callBrowserTool(client, "browser_wait", {
    browserId,
    text: "Clicked",
    timeoutMs: 5_000,
  });
  await verifyBackgroundTypingStaysInGuest({
    page,
    client,
    serverId,
    browserId,
    agent: typingAgent,
  });

  await originalWorkspaceRow.click();
  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).click();
  await page.waitForFunction(
    ({ id, webContentsId }) => {
      const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
      return (
        webview?.parentElement?.getAttribute("data-paseo-browser-surface") === id &&
        webview.parentElement.style.pointerEvents === "auto" &&
        webview.getWebContentsId() === webContentsId
      );
    },
    { id: browserId, webContentsId: firstGuest.webContentsId },
    { timeout: timeoutMs },
  );
  recordViewportMismatch(
    failures,
    "browser viewport survives workspace eviction and reattachment",
    await readViewport(client, browserId),
    responsiveViewport,
  );

  const annotateButton = originalDeck.getByRole("button", { name: "Annotate element" });
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) throw new Error(`Browser webview ${id} was unavailable`);
    globalThis.__paseoOriginalIsLoadingDescriptor = Object.getOwnPropertyDescriptor(
      webview,
      "isLoading",
    );
    Object.defineProperty(webview, "isLoading", {
      configurable: true,
      value: () => true,
    });
  }, browserId);
  await annotateButton.click();
  await page.waitForTimeout(100);
  assert(
    !(await originalDeck.getByRole("button", { name: "Cancel element selector" }).isVisible()),
    "Element selector started while the guest reported a genuine load",
  );
  const selectorDuringLoad = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => Boolean(globalThis.__paseoSelector)",
  });
  assert(
    JSON.parse(selectorDuringLoad.resultJson) === false,
    "Selector injected while the guest reported a genuine load",
  );
  assert(
    await page.getByText("Wait for the page to finish loading").isVisible(),
    "Element selector loading failure was not visible",
  );
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) throw new Error(`Browser webview ${id} was unavailable`);
    const descriptor = globalThis.__paseoOriginalIsLoadingDescriptor;
    if (descriptor) Object.defineProperty(webview, "isLoading", descriptor);
    else delete webview.isLoading;
    delete globalThis.__paseoOriginalIsLoadingDescriptor;
  }, browserId);

  const readyStateResult = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => document.readyState",
  });
  assert(
    JSON.parse(readyStateResult.resultJson) === "complete",
    "Local browser document did not finish loading",
  );
  await verifyNetworkLogsReportStatus(client);
  // Reproduce the report's mismatch: the guest is complete, but the pane's
  // last loading signal says it is not ready.
  await page.evaluate((id) => {
    const webview = document.querySelector(`[data-paseo-browser-id="${id}"]`);
    if (!(webview instanceof HTMLElement)) {
      throw new Error(`Browser webview ${id} was unavailable`);
    }
    webview.dispatchEvent(new Event("did-start-loading"));
  }, browserId);

  await annotateButton.click();
  const annotateSelectorActive = await waitForGuestSelector(client, browserId);
  await page.screenshot({ path: path.join(artifactDir, "local-page-annotate-selector.png") });
  if (!annotateSelectorActive) {
    failures.push("loaded local browser remains ready for element annotation");
  }

  await originalDeck.getByRole("button", { name: "Cancel element selector" }).click();
  await delay(10_000);
  const screenshotButton = originalDeck.getByRole("button", { name: "Screenshot element" });
  await screenshotButton.click();
  const screenshotSelectorActive = await waitForGuestSelector(client, browserId);
  if (!screenshotSelectorActive) {
    failures.push("loaded local browser remains ready for element screenshots");
  }
  await delay(20_500);
  const selectorAfterPriorTimeout = await callBrowserTool(client, "browser_evaluate", {
    browserId,
    function: "() => Boolean(globalThis.__paseoSelector)",
  });
  if (JSON.parse(selectorAfterPriorTimeout.resultJson) !== true) {
    failures.push("a previous selector timeout does not destroy the current selector session");
  }
  await page.screenshot({ path: path.join(artifactDir, "local-page-screenshot-selector.png") });
  await copyGuestElementScreenshot({
    page,
    client,
    browserId,
    selector: "#covered-target",
    name: "Covered target",
  });

  const annotationContext = { page, client, browserId, deck: originalDeck };
  await annotateGuestElement({
    ...annotationContext,
    selector: "#selector-target",
    tag: "button",
    name: "Selector target",
  });
  await annotateGuestElement({
    ...annotationContext,
    selector: "#covered-target",
    tag: "button",
    name: "Covered target",
  });
  await annotateGuestElement({
    ...annotationContext,
    selector: "#disabled-group-status",
    tag: "p",
    name: "Address validation pending",
  });

  // This journey selects tabs from both pane rails. Keep both columns above the compact-header
  // breakpoint; narrow panes deliberately replace their rail with a tab dropdown.
  await resizeDesktopWindow(inspectorPort, { width: 1920, height: 1080 });
  await page.waitForFunction(() => innerWidth >= 1920, null, { timeout: timeoutMs });
  await originalDeck.getByTestId(`workspace-tab-agent_${callerAgentId}`).click();
  await page.getByTestId("sidebar-search").click();
  await page.getByTestId("command-center-input").fill("Split pane right");
  await page.getByText("Split pane right", { exact: true }).click();
  assert(
    (await originalDeck.getByTestId("workspace-tabs-row").filter({ visible: true }).count()) === 2,
    "Split pane command did not produce two visible panes",
  );
  await originalDeck.getByTestId(`workspace-tab-browser_${browserId}`).last().click();
  await originalDeck
    .getByTestId(`browser-webview-clip-${browserId}`)
    .waitFor({ state: "visible", timeout: timeoutMs });

  const splitAnnotateButton = originalDeck.getByRole("button", { name: "Annotate element" });
  await splitAnnotateButton.click();
  assert(
    await waitForGuestSelector(client, browserId),
    "Element selector did not start in the split browser pane",
  );
  assert(
    await selectElementAndReadAnnotationPaint({
      page,
      client,
      browserId,
      artifactDir,
    }),
    "Element annotation comment box did not paint or receive input above the browser surface",
  );

  // Close the launcher's only tab to undo this regression's right split.
  const paneRails = originalDeck.getByTestId("workspace-tabs-row").filter({ visible: true });
  await paneRails
    .last()
    .getByTestId(/^workspace-tab-tab_/)
    .click({ button: "middle", timeout: timeoutMs });
  await expect(paneRails).toHaveCount(1);

  if (failures.length > 0) {
    throw new Error(`Browser viewport regressions:\n- ${failures.join("\n- ")}`);
  }

  return {
    browserId,
    originalWebContentsId: firstGuest.webContentsId,
    finalWebContentsId: parkedGuest.webContentsId,
    viewport: "passed",
    guestFocus: "passed",
    overlayPlane: "passed",
    inactiveCapture: "passed",
    hiddenWindowCapture: "passed",
    list: "passed",
    snapshot: "passed",
    click: "passed",
    localPageSelectors: "passed",
    evaluateWithoutUnsafeEval: "passed",
  };
}

async function prepareDesktopLaunch({ expoPort, inspectorPort }) {
  const staticWebDir = process.env.E2E_WEB_DIST_DIR?.trim();
  const staticServer = staticWebDir
    ? await startStaticWebServer(path.resolve(rootDir, staticWebDir))
    : null;
  const rendererPort = staticServer ? staticServer.port : expoPort;
  const electronExtraArgs = [
    `--inspect=127.0.0.1:${inspectorPort}`,
    ...(process.platform === "linux" ? ["--no-sandbox", "--ozone-platform=x11"] : []),
  ];
  const require = createRequire(import.meta.url);
  const desktopArgs = staticServer
    ? [
        require("electron"),
        ...resolveDevElectronArgs(process.platform, electronExtraArgs),
        desktopDir,
      ]
    : [process.execPath, devRunner, ...electronExtraArgs];
  const command = process.platform === "linux" ? "xvfb-run" : desktopArgs.shift();
  const args =
    process.platform === "linux"
      ? ["-a", "--server-args=-screen 0 1280x800x24", ...desktopArgs]
      : desktopArgs;
  return { staticServer, rendererPort, command, args };
}

function requireXdotool() {
  try {
    execFileSync("xdotool", ["-v"], { stdio: "ignore" });
  } catch (cause) {
    throw new Error("Install xdotool to run the Linux desktop browser E2E.", { cause });
  }
}

function resolveArtifactDir() {
  return (
    process.env.PASEO_DESKTOP_BROWSER_E2E_ARTIFACT_DIR ??
    fs.mkdtempSync(path.join(os.tmpdir(), "paseo-desktop-browser-e2e-artifacts-"))
  );
}

async function main() {
  const only = {
    browserProfiles: process.env.PASEO_DESKTOP_BROWSER_PROFILES_ONLY === "1",
    browserTabDrag: process.env.PASEO_DESKTOP_BROWSER_TAB_DRAG_ONLY === "1",
    browserPermissions: process.env.PASEO_DESKTOP_BROWSER_PERMISSIONS_ONLY === "1",
    browserFocus: process.env.PASEO_DESKTOP_BROWSER_FOCUS_ONLY === "1",
    workspaceSwitcher: process.env.PASEO_DESKTOP_WORKSPACE_SWITCHER_ONLY === "1",
    pluginLinks: process.env.PASEO_DESKTOP_PLUGIN_LINKS_ONLY === "1",
    settingsMemory: process.env.PASEO_DESKTOP_SETTINGS_MEMORY_ONLY === "1",
  };
  const runCloseTabShortcut = process.platform === "linux" && !Object.values(only).some(Boolean);
  if (runCloseTabShortcut) requireXdotool();

  const artifactDir = resolveArtifactDir();
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "paseo-desktop-browser-e2e-"));
  fs.mkdirSync(artifactDir, { recursive: true });
  const paseoHome = path.join(runtimeDir, "paseo-home");
  const daemonHome = path.join(runtimeDir, "daemon-home");
  const remoteDaemonHome = path.join(runtimeDir, "remote-daemon-home");
  const userData = path.join(runtimeDir, "electron-user-data");
  const workspaceRoot = path.join(runtimeDir, "workspaces");
  fs.mkdirSync(paseoHome, { recursive: true });
  fs.mkdirSync(daemonHome, { recursive: true });
  fs.mkdirSync(remoteDaemonHome, { recursive: true });

  // The target page binds port 0, so it starts before the ports are reserved.
  const target = await startTargetPage();
  const [daemonPort, expoPort, cdpPort, inspectorPort, remotePort] = await reservePorts(5);
  const listen = `127.0.0.1:${daemonPort}`;
  // The profile journey needs two workspaces in one project; the other regressions do not mind.
  seedPaseoHome(paseoHome, listen, workspaceRoot, true);
  seedPluginLinks(paseoHome, workspaceIds[0], target.url, workspaceIds[1]);
  seedAuthenticationFixtures(paseoHome, rootDir);
  const remoteHome = path.join(runtimeDir, "remote-home");
  seedPaseoHome(remoteHome, `127.0.0.1:${remotePort}`, path.join(runtimeDir, "remote-workspaces"));
  const children = [];
  let browser = null;
  let client = null;
  let staticServer = null;

  try {
    const commonEnv = {
      ...process.env,
      PASEO_HOME: paseoHome,
      PASEO_LISTEN: listen,
      PASEO_DAEMON_ENDPOINT: `localhost:${daemonPort}`,
      PASEO_CORS_ORIGINS: "*",
      PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    };
    const supervisorEntry = path.join(rootDir, "packages/server/scripts/supervisor-entrypoint.ts");
    const daemon = spawnLogged(
      "daemon",
      process.execPath,
      ["--import", "tsx", supervisorEntry, "--dev"],
      {
        cwd: rootDir,
        env: {
          ...createIsolatedTestDaemonEnv(commonEnv, daemonHome),
          PASEO_NODE_ENV: "development",
        },
      },
      artifactDir,
    );
    children.push(daemon.child);
    await waitForPort(daemonPort, "daemon", daemon);

    const remoteDaemon = spawnLogged(
      "remote-daemon",
      process.execPath,
      ["--import", "tsx", supervisorEntry, "--dev"],
      {
        cwd: rootDir,
        env: {
          ...createIsolatedTestDaemonEnv(commonEnv, remoteDaemonHome),
          PASEO_HOME: remoteHome,
          PASEO_LISTEN: `127.0.0.1:${remotePort}`,
          PASEO_SERVER_ID: "plugin-links-remote",
          PASEO_NODE_ENV: "development",
        },
      },
      artifactDir,
    );
    children.push(remoteDaemon.child);
    await waitForPort(remotePort, "remote daemon", remoteDaemon);

    const desktopEnv = { ...commonEnv };
    let externalOpenLog = null;
    if (process.platform === "linux") {
      // Observe Electron's shell handoff without launching the system browser.
      const openerDirectory = path.join(runtimeDir, "url-handler");
      externalOpenLog = path.join(artifactDir, "external-opens.txt");
      fs.mkdirSync(openerDirectory, { recursive: true });
      fs.writeFileSync(externalOpenLog, "");
      fs.writeFileSync(
        path.join(openerDirectory, "xdg-open"),
        '#!/bin/sh\nprintf "%s\\n" "$1" >> "$PASEO_TEST_EXTERNAL_OPEN_LOG"\n',
        { mode: 0o755 },
      );

      // Keep the test PATH when Electron imports its login shell environment.
      const loginShell = path.join(runtimeDir, "login-shell");
      fs.writeFileSync(loginShell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', {
        mode: 0o755,
      });
      desktopEnv.SHELL = loginShell;
      desktopEnv.PATH = `${openerDirectory}${path.delimiter}${process.env.PATH}`;
      desktopEnv.PASEO_TEST_EXTERNAL_OPEN_LOG = externalOpenLog;
    }

    const prepared = await prepareDesktopLaunch({ expoPort, inspectorPort });
    staticServer = prepared.staticServer;
    const { rendererPort, command: desktopCommand, args: desktopCommandArgs } = prepared;
    let desktop;
    async function launchDesktop({ approveSeededPlugin = false } = {}) {
      desktop = spawnLogged(
        "desktop",
        desktopCommand,
        desktopCommandArgs,
        {
          cwd: rootDir,
          env: {
            ...desktopEnv,
            EXPO_UNSTABLE_HEADLESS: "1",
            EXPO_PORT: String(rendererPort),
            EXPO_DEV_URL: `http://localhost:${rendererPort}`,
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
      const opened = await waitForAppPage(browser, rendererPort);
      await hideDeveloperToasts(opened);
      const openedStatus = await waitForDesktopStatus(opened);
      await settleDesktopStartup(opened, { approveSeededPlugin });
      return { page: opened, status: openedStatus };
    }
    const { page, status } = await launchDesktop({ approveSeededPlugin: true });
    async function checkProfiles() {
      const caller = await createCallerAgent(daemonPort, paseoHome);
      const profileClient = await connectBrowserToolClient(daemonPort, paseoHome, caller);
      const inspect = (expression) => evaluateDesktopWindow(inspectorPort, expression);
      try {
        return await runProfileJourney({
          page,
          inspect,
          artifactDir,
          url: target.url + "profile-account",
          workspaceIds,
          serverId: status.serverId,
          tool: (name, args) => callBrowserTool(profileClient, name, args),
          openWorkspace: openBrowserWorkspace,
          restart: async () => {
            await inspect(
              "setTimeout(() => process.mainModule.require('electron').app.quit(), 100); return true;",
            );
            await expect
              .poll(() => desktop.child.exitCode !== null || desktop.child.signalCode !== null, {
                timeout: 30000,
              })
              .toBe(true);
            if (!staticServer) {
              await waitForPortClosed(expoPort, "Expo dev server");
            }
            const { page: reopened } = await launchDesktop();
            // With the plugin fixture's second host, the launcher's open-project request
            // can show a host chooser over the restored workspace.
            const chooser = reopened.getByTestId("host-chooser");
            await reopened.addLocatorHandler(chooser, () => reopened.keyboard.press("Escape"), {
              times: 1,
            });
            return reopened;
          },
        });
      } finally {
        await profileClient.close();
      }
    }
    if (only.browserProfiles) {
      const profiles = await checkProfiles();
      writeJson(path.join(artifactDir, "result.json"), { profiles });
      console.log("Per-tab browser profile journey passed.");
      return;
    }

    const checkAuthentication = () =>
      runAuthenticationRegression({
        page,
        serverId: status.serverId,
        daemonPort,
        url: target.url,
        externalOpenLog: process.platform === "linux" ? externalOpenLog : null,
        artifactDir,
      });

    if (process.env.PASEO_DESKTOP_AUTHENTICATION_ONLY === "1") {
      const authentication = await checkAuthentication();
      writeJson(path.join(artifactDir, "result.json"), { authentication });
      console.log("Desktop provider authentication external browser passed.");
      return;
    }

    const checkPluginLinks = () =>
      runPluginLinksRegression({
        page,
        remotePort,
        workspaceId: workspaceIds[0],
        remoteWorkspaceId: workspaceIds[1],
        url: target.url,
        artifactDir,
        externalOpenLog,
        evaluateMain: (expression) => evaluateDesktopWindow(inspectorPort, expression),
      });
    const checkFocusIsolation = (browserClient, callerAgentId, typingAgent) =>
      runBrowserFocusIsolationRegression({
        page,
        client: browserClient,
        call: (name, args) => callBrowserTool(browserClient, name, args),
        serverId: status.serverId,
        targetUrl: target.url,
        browserWorkspaceId: workspaceIds[0],
        callerAgentId,
        typingAgent,
        resizeWindow: (size) => resizeDesktopWindow(inspectorPort, size),
        evaluateMain: (expression) => evaluateDesktopWindow(inspectorPort, expression),
      });
    const checkPermissions = (browserClient) =>
      runBrowserPermissionsRegression({
        page,
        call: (name, args) => callBrowserTool(browserClient, name, args),
        serverId: status.serverId,
        targetUrl: target.url,
        browserWorkspaceId: workspaceIds[0],
      });
    const checkTabDrag = async () => {
      const workspaceId = workspaceIds[2];
      const agentId = await createCallerAgent(daemonPort, paseoHome, workspaceId);
      const dragClient = await connectBrowserToolClient(daemonPort, paseoHome, agentId);
      try {
        return await runBrowserTabDragRegression({
          page,
          call: (name, args) => callBrowserTool(dragClient, name, args),
          evaluateMain: (expression) => evaluateDesktopWindow(inspectorPort, expression),
          resizeWindow: (size) => resizeDesktopWindow(inspectorPort, size),
          serverId: status.serverId,
          workspaceId,
          agentId,
          targetUrl: target.url,
          artifactDir,
        });
      } finally {
        await dragClient.close();
      }
    };
    if (only.browserTabDrag) {
      const tabDrag = await checkTabDrag();
      writeJson(path.join(artifactDir, "result.json"), { tabDrag });
      console.log("Tab drag over a browser pane regression passed.");
      return;
    }
    if (only.browserPermissions) {
      const callerAgentId = await createCallerAgent(daemonPort, paseoHome);
      client = await connectBrowserToolClient(daemonPort, paseoHome, callerAgentId);
      const permissions = await checkPermissions(client);
      writeJson(path.join(artifactDir, "result.json"), { permissions });
      console.log("Desktop browser permissions regression passed.");
      return;
    }
    if (only.browserFocus) {
      const callerAgentId = await createCallerAgent(daemonPort, paseoHome);
      const typingAgent = {
        workspaceId: workspaceIds.at(-1),
        agentId: await createCallerAgent(daemonPort, paseoHome, workspaceIds.at(-1)),
      };
      client = await connectBrowserToolClient(daemonPort, paseoHome, callerAgentId);
      const focusIsolation = await checkFocusIsolation(client, callerAgentId, typingAgent);
      writeJson(path.join(artifactDir, "result.json"), { focusIsolation });
      console.log("Desktop browser focus isolation regression passed.");
      return;
    }
    if (only.workspaceSwitcher) {
      const callerAgentId = await createCallerAgent(daemonPort, paseoHome);
      client = await connectBrowserToolClient(daemonPort, paseoHome, callerAgentId);
      const workspaceSwitcher = await runWorkspaceSwitcherDesktopRegression({
        page,
        call: (name, args) => callBrowserTool(client, name, args),
        serverId: status.serverId,
        workspaceIds,
        targetUrl: new URL(FOCUS_FIXTURE_PATH, target.url).toString(),
        evaluateMain: (expression) => evaluateDesktopWindow(inspectorPort, expression),
      });
      writeJson(path.join(artifactDir, "result.json"), { workspaceSwitcher });
      console.log("Desktop workspace switcher Electron regression passed.");
      return;
    }
    if (only.pluginLinks) {
      const pluginLinks = await checkPluginLinks();
      writeJson(path.join(artifactDir, "result.json"), { pluginLinks });
      console.log("Plugin external links and workspace browser passed.");
      return;
    }
    const settingsMemory = await runSettingsMemoryRegression(page);
    if (only.settingsMemory) {
      writeJson(path.join(artifactDir, "result.json"), { settingsMemory });
      console.log(
        `Desktop Settings memory regression passed: ${settingsMemory.detachedAfterWarmRound} detached panes after warm and stress rotations.`,
      );
      return;
    }

    if (runCloseTabShortcut) {
      await verifyCloseTabShortcut({
        page,
        inspectorPort,
        workspaceKey: `${status.serverId}:${workspaceIds[0]}`,
      });
    }

    const adaptiveTheme = await runAdaptiveThemeRegression(artifactDir);

    const callerAgentId = await createCallerAgent(daemonPort, paseoHome);
    const typingAgent = {
      workspaceId: workspaceIds.at(-1),
      agentId: await createCallerAgent(daemonPort, paseoHome, workspaceIds.at(-1)),
    };
    client = await connectBrowserToolClient(daemonPort, paseoHome, callerAgentId);
    const report = await runRegression({
      page,
      client,
      serverId: status.serverId,
      targetUrl: target.url,
      inspectorPort,
      callerAgentId,
      typingAgent,
      artifactDir,
    });
    const localUploadContainment = await verifyLocalUploadContainment({
      client,
      targetUrl: target.url,
      workspaceDir: path.join(workspaceRoot, "workspace-1"),
      runtimeDir,
    });
    const focusIsolation = await checkFocusIsolation(client, callerAgentId, typingAgent);
    const workspaceSwitcher = await runWorkspaceSwitcherDesktopRegression({
      page,
      call: (name, args) => callBrowserTool(client, name, args),
      serverId: status.serverId,
      workspaceIds,
      targetUrl: new URL(FOCUS_FIXTURE_PATH, target.url).toString(),
      evaluateMain: (expression) => evaluateDesktopWindow(inspectorPort, expression),
    });
    const permissions = await checkPermissions(client);
    const pluginLinks = await checkPluginLinks();
    const tabDrag = await checkTabDrag();
    const routingClient = await connectBrowserToolClient(
      daemonPort,
      paseoHome,
      typingAgent.agentId,
    );
    try {
      await verifyBrowserHostRouting({
        page,
        client: routingClient,
        targetUrl: target.url,
        workspaceKey: `${status.serverId}:${typingAgent.workspaceId}`,
      });
    } finally {
      await routingClient.close();
    }
    const authentication = await checkAuthentication();
    await page.getByTestId(`workspace-tab-agent_${typingAgent.agentId}`).click();
    const originalWindowSize = await resizeDesktopWindow(inspectorPort, {
      width: 520,
      height: 800,
    });
    try {
      await runCompactComposerRegression(page);
    } finally {
      await resizeDesktopWindow(inspectorPort, originalWindowSize);
    }
    // Last: the profile journey relaunches Electron.
    const profiles = await checkProfiles();
    writeJson(path.join(artifactDir, "result.json"), {
      ...report,
      localUploadContainment,
      focusIsolation,
      workspaceSwitcher,
      permissions,
      settingsMemory,
      pluginLinks,
      adaptiveTheme,
      browserHostRouting: "passed",
      tabDrag,
      profiles,
      authentication,
    });
    console.log(
      `Browser desktop browser E2E passed: WebContents ${report.originalWebContentsId} remained ${report.finalWebContentsId}; viewport, inactive capture, focus continuity, list, snapshot, click, local-page selectors passed.`,
    );
  } catch (error) {
    console.error(`Browser desktop browser E2E failed. Artifacts: ${artifactDir}`);
    console.error(error);
    throw error;
  } finally {
    await client?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    for (const child of children.toReversed()) stopProcess(child);
    await staticServer?.close().catch(() => undefined);
    await closeServer(target.server);
    await delay(1_000);
    try {
      fs.rmSync(runtimeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      console.warn(`Failed to remove isolated E2E state ${runtimeDir}`, error);
    }
  }
}

await main();
