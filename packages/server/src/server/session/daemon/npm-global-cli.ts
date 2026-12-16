import { lstatSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import { z } from "zod";
import { execCommand } from "../../../utils/spawn.js";

export const PASEO_CLI_PACKAGE = "@getpaseo/cli";

const NPM_PROBE_TIMEOUT_MS = 10_000;
const NPM_INSTALL_TIMEOUT_MS = 300_000;
const NPM_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

const NpmGlobalListSchema = z
  .object({
    path: z.string().optional(),
    dependencies: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

const NpmGlobalCliPackageSchema = z
  .object({
    version: z.string(),
    path: z.string(),
  })
  .passthrough();

const CommandErrorSchema = z
  .object({
    code: z.union([z.number(), z.string()]).optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
  })
  .passthrough();

export interface CommandOptions {
  timeout?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface NpmGlobalPaseoInstall {
  version: string;
  packagePath: string;
  globalRootPath: string | null;
  isLinked: boolean;
}

export interface NpmGlobalPaseoCli {
  inspect(options?: NpmGlobalOptions): Promise<NpmGlobalPaseoInstall>;
  install(distTag: NpmDistTag, options?: NpmGlobalOptions): Promise<CommandResult>;
}

/** npm's `latest` dist-tag carries Stable releases and `nightly` carries Nightlies. */
export type NpmDistTag = "latest" | "nightly";

interface NpmGlobalOptions {
  prefix?: string;
  bunInstallDir?: string;
  bunGlobalRootPath?: string;
}

const BunGlobalCliPackageJsonSchema = z.object({
  name: z.string().optional(),
  version: z.string(),
});

export type CommandRunner = (
  command: string,
  args: string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

async function runExternalCommand(
  command: string,
  args: string[],
  options?: CommandOptions,
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execCommand(command, args, {
      timeout: options?.timeout,
      maxBuffer: options?.maxBuffer,
      ...(options?.env ? { env: options.env } : {}),
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const parsed = CommandErrorSchema.safeParse(error);
    if (!parsed.success) {
      return { exitCode: 1, stdout: "", stderr: getErrorMessage(error) };
    }

    return {
      exitCode: typeof parsed.data.code === "number" ? parsed.data.code : 1,
      stdout: parsed.data.stdout ?? "",
      stderr: parsed.data.stderr || getErrorMessage(error),
    };
  }
}

function parseNpmGlobalPaseoInstall(stdout: string): NpmGlobalPaseoInstall | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(stdout);
  } catch {
    return null;
  }

  const list = NpmGlobalListSchema.safeParse(parsedJson);
  if (!list.success) {
    return null;
  }

  const rawCliPackage = list.data.dependencies?.[PASEO_CLI_PACKAGE];
  const cliPackage = NpmGlobalCliPackageSchema.safeParse(rawCliPackage);
  if (!cliPackage.success) {
    return null;
  }

  return {
    version: cliPackage.data.version,
    packagePath: cliPackage.data.path,
    globalRootPath: list.data.path ?? null,
    // npm links an install by making its node_modules entry a symlink (a junction
    // on Windows), and `npm ls --json` reports no flag for it.
    isLinked: lstatSync(cliPackage.data.path).isSymbolicLink(),
  };
}

export class DefaultNpmGlobalPaseoCli implements NpmGlobalPaseoCli {
  constructor(private readonly runCommand: CommandRunner = runExternalCommand) {}

  async inspect(options: NpmGlobalOptions = {}): Promise<NpmGlobalPaseoInstall> {
    if (options.bunGlobalRootPath) {
      return inspectBunGlobalPaseoInstall(options.bunGlobalRootPath);
    }
    const prefixArgs = options.prefix ? ["--prefix", options.prefix] : [];
    const result = await this.runCommand(
      "npm",
      ["-g", "ls", PASEO_CLI_PACKAGE, "--json", "--depth=0", "--long", ...prefixArgs],
      {
        timeout: NPM_PROBE_TIMEOUT_MS,
        maxBuffer: NPM_MAX_BUFFER_BYTES,
      },
    );

    if (result.exitCode !== 0 && result.stdout.trim().length === 0) {
      throw new Error(result.stderr.trim() || "npm is not available on this host");
    }

    const install = parseNpmGlobalPaseoInstall(result.stdout);
    if (!install) {
      throw new Error(`${PASEO_CLI_PACKAGE} is not installed with npm -g on this host`);
    }
    return install;
  }

  install(distTag: NpmDistTag, options: NpmGlobalOptions = {}): Promise<CommandResult> {
    if (options.bunInstallDir) {
      const bunExecutable = typeof process.versions.bun === "string" ? process.execPath : "bun";
      return this.runCommand(bunExecutable, ["add", "-g", `${PASEO_CLI_PACKAGE}@${distTag}`], {
        timeout: NPM_INSTALL_TIMEOUT_MS,
        maxBuffer: NPM_MAX_BUFFER_BYTES,
        env: { ...process.env, BUN_INSTALL: options.bunInstallDir },
      });
    }
    const prefixArgs = options.prefix ? ["--prefix", options.prefix] : [];
    return this.runCommand(
      "npm",
      ["install", "-g", `${PASEO_CLI_PACKAGE}@${distTag}`, ...prefixArgs],
      {
        timeout: NPM_INSTALL_TIMEOUT_MS,
        maxBuffer: NPM_MAX_BUFFER_BYTES,
      },
    );
  }
}

async function inspectBunGlobalPaseoInstall(
  globalRootPath: string,
): Promise<NpmGlobalPaseoInstall> {
  const packagePath = path.join(globalRootPath, "node_modules", ...PASEO_CLI_PACKAGE.split("/"));
  try {
    const [stat, manifestRaw] = await Promise.all([
      lstat(packagePath),
      readFile(path.join(packagePath, "package.json"), "utf8"),
    ]);
    const manifest = BunGlobalCliPackageJsonSchema.parse(JSON.parse(manifestRaw));
    if (manifest.name && manifest.name !== PASEO_CLI_PACKAGE) {
      throw new Error(`Unexpected package at ${packagePath}: ${manifest.name}`);
    }
    return {
      version: manifest.version,
      packagePath,
      globalRootPath,
      isLinked: stat.isSymbolicLink(),
    };
  } catch (error) {
    throw new Error(`${PASEO_CLI_PACKAGE} is not installed with bun add -g at ${globalRootPath}`, {
      cause: error,
    });
  }
}

export const npmGlobalPaseoCli = new DefaultNpmGlobalPaseoCli();
