import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electronPath from "electron";
import { _electron as electron, expect } from "playwright/test";

const root = await mkdtemp(path.join(tmpdir(), "paseo-window-startup-"));
const showWhenReadyPath = fileURLToPath(
  new URL("../dist/window/show-when-ready.js", import.meta.url),
);
const rendererRecoveryPath = fileURLToPath(
  new URL("../dist/window/renderer-recovery.js", import.meta.url),
);

async function launchDesktopWindow() {
  const main = path.join(root, "main.cjs");
  await writeFile(
    main,
    `const { app, BrowserWindow } = require("electron");
     const { showWindowWhenReady } = require(${JSON.stringify(showWhenReadyPath)});
     const { reloadWhenRendererExits } = require(${JSON.stringify(rendererRecoveryPath)});
     app.setPath("userData", ${JSON.stringify(path.join(root, "user-data"))});
     app.whenReady().then(async () => {
       const win = global.mainWindow = new BrowserWindow({ show: false, paintWhenInitiallyHidden: false });
       showWindowWhenReady(win, { showOnLoad: true });
       reloadWhenRendererExits(win);
       await win.loadURL("data:text/html,<h1>Desktop ready</h1>");
       global.visibleAfterLoad = win.isVisible();
     });`,
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== "ELECTRON_RUN_AS_NODE"),
  );
  const displayArgs = process.platform === "linux" ? ["--ozone-platform=x11", "--disable-gpu"] : [];
  return electron.launch({
    args: ["--no-sandbox", ...displayArgs, main],
    env,
  });
}

async function expectLoadedDesktopIsShown(desktop) {
  await expect.poll(() => desktop.evaluate(() => global.visibleAfterLoad)).toBe(true);
  const page = await desktop.firstWindow();
  await expect(page.getByRole("heading", { name: "Desktop ready" })).toBeVisible();
}

function rendererPid(desktop) {
  return desktop.evaluate(() => global.mainWindow.webContents.getOSProcessId());
}

async function expectDesktopReloadsAfterRendererIsTerminated(desktop) {
  const terminated = await rendererPid(desktop);
  process.kill(terminated, "SIGTERM");
  await expect.poll(() => rendererPid(desktop), { timeout: 15_000 }).not.toBe(terminated);
  await expect
    .poll(
      () =>
        desktop.evaluate(() =>
          global.mainWindow.webContents.executeJavaScript("document.body.textContent"),
        ),
      { timeout: 15_000 },
    )
    .toBe("Desktop ready");
}

function findMainWindowRendererPid(rootPid) {
  if (process.platform !== "linux") return null;
  if (!rootPid) {
    throw new Error("Cannot find the main window renderer without the desktop process id");
  }
  const psOutput = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" });
  const childrenByParent = new Map();
  for (const line of psOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const children = childrenByParent.get(ppid);
    if (children) children.push(pid);
    else childrenByParent.set(ppid, [pid]);
  }
  const queue = [rootPid];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const child of childrenByParent.get(parent) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
      try {
        const cmdline = readFileSync(`/proc/${child}/cmdline`, "utf8");
        if (cmdline.includes("--type=renderer") && cmdline.includes("--paseo-w")) {
          return child;
        }
      } catch {
        // Process exited while scanning.
      }
    }
  }
  return null;
}

