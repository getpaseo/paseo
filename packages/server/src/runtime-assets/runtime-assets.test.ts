import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createTempDirSync } from "../test-utils/temp-dir.js";
import {
  bundledDirectory,
  nativePackageDirectory,
  onDiskDirectory,
  serverPackage,
  ServerPackageResolutionError,
} from "./index.js";

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function createSourceLayoutFixture() {
  const repoRoot = createTempDirSync("paseo-runtime-assets-source-");
  const serverPkgRoot = path.join(repoRoot, "packages", "server");
  const layoutFile = path.join(serverPkgRoot, "src", "runtime-assets", "internal", "layout.ts");
  const skillsDir = path.join(repoRoot, "skills");
  const pluginsDir = path.join(repoRoot, "plugins");
  const opencodeDir = path.join(serverPkgRoot, "src", "server", "agent", "providers", "opencode");
  const speechDir = path.join(
    serverPkgRoot,
    "src",
    "server",
    "speech",
    "providers",
    "local",
    "sherpa",
    "assets",
  );
  const terminalWorkerDir = path.join(serverPkgRoot, "dist", "server", "terminal-worker");
  const webUiDir = path.join(serverPkgRoot, "dist", "server", "web-ui");

  writeJson(path.join(serverPkgRoot, "package.json"), {
    name: "@getpaseo/server",
    version: "1.2.3-source",
  });
  for (const dir of [
    path.dirname(layoutFile),
    skillsDir,
    pluginsDir,
    opencodeDir,
    speechDir,
    terminalWorkerDir,
    webUiDir,
  ]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(layoutFile, "export {};\n", "utf8");

  return {
    repoRoot,
    serverPkgRoot,
    moduleUrl: pathToFileURL(layoutFile),
    skillsDir,
    pluginsDir,
    opencodeDir,
    speechDir,
    terminalWorkerDir,
    webUiDir,
  };
}

function createDistLayoutFixture(subdir: "server" | "src" = "server") {
  const serverPkgRoot = createTempDirSync(`paseo-runtime-assets-dist-${subdir}-`);
  const distServerDir = path.join(serverPkgRoot, "dist", "server");
  const layoutFile = path.join(
    serverPkgRoot,
    "dist",
    subdir,
    "runtime-assets",
    "internal",
    "layout.js",
  );

  writeJson(path.join(serverPkgRoot, "package.json"), {
    name: "@getpaseo/server",
    version: "2.3.4-npm",
  });
  mkdirSync(path.dirname(layoutFile), { recursive: true });
  writeFileSync(layoutFile, "export {};\n", "utf8");

  for (const name of [
    "skills",
    "builtin-plugins",
    "terminal-worker",
    "web-ui",
    "opencode-bridge",
    "speech",
  ]) {
    mkdirSync(path.join(distServerDir, name), { recursive: true });
  }

  return {
    serverPkgRoot,
    distServerDir,
    moduleUrl: pathToFileURL(layoutFile),
  };
}

function createElectronLayoutFixture() {
  const resourcesDir = createTempDirSync("paseo-runtime-assets-electron-");
  const serverPkgRoot = path.join(resourcesDir, "app.asar", "node_modules", "@getpaseo", "server");
  const distServerDir = path.join(serverPkgRoot, "dist", "server");
  const layoutFile = path.join(distServerDir, "runtime-assets", "internal", "layout.js");
  const appDistDir = path.join(resourcesDir, "app-dist");
  const builtinPluginsDir = path.join(resourcesDir, "builtin-plugins");

  writeJson(path.join(serverPkgRoot, "package.json"), {
    name: "@getpaseo/server",
    version: "3.4.5-electron",
  });
  mkdirSync(path.dirname(layoutFile), { recursive: true });
  writeFileSync(layoutFile, "export {};\n", "utf8");
  mkdirSync(appDistDir, { recursive: true });
  mkdirSync(builtinPluginsDir, { recursive: true });
  for (const name of ["skills", "terminal-worker", "opencode-bridge", "speech"]) {
    mkdirSync(path.join(distServerDir, name), { recursive: true });
  }

  return {
    resourcesDir,
    serverPkgRoot,
    distServerDir,
    appDistDir,
    builtinPluginsDir,
    moduleUrl: pathToFileURL(layoutFile),
  };
}

describe("runtime-assets: bundledDirectory and onDiskDirectory", () => {
  it("resolves all directories in a real source checkout layout", () => {
    const fixture = createSourceLayoutFixture();
    const opts = { moduleUrl: fixture.moduleUrl };

    expect(bundledDirectory("skills", opts)).toBe(fixture.skillsDir);
    expect(bundledDirectory("terminal-worker", opts)).toBe(fixture.terminalWorkerDir);
    expect(bundledDirectory("web-ui", opts)).toBe(fixture.webUiDir);
    expect(bundledDirectory("opencode-bridge", opts)).toBe(fixture.opencodeDir);
    expect(bundledDirectory("speech", opts)).toBe(fixture.speechDir);
    expect(onDiskDirectory("builtin-plugins", opts)).toBe(fixture.pluginsDir);
  });

  it("resolves live repository directories by default when running from source", () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "..",
    );
    const serverRoot = path.join(repoRoot, "packages", "server");

    expect(bundledDirectory("skills")).toBe(path.join(repoRoot, "skills"));
    expect(onDiskDirectory("builtin-plugins")).toBe(path.join(repoRoot, "plugins"));
    expect(bundledDirectory("web-ui")).toBe(path.join(serverRoot, "dist", "server", "web-ui"));
    expect(bundledDirectory("terminal-worker")).toBe(
      path.join(serverRoot, "dist", "server", "terminal-worker"),
    );
    expect(bundledDirectory("opencode-bridge")).toBe(
      path.join(serverRoot, "src", "server", "agent", "providers", "opencode"),
    );
    expect(bundledDirectory("speech")).toBe(
      path.join(serverRoot, "src", "server", "speech", "providers", "local", "sherpa", "assets"),
    );
  });

  it.each(["server", "src"] as const)(
    "resolves all directories in an npm/Nix dist/%s layout",
    (subdir) => {
      const fixture = createDistLayoutFixture(subdir);
      const opts = { moduleUrl: fixture.moduleUrl };

      expect(bundledDirectory("skills", opts)).toBe(path.join(fixture.distServerDir, "skills"));
      expect(bundledDirectory("terminal-worker", opts)).toBe(
        path.join(fixture.distServerDir, "terminal-worker"),
      );
      expect(bundledDirectory("web-ui", opts)).toBe(path.join(fixture.distServerDir, "web-ui"));
      expect(bundledDirectory("opencode-bridge", opts)).toBe(
        path.join(fixture.distServerDir, "opencode-bridge"),
      );
      expect(bundledDirectory("speech", opts)).toBe(path.join(fixture.distServerDir, "speech"));
      expect(onDiskDirectory("builtin-plugins", opts)).toBe(
        path.join(fixture.distServerDir, "builtin-plugins"),
      );
    },
  );

  it("resolves Electron app.asar and Resources directories", () => {
    const fixture = createElectronLayoutFixture();
    const opts = { moduleUrl: fixture.moduleUrl };

    // In-process readable assets stay inside app.asar/dist/server/ (except web-ui which uses Resources/app-dist).
    expect(bundledDirectory("skills", opts)).toBe(path.join(fixture.distServerDir, "skills"));
    expect(bundledDirectory("terminal-worker", opts)).toBe(
      path.join(fixture.distServerDir, "terminal-worker"),
    );
    expect(bundledDirectory("opencode-bridge", opts)).toBe(
      path.join(fixture.distServerDir, "opencode-bridge"),
    );
    expect(bundledDirectory("speech", opts)).toBe(path.join(fixture.distServerDir, "speech"));
    expect(bundledDirectory("web-ui", opts)).toBe(fixture.appDistDir);
    // Child-process readable assets resolve to Resources/ on disk.
    expect(onDiskDirectory("builtin-plugins", opts)).toBe(fixture.builtinPluginsDir);
  });

  it("honors explicit resourcesPath for Electron web-ui and falls back to dist/server/web-ui when app-dist is absent", () => {
    const distFixture = createDistLayoutFixture("server");
    const resourcesWithAppDist = createTempDirSync("paseo-runtime-assets-res-");
    const appDistDir = path.join(resourcesWithAppDist, "app-dist");
    mkdirSync(appDistDir, { recursive: true });

    expect(
      bundledDirectory("web-ui", {
        moduleUrl: distFixture.moduleUrl,
        resourcesPath: resourcesWithAppDist,
      }),
    ).toBe(appDistDir);

    const emptyResources = createTempDirSync("paseo-runtime-assets-empty-res-");
    expect(
      bundledDirectory("web-ui", {
        moduleUrl: distFixture.moduleUrl,
        resourcesPath: emptyResources,
      }),
    ).toBe(path.join(distFixture.distServerDir, "web-ui"));
  });

  it("ignores resourcesPath when running from source checkout", () => {
    const sourceFixture = createSourceLayoutFixture();
    const resourcesWithAppDist = createTempDirSync("paseo-runtime-assets-src-res-");
    mkdirSync(path.join(resourcesWithAppDist, "app-dist"), { recursive: true });

    expect(
      bundledDirectory("web-ui", {
        moduleUrl: sourceFixture.moduleUrl,
        resourcesPath: resourcesWithAppDist,
      }),
    ).toBe(sourceFixture.webUiDir);
  });
});

