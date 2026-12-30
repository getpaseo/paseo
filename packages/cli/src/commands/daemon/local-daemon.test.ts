import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCliExecutablePath } from "./local-daemon.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function createFakeCliPackage(cliRoot: string): { moduleDir: string; binEntry: string } {
  const moduleDir = path.join(cliRoot, "dist", "chunks");
  const binDir = path.join(cliRoot, "bin");
  mkdirSync(moduleDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    path.join(cliRoot, "package.json"),
    JSON.stringify({ name: "@getpaseo/cli", version: "0.0.0", bin: { paseo: "bin/paseo" } }),
  );
  const binEntry = path.join(binDir, "paseo");
  writeFileSync(binEntry, "#!/usr/bin/env node\n");
  return { moduleDir, binEntry };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveCliExecutablePath", () => {
  it("preserves an explicit PASEO_CLI environment override", () => {
    const dir = makeTempDir("paseo-cli-explicit-");
    const customCli = path.join(dir, "custom-paseo");

    expect(
      resolveCliExecutablePath({
        env: { PASEO_CLI: customCli },
        moduleDir: dir,
      }),
    ).toBe(path.resolve(customCli));
  });

  it("resolves the node_modules/.bin shim in a strict pnpm-style layout", () => {
    const root = makeTempDir("paseo-cli-pnpm-");
    const cliRoot = path.join(
      root,
      "node_modules",
      ".pnpm",
      "@getpaseo+cli@1.0.0",
      "node_modules",
      "@getpaseo",
      "cli",
    );
    const { moduleDir } = createFakeCliPackage(cliRoot);
    const binShimDir = path.join(root, "node_modules", ".bin");
    mkdirSync(binShimDir, { recursive: true });
    const shim = path.join(binShimDir, "paseo");
    writeFileSync(shim, "#!/bin/sh\n");

    expect(
      resolveCliExecutablePath({
        env: {},
        moduleDir,
        platform: "linux",
      }),
    ).toBe(shim);
  });

  it("prefers paseo.cmd beside node_modules for Windows global npm installs", () => {
    const root = makeTempDir("paseo-cli-win-global-");
    const cliRoot = path.join(root, "node_modules", "@getpaseo", "cli");
    const { moduleDir } = createFakeCliPackage(cliRoot);
    const globalCmd = path.join(root, "paseo.cmd");
    writeFileSync(globalCmd, "@echo off\n");

    expect(
      resolveCliExecutablePath({
        env: {},
        moduleDir,
        platform: "win32",
      }),
    ).toBe(globalCmd);
  });

  it("uses the package bin/paseo on Unix instead of promoting a shared global bin directory", () => {
    const root = makeTempDir("paseo-cli-global-symlink-");
    const cliRoot = path.join(root, "lib", "node_modules", "@getpaseo", "cli");
    const { moduleDir, binEntry } = createFakeCliPackage(cliRoot);
    const globalBinDir = path.join(root, "bin");
    mkdirSync(globalBinDir, { recursive: true });
    const globalSymlink = path.join(globalBinDir, "paseo");
    symlinkSync(binEntry, globalSymlink);
    // Unrelated executable living in the same global bin directory (e.g. /usr/local/bin/python).
    writeFileSync(path.join(globalBinDir, "python"), "#!/bin/sh\n");

    const previousArgv1 = process.argv[1];
    process.argv[1] = globalSymlink;
    try {
      const resolved = resolveCliExecutablePath({
        env: {},
        moduleDir,
        platform: "linux",
      });

      expect(resolved).toBe(binEntry);
      expect(path.dirname(resolved!)).not.toBe(globalBinDir);
    } finally {
      process.argv[1] = previousArgv1;
    }
  });

  it("falls back to the package's own bin/paseo when no shim exists", () => {
    const root = makeTempDir("paseo-cli-fallback-");
    const cliRoot = path.join(root, "cli");
    const { moduleDir, binEntry } = createFakeCliPackage(cliRoot);

    expect(
      resolveCliExecutablePath({
        env: {},
        moduleDir,
        platform: "linux",
      }),
    ).toBe(binEntry);
  });
});
