import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

import { startStaticWebServer, waitForMetro, warmMetro } from "../e2e/support/global-setup";

class MetroPort {
  private readonly responses = new Map<string, { status: number; body: string }>();
  readonly requests: string[] = [];

  private constructor(
    readonly port: number,
    private readonly server: Server,
  ) {}

  static async listen(): Promise<MetroPort> {
    let endpoint!: MetroPort;
    const server = createServer((request, response) => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      endpoint.requests.push(pathname);
      const served = endpoint.responses.get(pathname) ?? { status: 500, body: "fallback" };
      response.writeHead(served.status, { "content-type": "text/plain" });
      response.end(served.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to listen for Metro readiness test");
    }
    endpoint = new MetroPort(address.port, server);
    return endpoint;
  }

  serveMetro(): void {
    this.responses.set("/status", { status: 200, body: "packager-status:running" });
  }

  serveWarmableDocument(): void {
    this.responses.set("/", {
      status: 200,
      body: '<html><script src="/index.bundle?platform=web"></script></html>',
    });
    this.responses.set("/index.bundle", {
      status: 200,
      body: '"/lazy.bundle?platform=web&modulesOnly=true&runModule=false"',
    });
    this.responses.set("/lazy.bundle", { status: 200, body: "lazy chunk" });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

let endpoint: MetroPort | null = null;

afterEach(async () => {
  await endpoint?.close();
  endpoint = null;
});

test("Metro readiness rejects another HTTP listener on the selected port", async () => {
  endpoint = await MetroPort.listen();

  await expect(waitForMetro(endpoint.port, { label: "Metro", timeoutMs: 150 })).rejects.toThrow(
    "Expected Metro status",
  );

  endpoint.serveMetro();
  await expect(waitForMetro(endpoint.port, { label: "Metro", timeoutMs: 150 })).resolves.toBe(
    undefined,
  );
});

test("Metro warmup compiles the document's same-origin scripts before tests start", async () => {
  endpoint = await MetroPort.listen();
  endpoint.serveWarmableDocument();

  await warmMetro(endpoint.port);

  expect(endpoint.requests).toEqual(["/", "/index.bundle", "/lazy.bundle"]);
});

test("Metro warmup can skip lazy chunks when only the entry bundle is needed", async () => {
  endpoint = await MetroPort.listen();
  endpoint.serveWarmableDocument();

  await warmMetro(endpoint.port, { includeLazyChunks: false });

  expect(endpoint.requests).toEqual(["/", "/index.bundle"]);
});

test("static web server serves assets, falls back SPA routes to index.html, and rejects missing static chunks", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-static-web-test-"));
  mkdirSync(path.join(dir, "_expo/static/js/web"), { recursive: true });
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body>app</body></html>");
  writeFileSync(path.join(dir, "_expo/static/js/web/app.js"), "console.log('ok');");
  const server = await startStaticWebServer(dir);
  try {
    const root = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toContain("text/html");
    expect(await root.text()).toContain("app");

    const spaRoute = await fetch(`http://127.0.0.1:${server.port}/h/srv_1/workspace/ws_1`);
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain("app");

    const script = await fetch(`http://127.0.0.1:${server.port}/_expo/static/js/web/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("application/javascript");
    expect(await script.text()).toBe("console.log('ok');");

    const missingChunk = await fetch(
      `http://127.0.0.1:${server.port}/_expo/static/js/web/missing.js`,
    );
    expect(missingChunk.status).toBe(404);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
