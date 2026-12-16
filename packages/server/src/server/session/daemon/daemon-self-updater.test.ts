import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  DaemonSelfUpdateInProgressError,
  DaemonSelfUpdater,
  type DaemonSelfUpdateRuntime,
  type DaemonSelfUpdatePhase,
} from "./daemon-self-updater.js";
import {
  DefaultNpmGlobalPaseoCli,
  type CommandResult,
  type NpmGlobalPaseoInstall,
} from "./npm-global-cli.js";

interface TestLogger {
  errors: Array<{ obj: object; msg?: string }>;
  warnings: Array<{ obj: object; msg?: string }>;
  error(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

type Inspection = NpmGlobalPaseoInstall | Error;
type RuntimeCall = "inspect" | "install";

const globalRoot = "/global/lib";
const globalNodeModules = `${globalRoot}/node_modules`;
const cliPackagePath = `${globalNodeModules}/@getpaseo/cli`;
const npmServerPackageRoot = `${cliPackagePath}/node_modules/@getpaseo/server`;
const sourceServerPackageRoot = "/repo/packages/server";

function npmGlobalPaseoInstall(
  version: string,
  options?: { linked?: boolean },
): NpmGlobalPaseoInstall {
  return {
    version,
    packagePath: cliPackagePath,
    globalRootPath: globalRoot,
    isLinked: options?.linked === true,
  };
}

function createLogger(): TestLogger {
  return {
    errors: [],
    warnings: [],
    error(obj, msg) {
      this.errors.push({ obj, msg });
    },
    warn(obj, msg) {
      this.warnings.push({ obj, msg });
    },
  };
}

function createRuntime(input: {
  inspections: Inspection[];
  currentServerPackageRoot?: string | null;
  installResult?: CommandResult;
  calls?: RuntimeCall[];
}): DaemonSelfUpdateRuntime {
  const calls = input.calls ?? [];
  return {
    npm: {
      async inspect() {
        calls.push("inspect");
        const inspection = input.inspections.shift();
        if (!inspection) {
          throw new Error("Unexpected npm global install inspection");
        }
        if (inspection instanceof Error) {
          throw inspection;
        }
        return inspection;
      },
      async install() {
        calls.push("install");
        return input.installResult ?? { exitCode: 0, stdout: "changed 42 packages", stderr: "" };
      },
    },
    installOrigin: {
      resolveCurrentServerPackageRoot() {
        return input.currentServerPackageRoot ?? npmServerPackageRoot;
      },
    },
  };
}

async function runUpdate(input: {
  runtime: DaemonSelfUpdateRuntime;
  daemonVersion?: string | null;
  desktopManaged?: boolean;
  phases?: DaemonSelfUpdatePhase[];
}) {
  const logger = createLogger();
  const updater = new DaemonSelfUpdater(input.runtime);
  const phases = input.phases ?? [];
  const result = await updater.update({
    daemonVersion: input.daemonVersion ?? "0.1.15",
    desktopManaged: input.desktopManaged ?? false,
    onProgress: (phase) => phases.push(phase),
    logger,
  });
  return { result, logger, phases };
}

describe("DaemonSelfUpdater", () => {
  test("probes and updates the running install's prefix when npm defaults elsewhere", async () => {
    const prefix = mkdtempSync(path.join(tmpdir(), "custom npm prefix "));
    onTestFinished(() => rmSync(prefix, { recursive: true, force: true }));
    const root = process.platform === "win32" ? prefix : path.join(prefix, "lib");
    const packagePath = path.join(root, "node_modules", "@getpaseo", "cli");
    mkdirSync(packagePath, { recursive: true });
    const commands: string[][] = [];
    let version = "0.1.15";
    const npm = new DefaultNpmGlobalPaseoCli(async (_command, args) => {
      commands.push(args);
      if (args[args.indexOf("--prefix") + 1] !== prefix) {
        return { exitCode: 1, stdout: "{}", stderr: "No CLI in npm's default prefix" };
      }
      if (args.includes("install")) version = "0.1.96";
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          path: root,
          dependencies: { "@getpaseo/cli": { version, path: packagePath } },
        }),
      };
    });
    const { result } = await runUpdate({
      runtime: {
        npm,
        installOrigin: {
          resolveCurrentServerPackageRoot: () =>
            path.join(packagePath, "node_modules", "@getpaseo", "server"),
        },
      },
    });
    expect(result).toEqual({ success: true, error: null, newVersion: "0.1.96" });
    expect(commands).toHaveLength(3);
    expect(commands.map((args) => args.slice(-2))).toEqual([
      ["--prefix", prefix],
      ["--prefix", prefix],
      ["--prefix", prefix],
    ]);
  });

