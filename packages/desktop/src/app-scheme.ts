import path from "node:path";
import { pathToFileURL } from "node:url";
import type { CustomScheme } from "electron";

export const APP_SCHEME = "paseo";

/**
 * Privileged custom scheme for Paseo's bundled renderer.
 *
 * Enabling `codeCache: true` (which requires `standard: true` in Electron) lets
 * Chromium persist compiled V8 bytecode under `<userData>/Code Cache/js`
 * instead of re-parsing the full renderer bundle on every launch.
 */
export const APP_PRIVILEGED_SCHEME: CustomScheme = {
  scheme: APP_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    codeCache: true,
  },
};

export interface AppProtocolHandlerOptions {
  appDistDir: string;
  fetchFile: (fileUrl: string) => Promise<Response> | Response;
}

/**
 * Serves `paseo://app/...` assets from `appDistDir` via `fetchFile` (`net.fetch`)
 * so Chromium receives real filesystem `Content-Type` and `Last-Modified` headers.
 */
export function createAppProtocolHandler({
  appDistDir,
  fetchFile,
}: AppProtocolHandlerOptions): (request: Pick<Request, "url">) => Promise<Response> | Response {
  const indexFileUrl = pathToFileURL(path.join(appDistDir, "index.html")).toString();

  return (request) => {
    const { hostname: requestHost, pathname, search, hash } = new URL(request.url);
    if (requestHost.toLowerCase() !== "app") {
      return new Response("Not found", { status: 404 });
    }
    const decodedPath = decodeURIComponent(pathname);

    // Chromium can occasionally request the exported entrypoint directly.
    // Canonicalize it back to the route URL so Expo Router sees `/`, not `/index.html`.
    if (decodedPath.endsWith("/index.html")) {
      const normalizedPath = decodedPath.slice(0, -"/index.html".length) || "/";
      return Response.redirect(`${APP_SCHEME}://app${normalizedPath}${search}${hash}`, 307);
    }

    const filePath = path.join(appDistDir, decodedPath);
    const relativePath = path.relative(appDistDir, filePath);

    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
      return new Response("Not found", { status: 404 });
    }

    // SPA fallback: serve index.html for routes without a file extension
    if (!relativePath || !path.extname(relativePath)) {
      return fetchFile(indexFileUrl);
    }

    return fetchFile(pathToFileURL(filePath).toString());
  };
}
