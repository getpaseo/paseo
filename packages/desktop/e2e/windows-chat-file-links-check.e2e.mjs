import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { savePersistedConfig } from "@getpaseo/server/configuration";
import { startDaemonInstance, stopDaemonInstance } from "@getpaseo/server/daemon-control";
import { _electron as electron, expect } from "playwright/test";
import { WebSocket } from "ws";
import { warmMetro } from "../../app/e2e/support/metro-warmup.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
const desktopPkg = JSON.parse(
  await readFile(path.join(repo, "packages/desktop/package.json"), "utf8"),
);

async function reservePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  assert.ok(address && typeof address !== "string");
  return address.port;
}

function listExplorerProcesses() {
  if (process.platform !== "win32") return [];
  const raw = execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='explorer.exe'\" | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress",
    ],
    { encoding: "utf8" },
  ).trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function diffExplorers(before, after) {
  const beforeIds = new Set(before.map((p) => p.ProcessId));
  return after.filter((p) => !beforeIds.has(p.ProcessId));
}

function toPosixSlashes(p) {
  return p.replace(/\\/g, "/");
}

function buildTwoSlashFileUrl(filePath) {
  const posix = toPosixSlashes(filePath);
  if (/^[A-Za-z]:\//.test(posix)) {
    return `file://${posix}`;
  }
  return `file://${posix}`;
}

function buildLowerDriveFileUrl(filePath) {
  const url = pathToFileURL(filePath).href;
  return url.replace(/^file:\/\/\/([A-Z]):\//, (_m, drive) => `file:///${drive.toLowerCase()}:/`);
}

function buildBackslashFileUrl(filePath) {
  if (/^[A-Za-z]:[\\/]/.test(filePath)) {
    return `file:///${filePath.replace(/\//g, "\\")}`;
  }
  return pathToFileURL(filePath).href;
}

const root = await mkdtemp(path.join(os.tmpdir(), "paseo-win-links-"));
const home = path.join(root, "home");
const workspaceDir = path.join(root, "repo");
const outsideDir = path.join(root, "outside");
const userDataDir = path.join(root, "user-data");
await mkdir(workspaceDir, { recursive: true });
await mkdir(outsideDir, { recursive: true });

const workspaceJsonPath = path.join(workspaceDir, "paseo.json");
const nestedGuidePath = path.join(workspaceDir, "docs", "guide.md");
const outsideFilePath = path.join(outsideDir, "outside-notes.txt");
await mkdir(path.dirname(nestedGuidePath), { recursive: true });
await writeFile(workspaceJsonPath, '{\n  "name": "workspace-paseo-json-marker"\n}\n');
await writeFile(nestedGuidePath, "# Guide\nNESTED_GUIDE_MARKER_11401\n");
await writeFile(outsideFilePath, "OUTSIDE_FILE_MARKER_11401\n");

const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith("PASEO_") && key !== "ELECTRON_RUN_AS_NODE",
  ),
);
env.HOME = root;
env.USERPROFILE = root;
env.PASEO_HOME = home;
env.PASEO_NODE_ENV = "development";

const daemonPort = await reservePort();
const metroPort = await reservePort();
const listen = `127.0.0.1:${daemonPort}`;

savePersistedConfig(home, {
  daemon: { listen, relay: { enabled: false }, cors: { allowedOrigins: ["*"] } },
  features: {
    dictation: { enabled: false },
    voiceMode: { enabled: false },
  },
});

const threeSlashOutsideUrl = pathToFileURL(outsideFilePath).href;
const twoSlashOutsideUrl = buildTwoSlashFileUrl(outsideFilePath);
const lowerDriveInsideUrl = buildLowerDriveFileUrl(workspaceJsonPath);
const upperDriveInsideUrl = pathToFileURL(workspaceJsonPath).href;
const backslashOutsideUrl = buildBackslashFileUrl(outsideFilePath);

const reply = [
  "Here are the test links:",
  "1. Relative: [paseo.json](paseo.json)",
  "1b. Nested relative: [docs/guide.md](docs/guide.md)",
  "1c. Missing relative: [missing.txt](missing.txt)",
  `2. Outside three-slash: [outside-three-slash](${threeSlashOutsideUrl})`,
  `3. Outside two-slash: [outside-two-slash](${twoSlashOutsideUrl})`,
  `4. Inside lower-drive: [inside-lower-drive](${lowerDriveInsideUrl})`,
  `5. Inside upper-drive: [inside-upper-drive](${upperDriveInsideUrl})`,
  `6. Outside backslash: [outside-backslash](${backslashOutsideUrl})`,
  `6b. Bare Windows path link: [outside-win-path](${outsideFilePath})`,
  `7. Inline code file URL: \`${threeSlashOutsideUrl}\``,
  `8. Bare file URL text: ${threeSlashOutsideUrl}`,
  "9. HTTPS link: [example-https](https://example.test/docs)",
].join("\n\n");

