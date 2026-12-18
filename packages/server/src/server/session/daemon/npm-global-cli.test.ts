import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DefaultNpmGlobalPaseoCli } from "./npm-global-cli.js";

interface CommandCall {
  command: string;
  args: string[];
  timeout?: number;
  maxBuffer?: number;
}

const globalRoot = path.join(path.sep, "global", "lib");

interface GlobalInstall {
  root: string;
  packagePath: string;
  // npm 7+ `ls --json --long` marks neither kind of install with a link flag.
  npmLsJson: string;
}

describe("DefaultNpmGlobalPaseoCli", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createGlobalInstall(options: { linked: boolean }): GlobalInstall {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-npm-global-"));
    tempDirs.push(dir);
    const root = path.join(dir, "prefix", "lib");
    const packagePath = path.join(root, "node_modules", "@getpaseo", "cli");
    const checkoutCli = path.join(dir, "checkout", "packages", "cli");
    if (options.linked) {
      mkdirSync(checkoutCli, { recursive: true });
      mkdirSync(path.dirname(packagePath), { recursive: true });
      symlinkSync(checkoutCli, packagePath, "junction");
    } else {
      mkdirSync(packagePath, { recursive: true });
    }
    const npmLsJson = JSON.stringify({
      name: "lib",
      path: root,
      dependencies: {
        "@getpaseo/cli": {
          version: "0.1.15",
          resolved: options.linked
            ? `file:${path.relative(root, checkoutCli)}`
            : "https://registry.npmjs.org/@getpaseo/cli/-/cli-0.1.15.tgz",
          path: packagePath,
        },
      },
    });
    return { root, packagePath, npmLsJson };
  }

  test("reports a global install linked to a local checkout as linked", async () => {
    const install = createGlobalInstall({ linked: true });
    const cli = new DefaultNpmGlobalPaseoCli(async () => ({
      exitCode: 0,
      stdout: install.npmLsJson,
      stderr: "",
    }));

    await expect(cli.inspect()).resolves.toMatchObject({ isLinked: true });
  });

  test("inspects the npm global cli install with npm -g ls", async () => {
    const install = createGlobalInstall({ linked: false });
    const calls: CommandCall[] = [];
    const cli = new DefaultNpmGlobalPaseoCli(async (command, args, options) => {
      calls.push({
        command,
        args,
        timeout: options?.timeout,
        maxBuffer: options?.maxBuffer,
      });
      return { exitCode: 0, stdout: install.npmLsJson, stderr: "" };
    });

    await expect(cli.inspect()).resolves.toEqual({
      version: "0.1.15",
      packagePath: install.packagePath,
      globalRootPath: install.root,
      isLinked: false,
    });
    expect(calls).toEqual([
      {
        command: "npm",
        args: ["-g", "ls", "@getpaseo/cli", "--json", "--depth=0", "--long"],
        timeout: 30_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    ]);
  });

  async function inspectProbeTimeouts(): Promise<Array<number | undefined>> {
    const install = createGlobalInstall({ linked: false });
    const timeouts: Array<number | undefined> = [];
    const cli = new DefaultNpmGlobalPaseoCli(async (_command, _args, options) => {
      timeouts.push(options?.timeout);
      return { exitCode: 0, stdout: install.npmLsJson, stderr: "" };
    });
    await cli.inspect();
    return timeouts;
  }

  test("uses PASEO_SELF_UPDATE_PROBE_TIMEOUT_MS as the npm -g ls timeout", async () => {
    vi.stubEnv("PASEO_SELF_UPDATE_PROBE_TIMEOUT_MS", "120000");

    await expect(inspectProbeTimeouts()).resolves.toEqual([120_000]);
  });

  test.each(["", "abc", "0", "-1", "1.5", "2147483648"])(
    "ignores PASEO_SELF_UPDATE_PROBE_TIMEOUT_MS=%j and uses the default",
    async (value) => {
      vi.stubEnv("PASEO_SELF_UPDATE_PROBE_TIMEOUT_MS", value);

      await expect(inspectProbeTimeouts()).resolves.toEqual([30_000]);
    },
  );

  test("runs the global install command for the latest cli", async () => {
    const calls: CommandCall[] = [];
    const cli = new DefaultNpmGlobalPaseoCli(async (command, args, options) => {
      calls.push({
        command,
        args,
        timeout: options?.timeout,
        maxBuffer: options?.maxBuffer,
      });
      return { exitCode: 0, stdout: "changed 42 packages", stderr: "" };
    });

    await expect(cli.install("latest")).resolves.toEqual({
      exitCode: 0,
      stdout: "changed 42 packages",
      stderr: "",
    });
    expect(calls).toEqual([
      {
        command: "npm",
        args: ["install", "-g", "@getpaseo/cli@latest"],
        timeout: 300_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    ]);
  });

  test("reports missing npm when npm exits without JSON", async () => {
    const cli = new DefaultNpmGlobalPaseoCli(async () => ({
      exitCode: 127,
      stdout: "",
      stderr: "npm: command not found",
    }));

    await expect(cli.inspect()).rejects.toThrow("npm: command not found");
  });

  test("reports missing global cli when npm output has no cli dependency", async () => {
    const cli = new DefaultNpmGlobalPaseoCli(async () => ({
      exitCode: 1,
      stdout: JSON.stringify({ name: "lib", path: globalRoot, dependencies: {} }),
      stderr: "missing",
    }));

    await expect(cli.inspect()).rejects.toThrow(
      "@getpaseo/cli is not installed with npm -g on this host",
    );
  });
});
