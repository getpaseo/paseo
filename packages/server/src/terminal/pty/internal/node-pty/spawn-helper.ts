import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

export interface EnsureNodePtySpawnHelperOptions {
  packageRoot?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}

function resolveNodePtyPackageRoot(): string | null {
  try {
    const packageJsonPath = require.resolve("node-pty/package.json");
    return dirname(packageJsonPath);
  } catch {
    return null;
  }
}

function ensureExecutableBit(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    return;
  }
  // node-pty 1.1.0+ shipped darwin prebuild spawn-helper without the execute bit.
  if ((stat.mode & 0o111) === 0o111) {
    return;
  }
  chmodSync(filePath, stat.mode | 0o111);
}

/**
 * Ensures macOS `node-pty` `spawn-helper` binaries have their execute bits set.
 * No-op on non-darwin platforms.
 */
export function ensureNodePtySpawnHelperExecutable(
  options: EnsureNodePtySpawnHelperOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return;
  }

  const packageRoot = options.packageRoot ?? resolveNodePtyPackageRoot();
  if (!packageRoot) {
    return;
  }
  const arch = options.arch ?? process.arch;

  const candidates = [
    join(packageRoot, "build", "Release", "spawn-helper"),
    join(packageRoot, "build", "Debug", "spawn-helper"),
    join(packageRoot, "prebuilds", `darwin-${arch}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    try {
      ensureExecutableBit(candidate);
    } catch {
      // Best-effort hardening only.
    }
  }
}