console.log("Test paths:", {
  platform: process.platform,
  workspaceDir,
  workspaceJsonPath,
  outsideFilePath,
  threeSlashOutsideUrl,
  twoSlashOutsideUrl,
  lowerDriveInsideUrl,
  upperDriveInsideUrl,
  backslashOutsideUrl,
});

let daemonInstance = null;
let client = null;
let metro = null;
let desktop = null;

try {
  const launch = await startDaemonInstance({
    home,
    command: process.execPath,
    args: [path.join(repo, "packages/server/dist/scripts/supervisor-entrypoint.js")],
    env,
    mode: "deployment",
    desktopManaged: true,
    timeoutMs: 30_000,
  });
  daemonInstance = launch.instance;

  client = new DaemonClient({
    url: `ws://${listen}/ws`,
    clientId: "win-links-check",
    clientType: "cli",
    appVersion: desktopPkg.version,
    webSocketFactory: (url, options) =>
      new WebSocket(url, options?.protocols, { headers: options?.headers }),
  });
  await client.connect();

  const createdWorkspace = await client.createWorkspace({
    source: { kind: "directory", path: workspaceDir },
    title: "WinLinksCheck",
  });
  assert.ok(createdWorkspace.workspace, createdWorkspace.error ?? "Failed to create workspace");
  const workspaceId = createdWorkspace.workspace.id;

  const agent = await client.createAgent({
    provider: "mock",
    cwd: workspaceDir,
    workspaceId,
    title: "Chat link check",
    modeId: "load-test",
    model: "e2e-fast-stream",
    initialPrompt: "Show links",
    featureValues: { mockAssistantResponse: reply },
  });
  await client.waitForFinish(agent.id, 30_000);
  const serverId = client.getLastServerInfoMessage()?.serverId;
  assert.ok(serverId, "Missing serverId from daemon server_info");

  const metroLog = openSync(path.join(root, "metro.log"), "w");
  metro = spawn(
    process.execPath,
    [
      path.join(repo, "node_modules/expo/bin/cli"),
      "start",
      "--web",
      "--port",
      String(metroPort),
      "--offline",
    ],
    {
      cwd: path.join(repo, "packages/app"),
      detached: process.platform !== "win32",
      stdio: ["ignore", metroLog, metroLog],
      env: {
        ...env,
        EXPO_NO_DOTENV: "1",
        EXPO_UNSTABLE_HEADLESS: "1",
        CI: "1",
        PASEO_WEB_PLATFORM: "electron",
        EXPO_PUBLIC_LOCAL_DAEMON: listen,
      },
    },
  );
  closeSync(metroLog);

  await expect
    .poll(
      async () => {
        try {
          return (await fetch(`http://127.0.0.1:${metroPort}/status`)).ok;
        } catch {
          return false;
        }
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  await warmMetro(metroPort);

  const wrapperPath = path.join(root, "main-wrapper.cjs");
  await writeFile(
    wrapperPath,
    `
const electron = require("electron");
electron.app.setPath("userData", ${JSON.stringify(userDataDir)});
globalThis.__paseoLinkCheck = {
  shellOpenExternal: [],
  shellOpenPath: [],
  shellShowItemInFolder: [],
  willNavigate: [],
};
const origOpenExternal = electron.shell.openExternal.bind(electron.shell);
const origOpenPath = electron.shell.openPath.bind(electron.shell);
const origShowItemInFolder = electron.shell.showItemInFolder.bind(electron.shell);
electron.shell.openExternal = async (url, options) => {
  globalThis.__paseoLinkCheck.shellOpenExternal.push({ url, at: Date.now() });
  if (typeof url === "string" && url.startsWith("http://127.0.0.1:")) {
    return;
  }
  return await origOpenExternal(url, options);
};
electron.shell.openPath = async (p) => {
  globalThis.__paseoLinkCheck.shellOpenPath.push({ path: p, at: Date.now() });
  return await origOpenPath(p);
};
electron.shell.showItemInFolder = (p) => {
  globalThis.__paseoLinkCheck.shellShowItemInFolder.push({ path: p, at: Date.now() });
  return origShowItemInFolder(p);
};
electron.app.on("browser-window-created", (_event, win) => {
  win.webContents.once("did-finish-load", () => {
    win.webContents.on("will-navigate", (event, url) => {
      globalThis.__paseoLinkCheck.willNavigate.push({
        url,
        defaultPrevented: event.defaultPrevented,
        at: Date.now(),
      });
    });
  });
});
require(${JSON.stringify(path.join(repo, "packages/desktop/dist/main.js"))});
`,
  );

  const electronArgs = [wrapperPath];
  if (process.platform === "linux") electronArgs.push("--no-sandbox");

  desktop = await electron.launch({
    args: electronArgs,
    env: {
      ...env,
      EXPO_DEV_URL: `http://127.0.0.1:${metroPort}`,
      PASEO_DISABLE_SINGLE_INSTANCE_LOCK: "1",
      PASEO_ELECTRON_USER_DATA_DIR: userDataDir,
      PASEO_LISTEN: listen,
    },
  });

  const page = await desktop.firstWindow();
  page.on("pageerror", (error) => console.log("Renderer pageerror:", error.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" || msg.type() === "warning") {
      console.log(`Renderer ${msg.type()}:`, msg.text());
    }
  });
  await page.route(/:(6767|6768)\b/, (route) => route.abort());

  // Wait for app origin to load, then register our isolated daemon in the host registry and reload.
  await page.waitForURL((url) => url.origin === `http://127.0.0.1:${metroPort}`, {
    timeout: 90_000,
  });
  await page.evaluate(
    ({ port, id }) => {
      const key = "@paseo:daemon-registry";
      const registry = JSON.parse(localStorage.getItem(key) || "[]");
      const endpoint = `127.0.0.1:${port}`;
      const connection = { id: `direct:${endpoint}`, type: "directTcp", endpoint };
      const now = new Date().toISOString();
      registry.push({
        serverId: id,
        label: "Local Test Host",
        connections: [connection],
        preferredConnectionId: connection.id,
        createdAt: now,
        updatedAt: now,
      });
      localStorage.setItem(key, JSON.stringify(registry));
    },
    { port: daemonPort, id: serverId },
  );
  await page.reload({ waitUntil: "load" });

  const workspaceRow = page.getByTestId(`sidebar-workspace-row-${serverId}:${workspaceId}`).first();
  try {
    await expect(workspaceRow).toBeVisible({ timeout: 60_000 });
  } catch (err) {
    console.log("DEBUG_URL:", page.url());
    console.log(
      "DEBUG_DAEMON_STATUS:",
      await page.evaluate(() => window.paseoDesktop?.invoke?.("desktop_daemon_status")),
    );
    console.log("DEBUG_LOCALSTORAGE:", await page.evaluate(() => ({ ...localStorage })));
    throw err;
  }
  await workspaceRow.click();
  await page.mouse.move(800, 100);
  await expect(page.getByTestId("hover-card-workspace-cwd"))
    .toBeHidden({ timeout: 10_000 })
    .catch(() => {});

  const assistant = page.getByTestId("assistant-message");
  try {
    await expect(assistant).toBeVisible({ timeout: 30_000 });
  } catch {
    // Open the agent tab explicitly if workspace opened on another tab.
    const agentTab = page.getByText("Chat link check", { exact: true }).first();
    if (await agentTab.isVisible().catch(() => false)) {
      await agentTab.click();
    }
    try {
      await expect(assistant).toBeVisible({ timeout: 30_000 });
    } catch (err) {
      console.log("DEBUG_URL_WS:", page.url());
      console.log(
        "DEBUG_BODY_WS:",
        await page
          .locator("body")
          .innerText()
          .catch(() => "err"),
      );
      throw err;
    }
  }
  await expect(assistant).toContainText("Here are the test links:", { timeout: 30_000 });

  const renderedLinks = await assistant.locator("a").evaluateAll((anchors) =>
    anchors.map((a) => ({
      text: a.textContent,
      href: a.getAttribute("href"),
      target: a.getAttribute("target"),
    })),
  );
  console.log("RENDERED_LINKS:", JSON.stringify(renderedLinks, null, 2));

  async function resetCounters() {
    await desktop.evaluate(() => {
      globalThis.__paseoLinkCheck.shellOpenExternal.length = 0;
      globalThis.__paseoLinkCheck.shellOpenPath.length = 0;
      globalThis.__paseoLinkCheck.shellShowItemInFolder.length = 0;
      globalThis.__paseoLinkCheck.willNavigate.length = 0;
    });
  }

  async function readCounters() {
    return await desktop.evaluate(() => ({
      ...globalThis.__paseoLinkCheck,
    }));
  }

  async function ensureOnChatTab() {
    const agentTab = page.getByTestId(`workspace-tab-agent_${agent.id}`).first();
    if (await agentTab.isVisible().catch(() => false)) {
      await agentTab.click();
    }
    // Close any previously opened file tabs so each test starts cleanly.
    const fileTabs = page.locator('[data-testid^="workspace-tab-file_"]');
    while ((await fileTabs.count()) > 0) {
      const tab = fileTabs.first();
      await tab.click({ button: "right" });
      const closeItem = page.getByRole("menuitem", { name: "Close", exact: true }).first();
      if (await closeItem.isVisible().catch(() => false)) {
        await closeItem.click();
      } else {
        await page.keyboard.press("Escape");
        break;
      }
      await delay(100);
    }
    if (await agentTab.isVisible().catch(() => false)) {
      await agentTab.click();
    }
    await page.mouse.move(800, 100);
    await expect(assistant).toBeVisible({ timeout: 10_000 });
  }

  async function testLinkClick(label, linkLocator, expectedContentMarker, clickOptions = {}) {
    await ensureOnChatTab();
    await resetCounters();
    const explorersBefore = listExplorerProcesses();
    await linkLocator.click(clickOptions);
    await delay(1_500);
    const explorersAfter = listExplorerProcesses();
    const spawnedExplorers = diffExplorers(explorersBefore, explorersAfter);
    const counters = await readCounters();
    const visibleFilePane = page.locator('[data-testid="workspace-file-pane"]:visible').first();
    if (expectedContentMarker) {
      await expect(visibleFilePane)
        .toContainText(expectedContentMarker, { timeout: 10_000 })
        .catch(() => {});
    }
    const filePaneText = await visibleFilePane.innerText().catch(() => null);
    const tabIds = await page.locator('[data-testid^="workspace-tab-file_"]').evaluateAll((els) =>
      els.map((e) => ({
        testId: e.getAttribute("data-testid"),
        selected: e.getAttribute("aria-selected"),
      })),
    );
    const notFoundToast = await page
      .getByTestId("assistant-file-link-not-found-toast")
      .innerText()
      .catch(() => null);
    const result = {
      label,
      clickOptions,
      tabIds,
      hasExpectedContent:
        expectedContentMarker && filePaneText ? filePaneText.includes(expectedContentMarker) : null,
      filePanePreview: filePaneText ? filePaneText.slice(0, 200) : null,
      notFoundToast,
      counters,
      spawnedExplorers,
    };
    console.log("LINK_CHECK_RESULT:", JSON.stringify(result));
    return result;
  }

  // Left-click tests
  const r1 = await testLinkClick(
    "relative-paseo-json-left",
    assistant.getByRole("link", { name: "paseo.json", exact: true }),
    "workspace-paseo-json-marker",
  );
  const r1b = await testLinkClick(
    "relative-nested-guide-left",
    assistant.getByRole("link", { name: "docs/guide.md", exact: true }),
    "NESTED_GUIDE_MARKER_11401",
  );
  const r1c = await testLinkClick(
    "relative-missing-left",
    assistant.getByRole("link", { name: "missing.txt", exact: true }),
    null,
  );
  const r2 = await testLinkClick(
    "outside-three-slash-left",
    assistant.getByRole("link", { name: "outside-three-slash", exact: true }),
    "OUTSIDE_FILE_MARKER_11401",
  );
  const r3 = await testLinkClick(
    "outside-two-slash-left",
    assistant.getByRole("link", { name: "outside-two-slash", exact: true }),
    "OUTSIDE_FILE_MARKER_11401",
  );
  const r4 = await testLinkClick(
    "inside-lower-drive-left",
    assistant.getByRole("link", { name: "inside-lower-drive", exact: true }),
    "workspace-paseo-json-marker",
  );
  const r5 = await testLinkClick(
    "inside-upper-drive-left",
    assistant.getByRole("link", { name: "inside-upper-drive", exact: true }),
    "workspace-paseo-json-marker",
  );
  const r6 = await testLinkClick(
    "outside-backslash-left",
    assistant.getByRole("link", { name: "outside-backslash", exact: true }),
    "OUTSIDE_FILE_MARKER_11401",
  );
  const r6b = await testLinkClick(
    "outside-win-path-left",
    assistant.getByRole("link", { name: "outside-win-path", exact: true }),
    "OUTSIDE_FILE_MARKER_11401",
  );
  const inlineCodeLink = assistant.locator("a", { hasText: threeSlashOutsideUrl }).first();
  const inlineCodeCount = await inlineCodeLink.count();
  const r7 =
    inlineCodeCount > 0
      ? await testLinkClick(
          "inline-code-file-url-left",
          inlineCodeLink,
          "OUTSIDE_FILE_MARKER_11401",
        )
      : { label: "inline-code-file-url-left", skipped: "not rendered as anchor" };

  // Middle-click tests on the two report forms
  const r1Mid = await testLinkClick(
    "relative-paseo-json-middle",
    assistant.getByRole("link", { name: "paseo.json", exact: true }),
    null,
    { button: "middle" },
  );
  const r2Mid = await testLinkClick(
    "outside-three-slash-middle",
    assistant.getByRole("link", { name: "outside-three-slash", exact: true }),
    null,
    { button: "middle" },
  );

  // Right-click menu checks
  async function inspectContextMenu(label, linkLocator) {
    await ensureOnChatTab();
    await linkLocator.click({ button: "right" });
    const menu = page.getByTestId("markdown-link-menu");
    await expect(menu).toBeVisible({ timeout: 10_000 });
    const items = await menu.getByRole("menuitem").allInnerTexts();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    console.log("CONTEXT_MENU_ITEMS:", JSON.stringify({ label, items }));
  }
  await inspectContextMenu(
    "relative-paseo-json-menu",
    assistant.getByRole("link", { name: "paseo.json", exact: true }),
  );
  await inspectContextMenu(
    "outside-three-slash-menu",
    assistant.getByRole("link", { name: "outside-three-slash", exact: true }),
  );

  // Direct Desktop opener.openUrl / window.open check for file:// URL
  await resetCounters();
  const explorersBeforeOpener = listExplorerProcesses();
  const openerResult = await page.evaluate(async (fileUrl) => {
    const direct = await window.paseoDesktop?.opener?.openUrl?.(fileUrl);
    const popup = window.open(fileUrl, "_blank");
    return { direct, popupClosed: popup === null };
  }, threeSlashOutsideUrl);
  await delay(1_000);
  const explorersAfterOpener = listExplorerProcesses();
  console.log(
    "OPENER_DIRECT_CHECK:",
    JSON.stringify({
      openerResult,
      counters: await readCounters(),
      spawnedExplorers: diffExplorers(explorersBeforeOpener, explorersAfterOpener),
    }),
  );

  // Assert core expectations for left clicks so CI summary surfaces any failure loudly
  assert.ok(
    r1.hasExpectedContent,
    `Expected relative link to open paseo.json: ${JSON.stringify(r1)}`,
  );
  assert.ok(
    r2.hasExpectedContent,
    `Expected file:/// outside link to open outside-notes.txt: ${JSON.stringify(r2)}`,
  );
  assert.equal(r1.spawnedExplorers.length, 0);
  assert.equal(r2.spawnedExplorers.length, 0);
  assert.equal(r1Mid.spawnedExplorers.length, 0);
  assert.equal(r2Mid.spawnedExplorers.length, 0);
  console.log("ALL_WINDOWS_LINK_CHECKS_PASSED", {
    r1Ok: r1.hasExpectedContent,
    r1bOk: r1b.hasExpectedContent,
    r1cFilePane: r1c.filePanePreview,
    r2Ok: r2.hasExpectedContent,
    r3Ok: r3.hasExpectedContent,
    r4Ok: r4.hasExpectedContent,
    r5Ok: r5.hasExpectedContent,
    r6Ok: r6.hasExpectedContent,
    r6bOk: r6b.hasExpectedContent,
    r7: r7.skipped ?? r7.hasExpectedContent,
  });
} finally {
  if (desktop) {
    const child = desktop.process();
    const exited = once(child, "exit");
    await desktop.evaluate(({ app }) => app.exit(0)).catch(() => {});
    await Promise.race([exited, delay(5_000)]);
  }
  await client?.close().catch(() => {});
  if (daemonInstance) {
    await stopDaemonInstance(home, {
      instance: daemonInstance,
      force: true,
      timeoutMs: 2_000,
    }).catch(() => {});
  }
  if (metro && metro.exitCode === null) {
    try {
      if (process.platform === "win32") metro.kill("SIGTERM");
      else process.kill(-metro.pid, "SIGTERM");
    } catch {}
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