describe("runtime-assets: nativePackageDirectory", () => {
  it("resolves installed packages directly and via a parent package in strict symlinked layouts", () => {
    const root = createTempDirSync("paseo-native-pkg-strict-");
    const store = path.join(root, ".pnpm", "parent-pkg", "node_modules");
    const parentPkgDir = path.join(store, "parent-pkg");
    const childPkgDir = path.join(store, "@scope", "child-native");
    const serverDir = path.join(root, "server");
    const serverNodeModules = path.join(serverDir, "node_modules");

    writeJson(path.join(parentPkgDir, "package.json"), { name: "parent-pkg", version: "1.0.0" });
    writeJson(path.join(childPkgDir, "package.json"), {
      name: "@scope/child-native",
      version: "1.0.0",
    });
    mkdirSync(serverNodeModules, { recursive: true });
    const entryFile = path.join(serverDir, "entry.js");
    writeFileSync(entryFile, "", "utf8");
    symlinkSync(
      parentPkgDir,
      path.join(serverNodeModules, "parent-pkg"),
      process.platform === "win32" ? "junction" : "dir",
    );

    expect(nativePackageDirectory("parent-pkg", undefined, { resolveFrom: entryFile })).toBe(
      parentPkgDir,
    );
    expect(
      nativePackageDirectory("@scope/child-native", "parent-pkg", { resolveFrom: entryFile }),
    ).toBe(childPkgDir);
    expect(
      nativePackageDirectory("@scope/child-native", "parent-pkg", {
        resolveFrom: pathToFileURL(entryFile).href,
      }),
    ).toBe(childPkgDir);
  });

  it("rewrites only the final resolved package directory to app.asar.unpacked and returns null if absent on disk", () => {
    const resourcesDir = createTempDirSync("paseo-native-pkg-asar-");
    const asarNodeModules = path.join(resourcesDir, "app.asar", "node_modules");
    const unpackedNodeModules = path.join(resourcesDir, "app.asar.unpacked", "node_modules");
    const serverEntry = path.join(
      asarNodeModules,
      "@getpaseo",
      "server",
      "dist",
      "server",
      "index.js",
    );
    const asarEsbuildDir = path.join(asarNodeModules, "esbuild");
    const asarEsbuildPlatformDir = path.join(asarNodeModules, "@esbuild", "linux-x64");
    const unpackedEsbuildPlatformDir = path.join(unpackedNodeModules, "@esbuild", "linux-x64");

    mkdirSync(path.dirname(serverEntry), { recursive: true });
    writeFileSync(serverEntry, "", "utf8");
    writeJson(path.join(asarEsbuildDir, "package.json"), { name: "esbuild", version: "0.25.12" });
    writeJson(path.join(asarEsbuildPlatformDir, "package.json"), {
      name: "@esbuild/linux-x64",
      version: "0.25.12",
    });
    // Only the platform binary directory is unpacked; esbuild itself stays inside app.asar.
    mkdirSync(path.join(unpackedEsbuildPlatformDir, "bin"), { recursive: true });
    writeFileSync(path.join(unpackedEsbuildPlatformDir, "bin", "esbuild"), "bin", "utf8");

    // esbuild has no unpacked directory on disk, so looking it up directly returns null.
    expect(nativePackageDirectory("esbuild", undefined, { resolveFrom: serverEntry })).toBeNull();

    // Resolving the native platform package via esbuild anchors on esbuild's manifest in app.asar
    // and returns the real unpacked directory on disk.
    expect(
      nativePackageDirectory("@esbuild/linux-x64", "esbuild", { resolveFrom: serverEntry }),
    ).toBe(unpackedEsbuildPlatformDir);
  });

  it("returns null when the package or its parent is not installed", () => {
    const emptyDir = createTempDirSync("paseo-native-pkg-missing-");
    const entry = path.join(emptyDir, "entry.js");
    writeFileSync(entry, "", "utf8");

    expect(
      nativePackageDirectory("definitely-not-installed-paseo-pkg", undefined, {
        resolveFrom: entry,
      }),
    ).toBeNull();
    expect(
      nativePackageDirectory("@esbuild/linux-x64", "esbuild", { resolveFrom: entry }),
    ).toBeNull();
  });
});