async function expectDesktopSurvivesRendererKillDuringFirstLoad() {
  if (process.platform !== "linux") return;
  const appDir = fileURLToPath(new URL("..", import.meta.url));
  const killRoot = await mkdtemp(path.join(tmpdir(), "paseo-window-startup-kill-"));
  const requests = [];
  let signalFirstRequest;
  const firstRequestSeen = new Promise((resolve) => {
    signalFirstRequest = resolve;
  });
  const server = createServer((request, response) => {
    requests.push(request.url ?? "/");
    if (requests.length === 1) {
      response.writeHead(200, { "Content-Type": "text/html" });
      response.write("<!doctype html><html><body><h1>Loading</h1>");
      signalFirstRequest();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end("<!doctype html><html><body><h1>Desktop ready</h1></body></html>");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const userData = path.join(killRoot, "user-data");
  const home = path.join(killRoot, "home");
  // Provide a manifest so dev startup skips downloading React DevTools.
  const extensionDir = path.join(userData, "extensions", "fmkadmapgofadopljbjfkapdkoienihi");
  await mkdir(extensionDir, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(
    path.join(extensionDir, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      content_scripts: [
        { matches: ["<all_urls>"], js: ["build/installHook.js"], run_at: "document_start" },
      ],
    }),
  );
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== "ELECTRON_RUN_AS_NODE"),
    ),
    EXPO_DEV_URL: `http://127.0.0.1:${port}/`,
    PASEO_DISABLE_SINGLE_INSTANCE_LOCK: "1",
    PASEO_ELECTRON_USER_DATA_DIR: userData,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
  };
  const desktop = spawn(
    electronPath,
    ["--no-sandbox", "--ozone-platform=x11", "--disable-gpu", appDir],
    {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  desktop.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 15_000;
  let rejectFirstRequest;
  const firstRequestFailure = new Promise((_, reject) => {
    rejectFirstRequest = reject;
  });
  const onDesktopExit = (code, signal) => {
    rejectFirstRequest(
      new Error(
        `Desktop exited (code ${code}, signal ${signal}) before its first page request: ${stderr.trim()}`,
      ),
    );
  };
  const onDesktopError = (error) => {
    rejectFirstRequest(new Error(`Desktop failed to start: ${error.message}`, { cause: error }));
  };
  desktop.once("exit", onDesktopExit);
  desktop.once("error", onDesktopError);
  const firstRequestTimeout = setTimeout(
    () => {
      rejectFirstRequest(
        new Error(`Timed out waiting for the first page request: ${stderr.trim()}`),
      );
    },
    Math.max(0, deadline - Date.now()),
  );
  try {
    await Promise.race([firstRequestSeen, firstRequestFailure]);
    let pid = null;
    while (Date.now() < deadline && desktop.exitCode === null) {
      pid = findMainWindowRendererPid(desktop.pid);
      if (pid !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (pid === null) throw new Error(`Renderer process did not appear: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    process.kill(pid, "SIGTERM");
    while (Date.now() < deadline && requests.length < 2 && desktop.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (desktop.exitCode !== null) {
      throw new Error(
        `Desktop exited with status ${desktop.exitCode} during the first page load: ${stderr.trim()}`,
      );
    }
    expect(requests.length).toBeGreaterThan(1);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(desktop.exitCode).toBeNull();
  } finally {
    clearTimeout(firstRequestTimeout);
    desktop.off("exit", onDesktopExit);
    desktop.off("error", onDesktopError);
    if (desktop.exitCode === null && desktop.pid !== undefined) desktop.kill("SIGTERM");
    await new Promise((resolve) => {
      if (desktop.exitCode !== null || desktop.pid === undefined) {
        resolve();
        return;
      }
      desktop.once("exit", resolve);
      setTimeout(resolve, 3000);
    });
    if (desktop.exitCode === null && desktop.pid !== undefined) desktop.kill("SIGKILL");
    server.close();
    await rm(killRoot, { recursive: true, force: true });
  }
}

let desktop;
try {
  desktop = await launchDesktopWindow();
  await expectLoadedDesktopIsShown(desktop);
  console.log("Loaded desktop is visible without hidden compositor frames");
  await expectDesktopReloadsAfterRendererIsTerminated(desktop);
  console.log("Desktop reloads its window after the renderer is terminated");
} finally {
  await desktop?.close();
  await rm(root, { recursive: true, force: true });
}

await expectDesktopSurvivesRendererKillDuringFirstLoad();
console.log("Desktop survives a renderer kill during the first page load");
