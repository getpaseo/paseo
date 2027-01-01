import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTempDir } from "../../../../../test-utils/temp-dir.js";
import { resolveSherpaLoaderEnv, sherpaPlatformPackageName } from "./sherpa-runtime-env.js";

describe("resolveSherpaLoaderEnv", () => {
  it("resolves the platform package through sherpa-onnx-node in a strict non-hoisted layout", async () => {
    const root = realpathSync(await createTempDir("sherpa-strict-layout-"));
    const platform: NodeJS.Platform = "linux";
    const arch = "x64";
    const platformPkg = sherpaPlatformPackageName(platform, arch);

    // Mirror pnpm's isolated store layout:
    // - @getpaseo/server sees only its direct dependency sherpa-onnx-node
    // - sherpa-onnx-node sees its optional platform sibling inside .pnpm/sherpa-onnx-node/node_modules/
    // - the platform package is NOT hoisted to @getpaseo/server's node_modules/
    const pnpmSherpaStore = path.join(root, ".pnpm", "sherpa-onnx-node", "node_modules");
    const sherpaPkgDir = path.join(pnpmSherpaStore, "sherpa-onnx-node");
    const platformPkgDir = path.join(pnpmSherpaStore, platformPkg);
    const serverDir = path.join(root, "server");
    const serverNodeModules = path.join(serverDir, "node_modules");

    mkdirSync(sherpaPkgDir, { recursive: true });
    mkdirSync(platformPkgDir, { recursive: true });
    mkdirSync(serverNodeModules, { recursive: true });

    writeFileSync(
      path.join(sherpaPkgDir, "package.json"),
      JSON.stringify({ name: "sherpa-onnx-node", version: "1.0.0", main: "index.js" }),
    );
    writeFileSync(path.join(sherpaPkgDir, "index.js"), "module.exports = {};\n");
    writeFileSync(
      path.join(platformPkgDir, "package.json"),
      JSON.stringify({ name: platformPkg, version: "1.0.0" }),
    );
    writeFileSync(path.join(serverDir, "entry.js"), "");
    symlinkSync(
      sherpaPkgDir,
      path.join(serverNodeModules, "sherpa-onnx-node"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const resolved = resolveSherpaLoaderEnv(platform, arch, {
      resolveFrom: path.join(serverDir, "entry.js"),
    });

    expect(resolved).toEqual({
      key: "LD_LIBRARY_PATH",
      libDir: platformPkgDir,
      packageName: platformPkg,
    });
  });

  it("returns null when sherpa-onnx-node cannot be resolved from the given anchor", async () => {
    const emptyDir = await createTempDir("sherpa-missing-layout-");
    writeFileSync(path.join(emptyDir, "entry.js"), "");

    expect(
      resolveSherpaLoaderEnv("linux", "x64", {
        resolveFrom: path.join(emptyDir, "entry.js"),
      }),
    ).toBeNull();
  });
});
