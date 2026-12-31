import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCloudflareKvStore,
  syncContributors,
} from "../packages/website/src/contributors-sync.ts";

const DEFAULT_OWNER = "getpaseo";
const DEFAULT_REPO = "paseo";
const WEBSITE_WRANGLER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../packages/website/wrangler.toml",
);

interface CliArgs {
  owner: string;
  repo: string;
  forceFull: boolean;
  dryRun: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let owner = DEFAULT_OWNER;
  let repo = DEFAULT_REPO;
  let forceFull = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--full") {
      forceFull = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--owner") {
      owner = argv[++i] ?? "";
    } else if (arg === "--repo") {
      repo = argv[++i] ?? "";
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!owner || !repo) {
    throw new Error("Both --owner and --repo must be non-empty");
  }

  return { owner, repo, forceFull, dryRun };
}

function parseWranglerKvIds(toml: string): { accountId: string; namespaceId: string } {
  const accountMatch = toml.match(/^\s*account_id\s*=\s*"([^"]+)"/m);
  const kvMatch = toml.match(
    /\[\[kv_namespaces\]\][\s\S]*?binding\s*=\s*"WEBSITE_CACHE"[\s\S]*?id\s*=\s*"([^"]+)"/m,
  );
  if (!accountMatch?.[1] || !kvMatch?.[1]) {
    throw new Error(
      `Could not read account_id and WEBSITE_CACHE KV id from ${WEBSITE_WRANGLER_PATH}`,
    );
  }
  return {
    accountId: accountMatch[1],
    namespaceId: kvMatch[1],
  };
}

function resolveKvIds(): { accountId: string; namespaceId: string } {
  const envAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const envNamespaceId = process.env.CLOUDFLARE_KV_NAMESPACE_ID?.trim();
  if (envAccountId && envNamespaceId) {
    return { accountId: envAccountId, namespaceId: envNamespaceId };
  }
  const parsed = parseWranglerKvIds(readFileSync(WEBSITE_WRANGLER_PATH, "utf8"));
  return {
    accountId: envAccountId || parsed.accountId,
    namespaceId: envNamespaceId || parsed.namespaceId,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const githubToken = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  if (!githubToken) {
    throw new Error("GITHUB_TOKEN (or GH_TOKEN) is required");
  }

  const cloudflareToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!args.dryRun && !cloudflareToken) {
    throw new Error("CLOUDFLARE_API_TOKEN is required unless --dry-run is set");
  }

  const store = cloudflareToken
    ? createCloudflareKvStore({
        ...resolveKvIds(),
        apiToken: cloudflareToken,
      })
    : null;

  const result = await syncContributors({
    owner: args.owner,
    repo: args.repo,
    githubToken,
    store,
    forceFull: args.forceFull,
    dryRun: args.dryRun,
  });

  const top10 = result.entries
    .slice(0, 10)
    .map((entry, index) => `${index + 1}. @${entry.login} (${entry.commits})`)
    .join(", ");

  console.log(
    [
      `Synced ${args.owner}/${args.repo} contributors:`,
      `mode=${result.mode}`,
      `head=${result.headOid.slice(0, 12)}`,
      `pages=${result.pagesFetched}`,
      `commits=${result.commitsScanned}`,
      `total=${result.contributors.total}`,
      `shown=${result.contributors.shown.length}`,
      `wroteKv=${result.wroteKv}`,
    ].join(" "),
  );
  console.log(`Top 10: ${top10}`);
}

await main();