describe("runtime-assets: serverPackage", () => {
  it("resolves root and version across source, npm dist, and Electron layouts", () => {
    const sourceFixture = createSourceLayoutFixture();
    expect(serverPackage({ moduleUrl: sourceFixture.moduleUrl })).toEqual({
      root: sourceFixture.serverPkgRoot,
      version: "1.2.3-source",
    });

    const distFixture = createDistLayoutFixture("server");
    expect(serverPackage({ moduleUrl: distFixture.moduleUrl })).toEqual({
      root: distFixture.serverPkgRoot,
      version: "2.3.4-npm",
    });

    const electronFixture = createElectronLayoutFixture();
    expect(serverPackage({ moduleUrl: electronFixture.moduleUrl })).toEqual({
      root: electronFixture.serverPkgRoot,
      version: "3.4.5-electron",
    });
  });

  it("throws ServerPackageResolutionError when package metadata or version is missing", () => {
    const wrongPkgRoot = createTempDirSync("paseo-server-pkg-wrong-");
    writeJson(path.join(wrongPkgRoot, "package.json"), { name: "other-pkg", version: "1.0.0" });
    const wrongModule = pathToFileURL(path.join(wrongPkgRoot, "dist", "index.js"));
    expect(() => serverPackage({ moduleUrl: wrongModule })).toThrow(ServerPackageResolutionError);

    const missingVersionRoot = createTempDirSync("paseo-server-pkg-noversion-");
    writeJson(path.join(missingVersionRoot, "package.json"), { name: "@getpaseo/server" });
    const missingVersionModule = pathToFileURL(path.join(missingVersionRoot, "dist", "index.js"));
    expect(() => serverPackage({ moduleUrl: missingVersionModule })).toThrow(
      ServerPackageResolutionError,
    );
  });
});
