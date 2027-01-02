import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createTempDirSync } from "../../../test-utils/temp-dir.js";
import { TerminalWorkerRuntimeError } from "../../terminal-worker-runtime.js";
import { resolveNodePtyRuntimePackage } from "./index.js";

function writeNodePtyFixture(options: {
  root: string;
  includePrebuild?: boolean;
  includeBuildRelease?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
}): string {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  mkdirSync(path.join(options.root, "lib"), { recursive: true });
  writeFileSync(path.join(options.root, "package.json"), '{"name":"node-pty","version":"1.2.3"}\n');
  writeFileSync(path.join(options.root, "lib", "index.js"), "module.exports = {};\n");
  if (options.includePrebuild) {
    const prebuildDir = path.join(options.root, "prebuilds", `${platform}-${arch}`);
    mkdirSync(prebuildDir, { recursive: true });
    writeFileSync(path.join(prebuildDir, "pty.node"), "native");
  }
  if (options.includeBuildRelease) {
    const releaseDir = path.join(options.root, "build", "Release");
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(path.join(releaseDir, "pty.node"), "native");
  }
  return options.root;
}

describe("terminal/pty/runtime-package", () => {
  it("resolves the installed node-pty package with its manifest, lib, and native directory", () => {
    const pkg = resolveNodePtyRuntimePackage();

    expect(pkg.name).toBe("node-pty");
    expect(existsSync(path.join(pkg.directory, "package.json"))).toBe(true);
    expect(pkg.paths.slice(0, 2)).toEqual(["package.json", "lib"]);
    expect(pkg.paths.length).toBeGreaterThanOrEqual(3);
    for (const relative of pkg.paths) {
      expect(existsSync(path.join(pkg.directory, relative))).toBe(true);
    }
  });

  it("picks only the native folders that exist for the requested platform and arch", () => {
    const prebuildOnlyDir = writeNodePtyFixture({
      root: createTempDirSync("pty-runtime-pkg-prebuild-"),
      includePrebuild: true,
      platform: "darwin",
      arch: "arm64",
    });
    expect(
      resolveNodePtyRuntimePackage({
        directory: prebuildOnlyDir,
        platform: "darwin",
        arch: "arm64",
      }),
    ).toEqual({
      name: "node-pty",
      directory: prebuildOnlyDir,
      paths: ["package.json", "lib", path.join("prebuilds", "darwin-arm64")],
    });

    const releaseOnlyDir = writeNodePtyFixture({
      root: createTempDirSync("pty-runtime-pkg-release-"),
      includeBuildRelease: true,
      platform: "linux",
      arch: "x64",
    });
    expect(
      resolveNodePtyRuntimePackage({
        directory: releaseOnlyDir,
        platform: "linux",
        arch: "x64",
      }),
    ).toEqual({
      name: "node-pty",
      directory: releaseOnlyDir,
      paths: ["package.json", "lib", path.join("build", "Release")],
    });

    const bothDir = writeNodePtyFixture({
      root: createTempDirSync("pty-runtime-pkg-both-"),
      includePrebuild: true,
      includeBuildRelease: true,
      platform: "win32",
      arch: "x64",
    });
    expect(
      resolveNodePtyRuntimePackage({
        directory: bothDir,
        platform: "win32",
        arch: "x64",
      }),
    ).toEqual({
      name: "node-pty",
      directory: bothDir,
      paths: [
        "package.json",
        "lib",
        path.join("build", "Release"),
        path.join("prebuilds", "win32-x64"),
      ],
    });
  });

  it("throws TerminalWorkerRuntimeError when no native build exists for the target platform", () => {
    const dir = writeNodePtyFixture({
      root: createTempDirSync("pty-runtime-pkg-missing-native-"),
      includePrebuild: false,
      includeBuildRelease: false,
    });
    // A prebuild for a different platform must not satisfy the check.
    mkdirSync(path.join(dir, "prebuilds", "other-arch"), { recursive: true });

    expect(() =>
      resolveNodePtyRuntimePackage({
        directory: dir,
        platform: "linux",
        arch: "arm64",
      }),
    ).toThrow(
      new TerminalWorkerRuntimeError(`node-pty at ${dir} has no native build for linux-arm64`),
    );
  });

  it("preserves app.asar paths when resolving from an Electron layout so plain fs copies package.json and lib", () => {
    const resourcesDir = createTempDirSync("pty-runtime-pkg-asar-");
    const asarNodeModules = path.join(resourcesDir, "app.asar", "node_modules");
    const serverEntry = path.join(
      asarNodeModules,
      "@getpaseo",
      "server",
      "dist",
      "server",
      "terminal",
      "pty",
      "runtime-package",
      "index.js",
    );
    mkdirSync(path.dirname(serverEntry), { recursive: true });
    writeFileSync(serverEntry, "export {};\n");
    const asarNodePtyDir = writeNodePtyFixture({
      root: path.join(asarNodeModules, "node-pty"),
      includePrebuild: true,
    });

    const fromPath = resolveNodePtyRuntimePackage({ resolveFrom: serverEntry });
    expect(fromPath.directory).toBe(asarNodePtyDir);
    expect(fromPath.paths).toEqual([
      "package.json",
      "lib",
      path.join("prebuilds", `${process.platform}-${process.arch}`),
    ]);

    const fromUrl = resolveNodePtyRuntimePackage({
      resolveFrom: pathToFileURL(serverEntry).href,
    });
    expect(fromUrl.directory).toBe(asarNodePtyDir);
  });

  it("throws TerminalWorkerRuntimeError when node-pty cannot be resolved from the anchor", () => {
    const emptyRoot = createTempDirSync("pty-runtime-pkg-unresolved-");
    const entry = path.join(emptyRoot, "index.js");
    writeFileSync(entry, "export {};\n");

    expect(() => resolveNodePtyRuntimePackage({ resolveFrom: entry })).toThrow(
      TerminalWorkerRuntimeError,
    );
  });
});
