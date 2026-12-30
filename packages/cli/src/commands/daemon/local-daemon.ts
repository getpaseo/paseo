import { Command, Option } from "commander";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemonInstance, resolvePaseoHome } from "@getpaseo/server/daemon-control";
import { sourceLoaderExecArgv } from "@getpaseo/server/source-loader";
const require = createRequire(import.meta.url);

function resolvePackageRootFromDir(startDir: string, packageName: string): string | null {
  let currentDir = startDir;
  while (true) {
    const packageJsonPath = path.join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as { name?: string };
        if (packageJson.name === packageName) {
          return currentDir;
        }
      } catch {
        // Keep walking upward if an intermediate package.json is unreadable.
      }
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}

function resolveDaemonRunnerEntry(): string {
  const serverExportPath = require.resolve("@getpaseo/server");
  const serverRoot = resolvePackageRootFromDir(path.dirname(serverExportPath), "@getpaseo/server");
  if (!serverRoot) {
    throw new Error("Unable to resolve @getpaseo/server package root for daemon runner");
  }

  const distRunner = path.join(serverRoot, "dist", "scripts", "supervisor-entrypoint.js");
  if (existsSync(distRunner)) {
    return distRunner;
  }
  return path.join(serverRoot, "scripts", "supervisor-entrypoint.ts");
}

function paseoCliShimNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["paseo.cmd", "paseo.exe", "paseo"] : ["paseo"];
}

function resolvePaseoCliShimInDir(binDir: string, platform: NodeJS.Platform): string | null {
  for (const name of paseoCliShimNames(platform)) {
    const candidate = path.join(binDir, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function findNpmBinShim(startPath: string, platform: NodeJS.Platform): string | null {
  let current = startPath;
  while (true) {
    const candidate = resolvePaseoCliShimInDir(
      path.join(current, "node_modules", ".bin"),
      platform,
    );
    if (candidate) {
      return candidate;
    }

    // Global npm installs on Windows place paseo.cmd beside node_modules/ rather than in .bin/.
    if (platform === "win32" && path.basename(current) === "node_modules") {
      const globalShim = resolvePaseoCliShimInDir(path.dirname(current), platform);
      if (globalShim) {
        return globalShim;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function tryRealpath(filePath: string): string | null {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

export function resolveCliExecutablePath(options?: {
  env?: NodeJS.ProcessEnv;
  argv1?: string;
  moduleDir?: string;
  platform?: NodeJS.Platform;
}): string | null {
  const env = options?.env ?? process.env;
  const configuredCli = env.PASEO_CLI?.trim();
  if (configuredCli) {
    return path.resolve(configuredCli);
  }

  const platform = options?.platform ?? process.platform;
  const moduleDir = options?.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const cliPackageRoot = resolvePackageRootFromDir(moduleDir, "@getpaseo/cli");
  if (!cliPackageRoot) {
    return null;
  }

  const cliEntrypoint = path
    .join(cliPackageRoot, "bin", "paseo")
    .replace(/\.asar(?=[/\\]|$)/, ".asar.unpacked");

  const shim = findNpmBinShim(path.dirname(cliEntrypoint), platform);
  if (shim) {
    return shim;
  }

  // Preserve an invoked global bin symlink (e.g. /usr/local/bin/paseo) when it targets this
  // installation's bin/paseo entrypoint.
  const argv1 = options?.argv1 ?? process.argv[1];
  if (argv1) {
    const resolvedArgv1 = path.resolve(argv1);
    if (
      paseoCliShimNames(platform).includes(path.basename(resolvedArgv1)) &&
      existsSync(resolvedArgv1)
    ) {
      const argvReal = tryRealpath(resolvedArgv1);
      const entryReal = tryRealpath(cliEntrypoint);
      if (argvReal && entryReal && argvReal === entryReal) {
        return resolvedArgv1;
      }
    }
  }

  return existsSync(cliEntrypoint) ? cliEntrypoint : null;
}

export async function launchLocalDaemon(options: {
  home: string;
  timeoutMs?: number;
  foreground?: boolean;
}) {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const entry = resolveDaemonRunnerEntry();
    const cliExecutable = resolveCliExecutablePath();
    const daemonEnv: NodeJS.ProcessEnv =
      !process.env.PASEO_CLI?.trim() && cliExecutable
        ? { ...process.env, PASEO_CLI: cliExecutable }
        : process.env;
    return await startDaemonInstance({
      home: resolvePaseoHome({ PASEO_HOME: options.home }),
      command: process.execPath,
      args: [...sourceLoaderExecArgv(entry), entry],
      env: daemonEnv,
      mode: options.foreground ? "deployment" : "managed",
      foreground: options.foreground,
      timeoutMs: options.timeoutMs,
      signal: abort.signal,
      onReady: options.foreground
        ? (instance) =>
            process.stdout.write(`Listening on ${instance.listen} (PID ${instance.pid})\n`)
        : undefined,
    });
  } finally {
    process.removeListener("SIGINT", cancel);
    process.removeListener("SIGTERM", cancel);
  }
}

export function parseTimeoutMs(raw: unknown, fallback = 600_000): number {
  if (raw === undefined) return fallback;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw { code: "INVALID_TIMEOUT", message: "Timeout must be a positive number of seconds." };
  return Math.ceil(seconds * 1000);
}

const REMOVED_LAUNCH_FLAGS: Record<string, string> = {
  "--port <port>": "daemon.listen",
  "--listen <listen>": "daemon.listen",
  "--relay": "daemon.relay.enabled",
  "--no-relay": "daemon.relay.enabled",
  "--relay-use-tls": "daemon.relay.useTls",
  "--no-mcp": "daemon.mcp.enabled",
  "--no-inject-mcp": "daemon.mcp.injectIntoAgents",
  "--web-ui": "features.webUi.enabled",
  "--no-web-ui": "features.webUi.enabled",
  "--hostnames <hosts>": "daemon.hostnames",
  "--allowed-hosts <hosts>": "daemon.hostnames",
  "--foreground": "",
};

export function rejectRemovedLaunchFlags(command: Command): Command {
  for (const flag of Object.keys(REMOVED_LAUNCH_FLAGS))
    command.addOption(new Option(flag).hideHelp());
  command.hook("preAction", () => {
    for (const [flag, configPath] of Object.entries(REMOVED_LAUNCH_FLAGS)) {
      const name = new Option(flag).attributeName();
      if (command.getOptionValueSource(name) !== "cli") continue;
      throw {
        code: "REMOVED_LAUNCH_OPTION",
        message: `${flag.split(" ")[0]} was removed. ${configPath ? `Use paseo daemon config set ${configPath} <value> --home <path>, then start or restart.` : "Use paseo daemon run --home <path> for foreground deployment."} Deployment environment overrides belong to paseo daemon run.`,
      };
    }
  });
  return command;
}
