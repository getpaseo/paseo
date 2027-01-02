import { readdirSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import pino from "pino";

import { createWebUiMiddleware } from "./web-ui.js";

const logger = pino({ level: "silent" });

interface ResponseSnapshot {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function readResponseBody(res: http.IncomingMessage): Promise<string> {
  let body = "";
  res.on("data", (chunk: Buffer) => {
    body += chunk.toString("utf-8");
  });
  await once(res, "end");
  return body;
}

async function request(
  app: express.Application,
  method: string,
  requestPath: string,
  headers: Record<string, string> = {},
): Promise<ResponseSnapshot> {
  const server = http.createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Server did not bind to a TCP port");
  }

  try {
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: address.port,
          path: requestPath,
          method,
          headers: { host: `localhost:${address.port}`, ...headers },
        },
        resolve,
      );
      req.on("error", reject);
      req.end();
    });

    const body = await readResponseBody(res);
    return {
      status: res.statusCode ?? 0,
      headers: res.headers,
      body,
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// Linux exposes the real open descriptors without replacing file or HTTP methods.
function openDescriptors(filePath: string): string[] {
  const realFilePath = realpathSync(filePath);
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === realFilePath;
    } catch (error) {
      // A descriptor can close between listing it and reading its link.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}

async function cancelAfterFirstChunk(
  port: number,
  requestPath: string,
  fileSize: number,
): Promise<void> {
  const req = http.get({ hostname: "127.0.0.1", port, path: requestPath, agent: false });
  try {
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    expect(res.statusCode).toBe(200);
    const [chunk] = (await once(res, "data")) as [Buffer];
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThan(fileSize);
    const closed = once(res, "close");
    req.on("error", () => {});
    res.destroy();
    req.destroy();
    await closed;
  } finally {
    req.destroy();
  }
}

function deferUntilResponseClosed(
  targetPath: string,
  onArrived: () => void,
  onMiddlewareDone: () => void,
): express.RequestHandler {
  return (req, res, next) => {
    if (req.path !== targetPath) {
      next();
      return;
    }
    res.once("close", () => {
      next();
      onMiddlewareDone();
    });
    onArrived();
  };
}

function createApp(options: { enabled: boolean; distDir: string | null }): express.Application {
  const app = express();
  app.use(
    createWebUiMiddleware({
      enabled: options.enabled,
      distDir: options.distDir,
      label: "test-label",
      logger,
    }),
  );
  app.get("/api/health", (_req, res) => res.json({ ok: true }));
  app.get("/mcp", (_req, res) => res.json({ mcp: true }));
  app.get("/mcp/test", (_req, res) => res.json({ mcp: true }));
  app.get("/_internal/mcp/agents", (_req, res) => res.json({ mcp: true }));
  return app;
}

describe("daemon web UI route module", () => {
  let tempRoot: string;
  let distDir: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-web-ui-"));
    distDir = path.join(tempRoot, "dist");
    await mkdir(path.join(distDir, "_expo", "static", "js", "web"), { recursive: true });

    await writeFile(
      path.join(distDir, "index.html"),
      "<!DOCTYPE html><html><head></head><body>app</body></html>",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js"),
      "console.log('uncompressed');",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.br"),
      "console.log('brotli');",
    );
    await writeFile(
      path.join(distDir, "_expo", "static", "js", "web", "index-abc123def4567890.js.gz"),
      "console.log('gzip');",
    );
    await writeFile(path.join(distDir, "styles.css"), "body { color: red; }");
  });

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });

  test("returns 404 when web UI is disabled", async () => {
    const app = createApp({ enabled: false, distDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(404);
    expect(res.body).toBe("");
  });

  test("returns 404 when dist directory is missing", async () => {
    const app = createApp({ enabled: true, distDir: path.join(tempRoot, "missing") });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(404);
  });

  test("serves index.html with injected initial connection hint", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
    expect(res.body).toContain('"listen":"localhost:');
    expect(res.body).toContain('"useTls":false');
    expect(res.body).toContain('"label":"test-label"');
  });

  test("injects hint before closing head tag", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/index.html");

    expect(res.body).toMatch(/window\.__PASEO_INITIAL_DAEMON_CONNECTION__.*<\/head>/);
  });

  test("escapes the injected host hint for inline script safety", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/", {
      host: "evil.test</script><script>alert(1)</script>",
    });

    expect(res.status).toBe(200);
    expect(res.body).toContain("evil.test\\u003C/script\\u003E");
    expect(res.body).not.toContain("evil.test</script>");
  });

  test("falls back to index.html for SPA deep links", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/h/some-server-id/agent/123");

    expect(res.status).toBe(200);
    expect(res.body).toContain("window.__PASEO_INITIAL_DAEMON_CONNECTION__");
    expect(res.body).toContain("app");
  });

  test.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/_internal/mcp/agents",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ])("returns a JSON 404 instead of the SPA for missing %s", async (requestPath) => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", requestPath);

    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
  });

  test("serves well-known files that exist in the dist directory", async () => {
    await mkdir(path.join(distDir, ".well-known"), { recursive: true });
    await writeFile(path.join(distDir, ".well-known", "security.json"), '{"ok":true}');
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/.well-known/security.json");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(res.body).toBe('{"ok":true}');
  });

  test("serves static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/styles.css");

    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(res.body).toBe("body { color: red; }");
  });

  test("selects brotli precompressed asset when accepted", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "br, gzip",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("br");
    expect(res.headers["vary"]).toBe("Accept-Encoding");
    expect(res.body).toBe("console.log('brotli');");
  });

  test("selects gzip precompressed asset when brotli is not accepted", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": "gzip",
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.body).toBe("console.log('gzip');");
  });

  test.each([
    ["br;q=0, gzip", "gzip"],
    ["br;Q=0, gzip", "gzip"],
    ["br;q=0.2, gzip;q=0.8", "gzip"],
    ["gzip, deflate, br", "br"],
    ["br;q=0, *;q=0.5", "gzip"],
    ["gzip;q=0", undefined],
    ["identity, br;q=0.5", undefined],
    ["x-brotli", undefined],
  ])("negotiates a static asset for Accept-Encoding: %s", async (header, expected) => {
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js", {
      "accept-encoding": header,
    });

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe(expected);
    expect(res.headers.vary).toBe("Accept-Encoding");
  });

  test("serves an available gzip asset when the preferred Brotli file is missing", async () => {
    await writeFile(path.join(distDir, "styles.css.gz"), "compressed css");
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "GET", "/styles.css", {
      "accept-encoding": "br, gzip;q=0.8, identity;q=0",
    });

    expect(res.headers["content-encoding"]).toBe("gzip");
    expect(res.body).toBe("compressed css");
  });

  test("rejects a static asset request when every available encoding is excluded", async () => {
    const app = createApp({ enabled: true, distDir });
    const res = await request(app, "HEAD", "/styles.css", {
      "accept-encoding": "gzip, identity;q=0",
    });

    expect(res.status).toBe(406);
    expect(res.headers.vary).toBe("Accept-Encoding");
  });

  test("falls back to uncompressed asset when no encoding is accepted", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");

    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.headers.vary).toBe("Accept-Encoding");
    expect(res.body).toBe("console.log('uncompressed');");
  });

  test("does not catch /api/* paths", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/api/health");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"ok":true}');
  });

  test.each(["/mcp", "/mcp/test", "/_internal/mcp/agents"])("does not catch %s", async (route) => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", route);

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"mcp":true}');
  });

  test("returns 404 for /public/* paths", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/public/asset.txt");

    expect(res.status).toBe(404);
  });

  test("sets no-cache headers for index.html", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/");

    expect(res.headers["cache-control"]).toBe(
      "no-store, no-cache, must-revalidate, proxy-revalidate",
    );
  });

  test("sets immutable caching for hashed assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/_expo/static/js/web/index-abc123def4567890.js");

    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
  });

  test("sets no-cache for unhashed static assets", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "GET", "/styles.css");

    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  test.skipIf(process.platform !== "linux")(
    "closes the asset file when the client disconnects mid-transfer",
    async () => {
      const assetPath = path.join(distDir, "_expo", "large.js");
      const fileSize = 32 * 1024 * 1024;
      await mkdir(path.dirname(assetPath), { recursive: true });
      // Larger than the socket buffers, so the transfer cannot finish on its own.
      await writeFile(assetPath, Buffer.alloc(fileSize));
      const server = http.createServer(createApp({ enabled: true, distDir }));
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as { port: number };

      try {
        const completed = await fetch(`http://127.0.0.1:${port}/_expo/large.js`);
        expect(completed.status).toBe(200);
        expect((await completed.arrayBuffer()).byteLength).toBe(fileSize);
        await expect.poll(() => openDescriptors(assetPath), { timeout: 10_000 }).toEqual([]);

        for (let attempt = 0; attempt < 3; attempt++) {
          await cancelAfterFirstChunk(port, "/_expo/large.js", fileSize);
        }
        await expect.poll(() => openDescriptors(assetPath), { timeout: 10_000 }).toEqual([]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "does not open the asset file when the response is already closed",
    async () => {
      const assetPath = path.join(distDir, "_expo", "large.js");
      const fileSize = 32 * 1024 * 1024;
      await mkdir(path.dirname(assetPath), { recursive: true });
      await writeFile(assetPath, Buffer.alloc(fileSize));

      const requestArrived = Promise.withResolvers<void>();
      const middlewareDone = Promise.withResolvers<void>();
      const app = express();
      app.use(
        deferUntilResponseClosed("/_expo/large.js", requestArrived.resolve, middlewareDone.resolve),
      );
      app.use(createWebUiMiddleware({ enabled: true, distDir, label: "test-label", logger }));

      const server = http.createServer(app);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const { port } = server.address() as { port: number };

      let req: http.ClientRequest | undefined;
      try {
        req = http.get({
          hostname: "127.0.0.1",
          port,
          path: "/_expo/large.js",
          agent: false,
        });
        req.on("error", () => {});
        await requestArrived.promise;
        req.destroy();
        await middlewareDone.promise;

        // Exercise a full request after the closed-response handoff so any leaked
        // createReadStream() open has completed before checking /proc/self/fd.
        const followUp = await fetch(`http://127.0.0.1:${port}/styles.css`);
        expect(followUp.status).toBe(200);
        await expect.poll(() => openDescriptors(assetPath), { timeout: 10_000 }).toEqual([]);
      } finally {
        req?.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  test("only handles GET and HEAD requests", async () => {
    const app = createApp({ enabled: true, distDir });
    app.post("/", (_req, res) => res.json({ posted: true }));

    const res = await request(app, "POST", "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe('{"posted":true}');
  });

  test("responds to HEAD without a body", async () => {
    const app = createApp({ enabled: true, distDir });

    const res = await request(app, "HEAD", "/");

    expect(res.status).toBe(200);
    expect(res.body).toBe("");
  });
});
