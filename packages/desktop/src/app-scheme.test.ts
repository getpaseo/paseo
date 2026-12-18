import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_PRIVILEGED_SCHEME, APP_SCHEME, createAppProtocolHandler } from "./app-scheme.js";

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
});
