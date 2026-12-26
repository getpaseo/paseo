import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const require = createRequire(import.meta.url);
const APP_SCRIPT_URL = "paseo://app/app.js";
const SHARED_DEADLINE_MS = 60_000;
const PIPE_DRAIN_AFTER_EXIT_MS = 250;

function makeBundle(versionTag6) {
  const padding = Array.from(
    { length: 4000 },
    (_, index) => `function fn_${index}(value) { return value + ${index}; }`,
  ).join("\n");
  return `${padding}\nwindow.__PASEO_TEST_BUNDLE_VERSION = "${versionTag6}";\n`;
}

function listJsCacheEntries(cacheDir) {
  const entries = [];
  let items;
  try {
    items = readdirSync(cacheDir, { withFileTypes: true });
  } catch {
    return entries;
  }
  for (const item of items) {
    if (!item.isFile() || item.name === "index") {
      continue;
    }
    const stat = statSync(path.join(cacheDir, item.name));
    entries.push({ name: item.name, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  return entries;
}

function signalProcessTree(child, signal) {
  if (!child.pid) {
    return;
  }
  if (process.platform === "win32") {
    if (signal === "SIGKILL") {
      try {
        execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
        return;
      } catch {}
    }
    try {
      child.kill(signal);
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
}

async function terminateAndReap(child, exitedPromise, closedPromise) {
  if (!child.pid) {
    return;
  }
  if (child.exitCode === null && child.signalCode === null) {
    signalProcessTree(child, "SIGTERM");
    const escalated = await Promise.race([
      exitedPromise.then(() => false),
      new Promise((resolve) => setTimeout(() => resolve(true), 2_000)),
    ]);
    if (escalated && child.exitCode === null && child.signalCode === null) {
      signalProcessTree(child, "SIGKILL");
      await Promise.race([
        exitedPromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
    }
  }
  const drained = await Promise.race([
    closedPromise.then(() => true).catch(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), PIPE_DRAIN_AFTER_EXIT_MS)),
  ]);
  if (!drained) {
    signalProcessTree(child, "SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
  }
}

async function runAppSchemeCodeCacheE2E() {
  const electronBinary = require("electron");
  if (typeof electronBinary !== "string") {
    throw new Error("Expected require('electron') to return the Electron binary path");
  }

  const appSchemeSourcePath = fileURLToPath(new URL("../src/app-scheme.ts", import.meta.url));
  const root = mkdtempSync(path.join(tmpdir(), "paseo-app-scheme-e2e-"));
  const deadlineAt = Date.now() + SHARED_DEADLINE_MS;
  let activeLaunch = null;

  const onSignal = () => {
    const cleanup = activeLaunch
      ? terminateAndReap(activeLaunch.child, activeLaunch.exitedPromise, activeLaunch.closedPromise)
      : Promise.resolve();
    void cleanup.finally(() => {
      rmSync(root, { recursive: true, force: true });
      process.exit(1);
    });
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);

  try {
    const appDistDir = path.join(root, "app-dist");
    const userDataDir = path.join(root, "user-data");
    const jsCacheDir = path.join(userDataDir, "Code Cache", "js");
    const appSchemeModulePath = path.join(root, "app-scheme.cjs");
    const mainEntryPath = path.join(root, "main.cjs");
    mkdirSync(appDistDir, { recursive: true });
    mkdirSync(userDataDir, { recursive: true });

    const transpiled = ts.transpileModule(readFileSync(appSchemeSourcePath, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    writeFileSync(appSchemeModulePath, transpiled.outputText, "utf8");

    writeFileSync(
      mainEntryPath,
      `
const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, contentTracing, net, protocol } = require("electron");
const { APP_PRIVILEGED_SCHEME, APP_SCHEME, createAppProtocolHandler } = require(${JSON.stringify(appSchemeModulePath)});

const appDistDir = process.env.PASEO_TEST_DIST_DIR;
const userDataDir = process.env.PASEO_TEST_USER_DATA_DIR;
const traceOutputPath = process.env.PASEO_TEST_TRACE_PATH;
const resultOutputPath = process.env.PASEO_TEST_RESULT_PATH;
const expectCacheWriteAfterMs = process.env.PASEO_TEST_WAIT_CACHE_AFTER_MS
  ? Number(process.env.PASEO_TEST_WAIT_CACHE_AFTER_MS)
  : null;
const jsCacheDir = path.join(userDataDir, "Code Cache", "js");

app.setPath("userData", userDataDir);
protocol.registerSchemesAsPrivileged([APP_PRIVILEGED_SCHEME]);

function hasFreshCacheEntry(minSize, afterMs) {
  let items;
  try {
    items = fs.readdirSync(jsCacheDir, { withFileTypes: true });
  } catch {
    return false;
  }
  return items.some((item) => {
    if (!item.isFile() || item.name === "index") return false;
    const stat = fs.statSync(path.join(jsCacheDir, item.name));
    return stat.size >= minSize && stat.mtimeMs > afterMs;
  });
}

async function waitForCacheEntry(minSize, afterMs) {
  const pollStart = Date.now();
  while (!hasFreshCacheEntry(minSize, afterMs)) {
    if (Date.now() - pollStart > 10_000) {
      throw new Error("Timed out waiting for V8 bytecode cache entry on disk");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

app.whenReady().then(async () => {
  await contentTracing.startRecording({
    included_categories: ["v8", "devtools.timeline"],
  });

  const baseHandler = createAppProtocolHandler({
    appDistDir,
    fetchFile: (fileUrl) => net.fetch(fileUrl),
  });

  let jsHeaders = null;
  protocol.handle(APP_SCHEME, async (request) => {
    const response = await baseHandler(request);
    if (request.url.endsWith(".js")) {
      jsHeaders = {
        url: request.url,
        status: response.status,
        contentType: response.headers.get("content-type"),
        lastModified: response.headers.get("last-modified"),
      };
    }
    return response;
  });

  const win = new BrowserWindow({ show: false });
  await win.loadURL(APP_SCHEME + "://app/");
  const bundleVersion = await win.webContents.executeJavaScript("window.__PASEO_TEST_BUNDLE_VERSION");

  if (expectCacheWriteAfterMs !== null) {
    await waitForCacheEntry(50_000, expectCacheWriteAfterMs);
  }

  await contentTracing.stopRecording(traceOutputPath);
  fs.writeFileSync(resultOutputPath, JSON.stringify({ bundleVersion, jsHeaders }), "utf8");
  app.quit();
});
`,
      "utf8",
    );

    const bundlePath = path.join(appDistDir, "app.js");
    const indexPath = path.join(appDistDir, "index.html");
    writeFileSync(bundlePath, makeBundle("ver001"), "utf8");
    writeFileSync(
      indexPath,
      `<!doctype html><html><body><script defer src="/app.js"></script></body></html>`,
      "utf8",
    );

    const electronArgs =
      process.platform === "linux"
        ? ["--no-sandbox", "--ozone-platform=headless", mainEntryPath]
        : ["--no-sandbox", mainEntryPath];

    const envBase = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => key !== "ELECTRON_RUN_AS_NODE"),
    );

    const runLaunch = async (stepName, { waitCacheAfterMs = null } = {}) => {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Shared E2E deadline exceeded before ${stepName}`);
      }

      const tracePath = path.join(root, `${stepName}.trace.json`);
      const resultPath = path.join(root, `${stepName}.result.json`);
      const childEnv = {
        ...envBase,
        PASEO_TEST_DIST_DIR: appDistDir,
        PASEO_TEST_USER_DATA_DIR: userDataDir,
        PASEO_TEST_TRACE_PATH: tracePath,
        PASEO_TEST_RESULT_PATH: resultPath,
      };
      if (waitCacheAfterMs !== null) {
        childEnv.PASEO_TEST_WAIT_CACHE_AFTER_MS = String(waitCacheAfterMs);
      }

      const child = spawn(electronBinary, electronArgs, {
        env: childEnv,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exitedPromise = new Promise((resolve, reject) => {
        child.once("exit", (code, signal) => resolve([code, signal]));
        child.once("error", reject);
      });
      const closedPromise = new Promise((resolve, reject) => {
        child.once("close", (code, signal) => resolve([code, signal]));
        child.once("error", reject);
      });
      activeLaunch = { child, exitedPromise, closedPromise };

      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });

      const timer = setTimeout(() => {
        void terminateAndReap(child, exitedPromise, closedPromise);
      }, remainingMs);

      try {
        const [exitCode, signal] = await exitedPromise;
        await Promise.race([
          closedPromise.catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, PIPE_DRAIN_AFTER_EXIT_MS)),
        ]);
        assert.equal(exitCode, 0, `${stepName} exited with ${exitCode} (${signal}): ${stderr}`);
      } finally {
        clearTimeout(timer);
        await terminateAndReap(child, exitedPromise, closedPromise);
        if (activeLaunch?.child === child) {
          activeLaunch = null;
        }
      }

      const result = JSON.parse(readFileSync(resultPath, "utf8"));
      const trace = JSON.parse(readFileSync(tracePath, "utf8"));
      const events = trace.traceEvents ?? [];
      const produceCacheEvent = events.find(
        (event) => event.name === "v8.produceCache" && event.args?.data?.url === APP_SCRIPT_URL,
      );
      const compileEvent = events.find(
        (event) => event.name === "v8.compile" && event.args?.data?.url === APP_SCRIPT_URL,
      );

      return {
        version: result.bundleVersion,
        headers: result.jsHeaders,
        producedCacheSize: produceCacheEvent?.args?.data?.producedCacheSize ?? null,
        compileData: compileEvent?.args?.data ?? null,
      };
    };

    // 1. Cold load -> 2. Priming load (writes bytecode cache) -> 3. Warm load (consumes cache)
    const coldV1 = await runLaunch("launch-1-cold-v1");
    assert.equal(coldV1.version, "ver001");
    assert.equal(coldV1.headers.url, APP_SCRIPT_URL);
    assert.equal(coldV1.headers.status, 200);
    assert.equal(coldV1.headers.contentType, "text/javascript");
    assert.equal(typeof coldV1.headers.lastModified, "string");
    assert.ok(coldV1.headers.lastModified.length > 0);

    const primingV1 = await runLaunch("launch-2-priming-v1", { waitCacheAfterMs: 0 });
    assert.equal(primingV1.version, "ver001");
    assert.ok(
      typeof primingV1.producedCacheSize === "number" && primingV1.producedCacheSize > 50_000,
      `Expected producedCacheSize > 50000, got ${primingV1.producedCacheSize}`,
    );

    const cacheEntriesAfterV1 = listJsCacheEntries(jsCacheDir).filter(
      (entry) => entry.size >= primingV1.producedCacheSize,
    );
    assert.equal(cacheEntriesAfterV1.length, 1);

    const warmV1 = await runLaunch("launch-3-warm-v1");
    assert.equal(warmV1.version, "ver001");
    assert.deepEqual(
      {
        cacheKind: warmV1.compileData?.cacheKind,
        cacheRejected: warmV1.compileData?.cacheRejected,
        streamed: warmV1.compileData?.streamed,
        consumedCacheSize: warmV1.compileData?.consumedCacheSize,
      },
      {
        cacheKind: "normal",
        cacheRejected: false,
        streamed: false,
        consumedCacheSize: primingV1.producedCacheSize,
      },
    );

    // 2. Replace same-URL bundle with shifted mtime, warm it completely (cold -> prime -> warm hit)
    const v1Stat = statSync(bundlePath);
    writeFileSync(bundlePath, makeBundle("ver002"), "utf8");
    const v2Mtime = new Date(v1Stat.mtime.getTime() + 2_000);
    utimesSync(bundlePath, v2Mtime, v2Mtime);
    const v2Size = statSync(bundlePath).size;

    const coldV2 = await runLaunch("launch-4-cold-v2");
    assert.equal(coldV2.version, "ver002");
    assert.notEqual(coldV2.compileData?.cacheRejected, false);
    assert.equal(coldV2.compileData?.consumedCacheSize, undefined);

    const cacheMarkBeforeV2Prime = Date.now();
    const primingV2 = await runLaunch("launch-5-priming-v2", {
      waitCacheAfterMs: cacheMarkBeforeV2Prime,
    });
    assert.equal(primingV2.version, "ver002");
    assert.ok(
      typeof primingV2.producedCacheSize === "number" && primingV2.producedCacheSize > 50_000,
    );

    const warmV2 = await runLaunch("launch-6-warm-v2");
    assert.equal(warmV2.version, "ver002");
    assert.deepEqual(
      {
        cacheKind: warmV2.compileData?.cacheKind,
        cacheRejected: warmV2.compileData?.cacheRejected,
        streamed: warmV2.compileData?.streamed,
        consumedCacheSize: warmV2.compileData?.consumedCacheSize,
      },
      {
        cacheKind: "normal",
        cacheRejected: false,
        streamed: false,
        consumedCacheSize: primingV2.producedCacheSize,
      },
    );

    // 3. Replace same-URL bundle while preserving exact file size AND served Last-Modified
    const v2Stat = statSync(bundlePath);
    writeFileSync(bundlePath, makeBundle("ver003"), "utf8");
    utimesSync(bundlePath, v2Stat.atime, v2Stat.mtime);
    assert.equal(statSync(bundlePath).size, v2Size);

    const sameMtimeV3 = await runLaunch("launch-7-same-mtime-v3");
    assert.equal(sameMtimeV3.version, "ver003");
    assert.equal(sameMtimeV3.headers.lastModified, warmV2.headers.lastModified);
    assert.notEqual(sameMtimeV3.compileData?.cacheRejected, false);
    assert.equal(sameMtimeV3.compileData?.consumedCacheSize, undefined);

    // 4. Content-hashed asset upgrade (standard Expo export update) loads the new script cleanly
    writeFileSync(path.join(appDistDir, "app-hash2.js"), makeBundle("ver004"), "utf8");
    writeFileSync(
      indexPath,
      `<!doctype html><html><body><script defer src="/app-hash2.js"></script></body></html>`,
      "utf8",
    );

    const hashedUpgrade = await runLaunch("launch-8-hashed-upgrade");
    assert.equal(hashedUpgrade.version, "ver004");
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    if (activeLaunch) {
      await terminateAndReap(
        activeLaunch.child,
        activeLaunch.exitedPromise,
        activeLaunch.closedPromise,
      );
    }
    rmSync(root, { recursive: true, force: true });
  }
}

await runAppSchemeCodeCacheE2E();
console.log("Verified paseo://app V8 bytecode caching and bundle invalidation");
