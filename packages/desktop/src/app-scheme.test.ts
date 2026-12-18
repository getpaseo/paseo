import { spawnSync } from "node:child_process";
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
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { APP_PRIVILEGED_SCHEME, APP_SCHEME, createAppProtocolHandler } from "./app-scheme.js";

const require = createRequire(import.meta.url);

function makeBundle(versionTag6: string): string {
  const padding = Array.from(
    { length: 4000 },
    (_, index) => `function fn_${index}(value) { return value + ${index}; }`,
  ).join("\n");
  return `${padding}\nwindow.__PASEO_TEST_BUNDLE_VERSION = "${versionTag6}";\n`;
}

function listFilesRecursive(dir: string): Array<{ relativePath: string; size: number }> {
  const entries: Array<{ relativePath: string; size: number }> = [];
  const walk = (currentDir: string): void => {
    let items;
    try {
      items = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const fullPath = path.join(currentDir, item.name);
      if (item.isDirectory()) {
        walk(fullPath);
      } else {
        entries.push({
          relativePath: path.relative(dir, fullPath).replaceAll("\\", "/"),
          size: statSync(fullPath).size,
        });
      }
    }
  };
  walk(dir);
  return entries;
}

describe("app-scheme", () => {
  it("registers the paseo scheme with standard, secure, fetch, and codeCache privileges", () => {
    expect(APP_SCHEME).toBe("paseo");
    expect(APP_PRIVILEGED_SCHEME).toEqual({
      scheme: "paseo",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        codeCache: true,
      },
    });
  });

  it("routes SPA fallbacks, redirects /index.html, blocks traversal, and fetches static assets", async () => {
    const appDistDir = path.resolve(tmpdir(), "paseo-app-dist-test");
    const fetchedUrls: string[] = [];
    const handler = createAppProtocolHandler({
      appDistDir,
      fetchFile: (fileUrl) => {
        fetchedUrls.push(fileUrl);
        return new Response("ok", { status: 200 });
      },
    });

    const wrongHost = await handler({ url: "paseo://settings/general" });
    expect(wrongHost.status).toBe(404);

    const rootIndexRedirect = await handler({ url: "paseo://app/index.html?serverId=s1#top" });
    expect(rootIndexRedirect.status).toBe(307);
    expect(rootIndexRedirect.headers.get("location")).toBe("paseo://app/?serverId=s1#top");

    const nestedIndexRedirect = await handler({ url: "paseo://app/chat/index.html" });
    expect(nestedIndexRedirect.status).toBe(307);
    expect(nestedIndexRedirect.headers.get("location")).toBe("paseo://app/chat");

    const traversal = await handler({ url: "paseo://app/..%2Fsecret.js" });
    expect(traversal.status).toBe(404);

    const encodedTraversal = await handler({ url: "paseo://app/%2e%2e%2fsecret.js" });
    expect(encodedTraversal.status).toBe(404);

    const spaRoute = await handler({ url: "paseo://app/new?serverId=srv-1" });
    expect(spaRoute.status).toBe(200);

    const jsAsset = await handler({ url: "paseo://app/_expo/static/js/web/entry-abc123.js" });
    expect(jsAsset.status).toBe(200);

    expect(fetchedUrls).toEqual([
      pathToFileURL(path.join(appDistDir, "index.html")).toString(),
      pathToFileURL(path.join(appDistDir, "_expo/static/js/web/entry-abc123.js")).toString(),
    ]);
  });

  it(
    "writes V8 bytecode cache for paseo://app and invalidates stale bundles across upgrades",
    {
      timeout: 45_000,
    },
    () => {
      const electronBinary: unknown = require("electron");
      if (typeof electronBinary !== "string") {
        throw new Error("Expected require('electron') to return the Electron binary path");
      }

      const root = mkdtempSync(path.join(tmpdir(), "paseo-app-scheme-e2e-"));
      try {
        const appDistDir = path.join(root, "app-dist");
        const userDataDir = path.join(root, "user-data");
        const appSchemeModulePath = path.join(root, "app-scheme.cjs");
        const mainEntryPath = path.join(root, "main.cjs");
        mkdirSync(appDistDir, { recursive: true });
        mkdirSync(userDataDir, { recursive: true });

        const appSchemeSource = readFileSync(
          path.resolve(import.meta.dirname, "app-scheme.ts"),
          "utf8",
        );
        const transpiled = ts.transpileModule(appSchemeSource, {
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
const { app, BrowserWindow, contentTracing, net, protocol } = require("electron");
const { APP_PRIVILEGED_SCHEME, APP_SCHEME, createAppProtocolHandler } = require(${JSON.stringify(appSchemeModulePath)});

const appDistDir = process.env.PASEO_TEST_DIST_DIR;
const userDataDir = process.env.PASEO_TEST_USER_DATA_DIR;
const traceOutputPath = process.env.PASEO_TEST_TRACE_PATH;

app.setPath("userData", userDataDir);
protocol.registerSchemesAsPrivileged([APP_PRIVILEGED_SCHEME]);

app.whenReady().then(async () => {
  await contentTracing.startRecording({
    included_categories: ["v8", "devtools.timeline"],
  });

  const baseHandler = createAppProtocolHandler({
    appDistDir,
    fetchFile: (fileUrl) => net.fetch(fileUrl),
  });

  protocol.handle(APP_SCHEME, async (request) => {
    const response = await baseHandler(request);
    if (request.url.endsWith(".js")) {
      console.log(
        "JS_HEADERS:" +
          JSON.stringify({
            url: request.url,
            status: response.status,
            contentType: response.headers.get("content-type"),
            hasLastModified: Boolean(response.headers.get("last-modified")),
          }),
      );
    }
    return response;
  });

  const win = new BrowserWindow({ show: false });
  await win.loadURL(APP_SCHEME + "://app/");
  const bundleVersion = await win.webContents.executeJavaScript("window.__PASEO_TEST_BUNDLE_VERSION");
  console.log("BUNDLE_VERSION:" + bundleVersion);

  await new Promise((resolve) => setTimeout(resolve, 400));
  await contentTracing.stopRecording(traceOutputPath);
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

        const runLaunch = (stepName: string) => {
          const tracePath = path.join(root, `${stepName}.trace.json`);
          const result = spawnSync(electronBinary, electronArgs, {
            env: {
              ...envBase,
              PASEO_TEST_DIST_DIR: appDistDir,
              PASEO_TEST_USER_DATA_DIR: userDataDir,
              PASEO_TEST_TRACE_PATH: tracePath,
            },
            encoding: "utf8",
            timeout: 15_000,
          });
          expect(result.status, `${stepName} stderr: ${result.stderr}`).toBe(0);
          const versionMatch = result.stdout.match(/BUNDLE_VERSION:([^\r\n]+)/);
          const headersMatch = result.stdout.match(/JS_HEADERS:([^\r\n]+)/);
          const trace = JSON.parse(readFileSync(tracePath, "utf8")) as {
            traceEvents?: Array<{ name?: string; args?: Record<string, unknown> }>;
          };
          const events = trace.traceEvents ?? [];
          const compileEvents = events.filter(
            (event) =>
              (event.name === "v8.compile" || event.name === "v8.produceCache") &&
              JSON.stringify(event.args ?? {}).includes("paseo://app/"),
          );
          return {
            version: versionMatch?.[1]?.trim(),
            headers: headersMatch ? (JSON.parse(headersMatch[1]) as Record<string, unknown>) : null,
            compileEvents,
          };
        };

        // Launch 1 (cold) -> Launch 2 (produces V8 code cache) -> Launch 3 (consumes V8 code cache)
        const cold = runLaunch("launch-1-cold");
        expect(cold.version).toBe("ver001");
        expect(cold.headers).toEqual({
          url: "paseo://app/app.js",
          status: 200,
          contentType: "text/javascript",
          hasLastModified: true,
        });

        const priming = runLaunch("launch-2-priming");
        expect(priming.version).toBe("ver001");
        const producedEvent = priming.compileEvents.find(
          (event) => event.name === "v8.produceCache",
        );
        expect(producedEvent).toBeDefined();

        const cacheFiles = listFilesRecursive(path.join(userDataDir, "Code Cache", "js"));
        expect(cacheFiles.some((file) => file.size > 50_000)).toBe(true);

        const warm = runLaunch("launch-3-warm");
        expect(warm.version).toBe("ver001");
        const consumedCompile = warm.compileEvents.find((event) => {
          if (event.name !== "v8.compile") return false;
          const data = event.args?.data as Record<string, unknown> | undefined;
          return typeof data?.consumedCacheSize === "number" && data.consumedCacheSize > 0;
        });
        expect(consumedCompile).toBeDefined();
        expect((consumedCompile?.args?.data as Record<string, unknown>)?.cacheRejected).toBe(false);

        // Same-URL replacement with updated timestamp (and shifted mtime) must not serve stale bytecode.
        const beforeMtime = statSync(bundlePath).mtime;
        writeFileSync(bundlePath, makeBundle("ver002"), "utf8");
        const nextMtime = new Date(beforeMtime.getTime() + 2_000);
        utimesSync(bundlePath, nextMtime, nextMtime);

        const sameUrlNewMtime = runLaunch("launch-4-same-url-new-mtime");
        expect(sameUrlNewMtime.version).toBe("ver002");

        // Same-URL replacement preserving exact byte length AND identical mtime must still invalidate.
        const stableStat = statSync(bundlePath);
        writeFileSync(bundlePath, makeBundle("ver003"), "utf8");
        utimesSync(bundlePath, stableStat.atime, stableStat.mtime);

        const sameUrlSameMtime = runLaunch("launch-5-same-url-same-mtime");
        expect(sameUrlSameMtime.version).toBe("ver003");

        // Content-hashed asset upgrade (standard Expo export update) loads the new script cleanly.
        writeFileSync(path.join(appDistDir, "app-hash2.js"), makeBundle("ver004"), "utf8");
        writeFileSync(
          indexPath,
          `<!doctype html><html><body><script defer src="/app-hash2.js"></script></body></html>`,
          "utf8",
        );

        const hashedUpgrade = runLaunch("launch-6-hashed-upgrade");
        expect(hashedUpgrade.version).toBe("ver004");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
