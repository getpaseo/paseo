import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";

const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".otf": "font/otf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

interface CachedFile {
  body: Buffer;
  contentType: string;
}

export interface StaticWebServer {
  port: number;
  close(): Promise<void>;
}

function isStaticAssetRequest(pathname: string): boolean {
  return pathname.startsWith("/_expo/") || pathname.startsWith("/assets/");
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function resolveInsideRoot(rootDir: string, pathname: string): string | null {
  const relativePath = pathname.replace(/^\/+/, "");
  const resolved = path.resolve(rootDir, relativePath);
  if (resolved !== rootDir && !resolved.startsWith(`${rootDir}${path.sep}`)) {
    return null;
  }
  return resolved;
}

const RESERVED_LOCAL_PORTS = new Set([6767, 6768, 61680]);

export async function startStaticWebServer(distDir: string): Promise<StaticWebServer> {
  const rootDir = path.resolve(distDir);
  const indexPath = path.join(rootDir, "index.html");
  if (!existsSync(indexPath)) {
    throw new Error(`Static web export is missing index.html at ${indexPath}`);
  }

  const cache = new Map<string, CachedFile>();
  const readCached = (filePath: string): CachedFile => {
    let entry = cache.get(filePath);
    if (!entry) {
      entry = {
        body: readFileSync(filePath),
        contentType: contentTypeFor(filePath),
      };
      cache.set(filePath, entry);
    }
    return entry;
  };

  const server: Server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { "content-type": "text/plain; charset=utf-8" });
      response.end("Method Not Allowed");
      return;
    }

    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    } catch {
      response.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      response.end("Bad Request");
      return;
    }

    const candidate = pathname === "/" ? indexPath : resolveInsideRoot(rootDir, pathname);
    if (!candidate) {
      response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      response.end("Forbidden");
      return;
    }

    let targetPath: string | null = null;
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      targetPath = candidate;
    } else if (!isStaticAssetRequest(pathname)) {
      targetPath = indexPath;
    }

    if (!targetPath) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not Found");
      return;
    }

    const served = readCached(targetPath);
    response.writeHead(200, {
      "content-type": served.contentType,
      "content-length": String(served.body.byteLength),
    });
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    response.end(served.body);
  });

  let boundPort = 0;
  for (;;) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Static web server failed to bind an ephemeral port");
    }
    if (!RESERVED_LOCAL_PORTS.has(address.port)) {
      boundPort = address.port;
      break;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  return {
    port: boundPort,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}
