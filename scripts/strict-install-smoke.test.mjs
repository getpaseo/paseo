import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";
import {
  auditPublishedPackages,
  collectUnpackedTarballFiles,
  getWorkspaceManifests,
  PACKED_TARBALL_EXCEPTIONS,
  repoRoot,
} from "./published-package-deps.mjs";

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function symlinkType() {
  return process.platform === "win32" ? "junction" : "dir";
}

function findInstalledPackageDir(startDir, depName) {
  const segments = depName.split("/");
  let current = startDir;
  while (true) {
    const candidate = path.join(current, "node_modules", ...segments);
    if (existsSync(path.join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    if (current === repoRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function linkPackage(nodeModulesDir, depName, targetDir) {
  const linkPath = path.join(nodeModulesDir, ...depName.split("/"));
  if (existsSync(linkPath)) return;
  mkdirSync(path.dirname(linkPath), { recursive: true });
  symlinkSync(targetDir, linkPath, symlinkType());
}

/**
 * Pack all published @getpaseo/* workspaces into tarballs and materialize a
 * pnpm-style isolated store outside the repository so upward node_modules
 * resolution cannot reach the monorepo's hoisted node_modules.
 *
 * Each @getpaseo/* package can resolve ONLY its own declared dependencies,
 * optionalDependencies, and non-optional peerDependencies (never devDependencies,
 * optional peerDependencies like react/react-native, or sibling packages).
 */
function createStrictIsolatedInstall() {
  const workspaces = getWorkspaceManifests(repoRoot);
  const isolatedRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), "paseo-strict-install-")));
  const tarballsDir = path.join(isolatedRoot, "tarballs");
  const storeDir = path.join(isolatedRoot, "store");
  const appDir = path.join(isolatedRoot, "app");
  mkdirSync(tarballsDir, { recursive: true });
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(appDir, { recursive: true });

  const unpackedByName = new Map();

  for (const pkgName of PUBLISH_WORKSPACES) {
    const info = workspaces.get(pkgName);
    assert.ok(info, `Published workspace ${pkgName} not found`);

    const packOut = execFileSync(
      npmCommand(),
      ["pack", "--ignore-scripts", "--pack-destination", tarballsDir, "--json"],
      {
        cwd: info.dir,
        encoding: "utf8",
        shell: process.platform === "win32",
      },
    );
    const [packMeta] = JSON.parse(packOut);
    const tarballPath = path.join(tarballsDir, packMeta.filename);

    const storeKey = pkgName.replace(/^@/, "").replaceAll("/", "+");
    const pkgNodeModules = path.join(storeDir, storeKey, "node_modules");
    const pkgExtractDir = path.join(pkgNodeModules, ...pkgName.split("/"));
    mkdirSync(pkgExtractDir, { recursive: true });

    execFileSync("tar", ["-xzf", tarballPath, "--strip-components=1", "-C", pkgExtractDir], {
      stdio: "pipe",
    });

    const packedManifest = JSON.parse(
      readFileSync(path.join(pkgExtractDir, "package.json"), "utf8"),
    );
    unpackedByName.set(pkgName, {
      workspaceDir: info.dir,
      relDir: info.relDir,
      pkgDir: pkgExtractDir,
      nodeModulesDir: pkgNodeModules,
      manifest: packedManifest,
    });
  }

  // Link ONLY declared dependencies, optionalDependencies, and non-optional peerDependencies
  // into each published package's isolated node_modules/.
  for (const [pkgName, entry] of unpackedByName) {
    const { manifest, nodeModulesDir, workspaceDir } = entry;
    const requiredDeps = new Set(Object.keys(manifest.dependencies ?? {}));
    const optionalDeps = new Set(Object.keys(manifest.optionalDependencies ?? {}));
    const peerMeta = manifest.peerDependenciesMeta ?? {};
    for (const peerName of Object.keys(manifest.peerDependencies ?? {})) {
      if (peerMeta[peerName]?.optional === true) continue;
      requiredDeps.add(peerName);
    }

    for (const depName of requiredDeps) {
      const internal = unpackedByName.get(depName);
      if (internal) {
        linkPackage(nodeModulesDir, depName, internal.pkgDir);
        continue;
      }
      const installed = findInstalledPackageDir(workspaceDir, depName);
      assert.ok(
        installed,
        `Could not locate installed dependency "${depName}" required by ${pkgName}`,
      );
      linkPackage(nodeModulesDir, depName, installed);
    }

    for (const depName of optionalDeps) {
      const internal = unpackedByName.get(depName);
      if (internal) {
        linkPackage(nodeModulesDir, depName, internal.pkgDir);
        continue;
      }
      const installed = findInstalledPackageDir(workspaceDir, depName);
      if (installed) {
        linkPackage(nodeModulesDir, depName, installed);
      }
    }
  }

  // Top-level app only installs @getpaseo/cli (zero hoisting of @getpaseo/server or others).
  const appNodeModules = path.join(appDir, "node_modules");
  const cliEntry = unpackedByName.get("@getpaseo/cli");
  linkPackage(appNodeModules, "@getpaseo/cli", cliEntry.pkgDir);

  const binDir = path.join(appNodeModules, ".bin");
  mkdirSync(binDir, { recursive: true });
  const cliBinSource = path.join(cliEntry.pkgDir, "bin", "paseo");
  let cliBin;
  if (process.platform === "win32") {
    cliBin = path.join(binDir, "paseo.cmd");
    writeFileSync(cliBin, `@echo off\r\n"${process.execPath}" "${cliBinSource}" %*\r\n`);
  } else {
    chmodSync(cliBinSource, 0o755);
    cliBin = path.join(binDir, "paseo");
    symlinkSync(cliBinSource, cliBin);
  }

  return {
    root: isolatedRoot,
    appDir,
    cliBin,
    unpackedByName,
    cleanup() {
      rmSync(isolatedRoot, { recursive: true, force: true });
    },
  };
}

function waitForListeningAddress(child, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";

    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for paseo daemon run to listen.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, timeoutMs);

    const onStdout = (chunk) => {
      stdout += chunk.toString("utf8");
      const match = /Listening on (\S+) \(PID (\d+)\)/.exec(stdout);
      if (match) {
        cleanup();
        resolve({ listen: match[1], pid: Number(match[2]), stdout, stderr });
      }
    };

    const onStderr = (chunk) => {
      stderr += chunk.toString("utf8");
    };

    const onExit = (code, signal) => {
      cleanup();
      reject(
        new Error(
          `paseo daemon run exited before becoming ready (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    };

    const onError = (error) => {
      cleanup();
      reject(error);
    };

    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
    }

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function waitForChildExit(child, timeoutMs = 15_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Timed out waiting for isolated daemon to shut down"));
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test(
  "packed @getpaseo/* tarballs pass full dependency audit and boot cleanly under a strict non-hoisted install",
  { timeout: 120_000 },
  async () => {
    const rootPkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const isolated = createStrictIsolatedInstall();
    const paseoHome = path.join(isolated.root, "paseo-home");
    mkdirSync(paseoHome, { recursive: true });

    let daemonProc = null;
    try {
      // 1. Audit EVERY code file and bin entrypoint actually present inside the packed tarballs
      //    so copied scripts, prebuilt plugins, and lazy modules cannot escape the static check.
      const packedPackages = PUBLISH_WORKSPACES.map((pkgName) => {
        const entry = isolated.unpackedByName.get(pkgName);
        return {
          name: pkgName,
          dir: entry.pkgDir,
          relDir: entry.relDir,
          relativeBaseDir: entry.pkgDir,
          manifest: entry.manifest,
          files: collectUnpackedTarballFiles(entry.pkgDir, entry.manifest),
        };
      });
      const packedViolations = auditPublishedPackages({
        packages: packedPackages,
        exceptions: PACKED_TARBALL_EXCEPTIONS,
      });
      assert.equal(
        packedViolations.length,
        0,
        `Packed tarball dependency audit failed (${packedViolations.length} issue(s)):\n- ${packedViolations.join("\n- ")}`,
      );

      // 2. Verify `paseo --version` runs cleanly from the strict isolated install.
      const versionOut = execFileSync(isolated.cliBin, ["--version"], {
        cwd: isolated.appDir,
        encoding: "utf8",
        shell: process.platform === "win32",
        env: {
          ...process.env,
          PASEO_HOME: paseoHome,
        },
      }).trim();
      assert.equal(versionOut, rootPkg.version);

      // 3. Verify sherpa loader env resolves through sherpa-onnx-node even though the
      //    platform package is not hoisted into @getpaseo/server's node_modules/.
      const serverPkgDir = isolated.unpackedByName.get("@getpaseo/server").pkgDir;
      const sherpaEnvMod = await import(
        pathToFileURL(
          path.join(
            serverPkgDir,
            "dist/server/server/speech/providers/local/sherpa/sherpa-runtime-env.js",
          ),
        ).href
      );
      const hostSherpaPkg = sherpaEnvMod.sherpaPlatformPackageName();
      if (findInstalledPackageDir(repoRoot, hostSherpaPkg)) {
        const resolved = sherpaEnvMod.resolveSherpaLoaderEnv();
        assert.ok(resolved, `Expected sherpa loader env to resolve ${hostSherpaPkg}`);
        assert.equal(resolved.packageName, hostSherpaPkg);
      }

      // 4. Boot `paseo daemon run` from the strict isolated install and hit GET /api/health.
      const cleanEnv = {
        ...process.env,
        PASEO_HOME: paseoHome,
        PASEO_LISTEN: "127.0.0.1:0",
        PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
        PASEO_DICTATION_ENABLED: "0",
        PASEO_VOICE_MODE_ENABLED: "0",
        PASEO_RELAY_ENABLED: "false",
        PASEO_WEB_UI_ENABLED: "false",
      };
      delete cleanEnv.PASEO_CLI;

      daemonProc = spawn(isolated.cliBin, ["daemon", "run", "--home", paseoHome], {
        cwd: isolated.appDir,
        env: cleanEnv,
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });

      const { listen } = await waitForListeningAddress(daemonProc);
      const response = await fetch(`http://${listen}/api/health`);
      assert.equal(response.status, 200);

      daemonProc.kill("SIGTERM");
      await waitForChildExit(daemonProc);
      daemonProc = null;
    } finally {
      if (daemonProc && daemonProc.exitCode === null && daemonProc.signalCode === null) {
        daemonProc.kill("SIGKILL");
        await waitForChildExit(daemonProc).catch(() => {});
      }
      isolated.cleanup();
    }
  },
);