  test("keeps a Nightly install on npm's nightly dist-tag and a Stable one on latest", async () => {
    const prefix = mkdtempSync(path.join(tmpdir(), "paseo-npm-prefix-"));
    onTestFinished(() => rmSync(prefix, { recursive: true, force: true }));
    const root = process.platform === "win32" ? prefix : path.join(prefix, "lib");
    const packagePath = path.join(root, "node_modules", "@getpaseo", "cli");
    mkdirSync(packagePath, { recursive: true });
    const installs: string[] = [];
    for (const version of ["0.21.4-nightly.20261214.1", "0.21.3"]) {
      const npm = new DefaultNpmGlobalPaseoCli(async (_command, args) => {
        if (args.includes("install")) {
          installs.push(args[2]);
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            path: root,
            dependencies: { "@getpaseo/cli": { version, path: packagePath } },
          }),
        };
      });
      const { result } = await runUpdate({
        runtime: {
          npm,
          installOrigin: {
            resolveCurrentServerPackageRoot: () =>
              path.join(packagePath, "node_modules", "@getpaseo", "server"),
          },
        },
        daemonVersion: version,
      });
      expect(result).toMatchObject({ success: true, error: null });
    }
    expect(installs).toEqual(["@getpaseo/cli@nightly", "@getpaseo/cli@latest"]);
  });

  test("refuses a Desktop-managed daemon without touching npm", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({ calls, inspections: [] });

    const { result, phases } = await runUpdate({ runtime, desktopManaged: true });

    expect(result).toEqual({
      success: false,
      error: "This daemon is managed by Paseo Desktop. Update Paseo Desktop on the host.",
      newVersion: null,
    });
    expect(phases).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("updates a daemon that is running from the npm global cli install", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [npmGlobalPaseoInstall("0.1.15"), npmGlobalPaseoInstall("0.1.96")],
    });

    const { result, phases } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: true,
      error: null,
      newVersion: "0.1.96",
    });
    expect(phases).toEqual(["starting", "downloading", "installing", "complete"]);
    expect(calls).toEqual(["inspect", "install", "inspect"]);
  });

  test("does not run install when npm global cli is missing", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [new Error("@getpaseo/cli is not installed with npm -g on this host")],
    });

    const { result, phases } = await runUpdate({ runtime });

    expect(result.success).toBe(false);
    expect(result.error).toBe("@getpaseo/cli is not installed with npm -g on this host");
    expect(phases).toEqual(["starting"]);
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update a daemon whose version does not match the npm global cli", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [npmGlobalPaseoInstall("0.1.15")],
    });

    const { result } = await runUpdate({ runtime, daemonVersion: "0.1.96" });

    expect(result).toEqual({
      success: false,
      error:
        "This daemon is not running from the npm global @getpaseo/cli install (global npm has 0.1.15, daemon is 0.1.96).",
      newVersion: null,
    });
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update a daemon running outside the npm global package tree", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      currentServerPackageRoot: sourceServerPackageRoot,
      inspections: [npmGlobalPaseoInstall("0.1.15")],
    });

    const { result } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: false,
      error: "This daemon is not running from the npm global @getpaseo/cli install.",
      newVersion: null,
    });
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update linked global installs", async () => {
    const runtime = createRuntime({
      inspections: [npmGlobalPaseoInstall("0.1.15", { linked: true })],
    });

    const { result } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: false,
      error:
        "The global @getpaseo/cli install is linked; self-update only supports normal npm global installs.",
      newVersion: null,
    });
  });

  test("rejects concurrent update requests", async () => {
    const calls: RuntimeCall[] = [];
    let resolveInstall: ((result: CommandResult) => void) | null = null;
    let installStartedResolve: (() => void) | null = null;
    const installStarted = new Promise<void>((resolve) => {
      installStartedResolve = resolve;
    });
    const runtime: DaemonSelfUpdateRuntime = {
      npm: {
        async inspect() {
          calls.push("inspect");
          return npmGlobalPaseoInstall("0.1.15");
        },
        async install() {
          calls.push("install");
          installStartedResolve?.();
          return new Promise<CommandResult>((resolve) => {
            resolveInstall = resolve;
          });
        },
      },
      installOrigin: {
        resolveCurrentServerPackageRoot() {
          return npmServerPackageRoot;
        },
      },
    };
    const logger = createLogger();
    const updater = new DaemonSelfUpdater(runtime);

    const firstUpdate = updater.update({
      daemonVersion: "0.1.15",
      desktopManaged: false,
      onProgress: () => {},
      logger,
    });
    await installStarted;

    await expect(
      updater.update({
        daemonVersion: "0.1.15",
        desktopManaged: false,
        onProgress: () => {},
        logger,
      }),
    ).rejects.toBeInstanceOf(DaemonSelfUpdateInProgressError);

    resolveInstall?.({ exitCode: 0, stdout: "updated", stderr: "" });
    await expect(firstUpdate).resolves.toMatchObject({ success: true });
    expect(calls).toEqual(["inspect", "install", "inspect"]);
  });

  test("probes and updates a Bun global install using BUN_INSTALL without npm", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-bun-self-update-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const bunInstallDir = path.join(dir, ".bun");
    const bunGlobalRoot = path.join(bunInstallDir, "install", "global");
    const bunCliPackagePath = path.join(bunGlobalRoot, "node_modules", "@getpaseo", "cli");
    const bunServerPackagePath = path.join(bunGlobalRoot, "node_modules", "@getpaseo", "server");
    mkdirSync(bunCliPackagePath, { recursive: true });
    mkdirSync(bunServerPackagePath, { recursive: true });
    const writeCliVersion = (version: string) => {
      writeFileSync(
        path.join(bunCliPackagePath, "package.json"),
        JSON.stringify({ name: "@getpaseo/cli", version }),
      );
    };
    writeCliVersion("0.21.3");

    const invocations: Array<{ command: string; args: string[]; bunInstall?: string }> = [];
    const npm = new DefaultNpmGlobalPaseoCli(async (command, args, options) => {
      invocations.push({ command, args, bunInstall: options?.env?.BUN_INSTALL });
      writeCliVersion("0.22.0");
      return { exitCode: 0, stdout: "updated", stderr: "" };
    });

    const { result } = await runUpdate({
      daemonVersion: "0.21.3",
      runtime: {
        npm,
        installOrigin: {
          resolveCurrentServerPackageRoot: () => bunServerPackagePath,
        },
      },
    });

    expect(result).toEqual({ success: true, error: null, newVersion: "0.22.0" });
    expect(invocations).toEqual([
      {
        command: typeof process.versions.bun === "string" ? process.execPath : "bun",
        args: ["add", "-g", "@getpaseo/cli@latest"],
        bunInstall: bunInstallDir,
      },
    ]);
  });
});
