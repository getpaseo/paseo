import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const DEFAULT_DEV_PORT = "6768";
export const DEFAULT_DEV_LISTEN = `127.0.0.1:${DEFAULT_DEV_PORT}`;

export function gitOutput(args, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

export function addRepoBinsToPath() {
  process.env.PATH = `${join(repoRoot, "node_modules", ".bin")}${delimiter}${process.env.PATH}`;
}

export function resolveDevRoot(env) {
  return env.PASEO_DEV_ROOT || gitOutput(["rev-parse", "--show-toplevel"]) || process.cwd();
}

// Without PASEO_HOME, dev state is scoped to the checkout. Only a home these scripts manage or
// seed gets its config rewritten: rewriting a caller's home would repoint a real daemon.
export async function configureDevHome(env = process.env) {
  // A blank value counts as unset, as it does in the daemon's home resolver.
  if (!env.PASEO_HOME?.trim()) {
    env.PASEO_HOME = join(resolveDevRoot(env), ".dev", "paseo-home");
    env.PASEO_DEV_MANAGED_HOME = "1";
  }
  if (env.PASEO_DEV_SEED_HOME) {
    // Seeding loads node:sqlite, which prints an experimental warning; only a seeded start needs it.
    const { seedPaseoHome } = await import("./seed-dev-home.mjs");
    seedPaseoHome(env.PASEO_DEV_SEED_HOME, env.PASEO_HOME);
  }
  mkdirSync(env.PASEO_HOME, { recursive: true });
  if (env.PASEO_DEV_MANAGED_HOME === "1" || env.PASEO_DEV_SEED_HOME) writeDevDaemonConfig(env);
}

function writeDevDaemonConfig(env) {
  if (!env.PASEO_LISTEN) return;
  const path = join(env.PASEO_HOME, "config.json");
  const config = readJson(path);
  config.version = config.version || 1;
  config.daemon = config.daemon || {};
  config.daemon.listen = env.PASEO_LISTEN;
  config.daemon.cors = config.daemon.cors || {};
  config.daemon.cors.allowedOrigins = ["*"];
  writeFileSync(path, JSON.stringify(config, null, 2));
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

// The variables the paseo.json `daemon`, `app` and `desktop` services start with. Paseo types a
// service command into the platform's default shell, so they are set here instead of in it.
export function workspaceServiceEnv(service, env, cwd) {
  const root = env.PASEO_WORKTREE_PATH || cwd;
  const home = {
    PASEO_DEV_MANAGED_HOME: "1",
    PASEO_DEV_ROOT: root,
    PASEO_HOME: join(root, ".dev", "paseo-home"),
  };
  if (service === "daemon") {
    return {
      ...home,
      PASEO_SKIP_DEV_SERVER_BUILD: "1",
      PASEO_LISTEN: `0.0.0.0:${env.PASEO_PORT || DEFAULT_DEV_PORT}`,
    };
  }
  const daemonPort = env.PASEO_SERVICE_DAEMON_PORT || DEFAULT_DEV_PORT;
  return {
    ...home,
    PASEO_LISTEN: `0.0.0.0:${daemonPort}`,
    PASEO_DEV_DAEMON_ENDPOINT: `localhost:${daemonPort}`,
    EXPO_PORT: env.PASEO_PORT || "",
  };
}

export function resolveDevDaemonEndpoint(env) {
  if (env.PASEO_DEV_DAEMON_ENDPOINT) return env.PASEO_DEV_DAEMON_ENDPOINT;
  const listen = env.PASEO_LISTEN || DEFAULT_DEV_LISTEN;
  return listen.replace(/^(?:0\.0\.0\.0|127\.0\.0\.1):/, "localhost:");
}

export function printBanner(title, rows) {
  const rule = "══════════════════════════════════════════════════════";
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  const lines = rows.map(([label, value]) => `  ${`${label}:`.padEnd(width)}${value}`);
  console.log([rule, `  ${title}`, rule, ...lines, rule].join("\n"));
}
