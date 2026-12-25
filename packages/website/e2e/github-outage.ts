import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// Wrangler's own Miniflare, so this runs on the runtime that previews and deploys the site.
const require = createRequire(import.meta.url);
const { Miniflare } = createRequire(require.resolve("wrangler/package.json"))(
  "miniflare",
) as typeof import("miniflare");

const build = path.resolve(import.meta.dirname, "../dist");

/**
 * Runs the built site with an empty cache while GitHub refuses every request, as a rate-limited
 * runner or a fresh deploy sees it. The shared preview server cannot: its cache is seeded.
 */
export async function startWebsiteDuringGitHubOutage() {
  const config = JSON.parse(readFileSync(path.join(build, "server/wrangler.json"), "utf8"));
  const website = new Miniflare({
    modules: true,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    scriptPath: path.join(build, "server/index.js"),
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    kvNamespaces: ["WEBSITE_CACHE"],
    assets: {
      directory: path.join(build, "client"),
      routerConfig: { has_user_worker: true },
    },
    outboundService: () => new Response("API rate limit exceeded", { status: 403 }),
  });
  const url = await website.ready;
  return { origin: url.origin, stop: () => website.dispose() };
}
