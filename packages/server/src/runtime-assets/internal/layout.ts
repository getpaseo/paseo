import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_PACKAGE_NAME = "@getpaseo/server";
const ASAR_SEGMENT = `${path.sep}app.asar${path.sep}`;
const UNPACKED_ASAR_SEGMENT = `${path.sep}app.asar.unpacked${path.sep}`;

export type BundledDirectoryName =
  | "skills"
  | "terminal-worker"
  | "web-ui"
  | "opencode-bridge"
  | "speech";

export type OnDiskDirectoryName = "builtin-plugins";

export interface ServerPackageInfo {
  root: string;
  version: string;
}

export interface RuntimeLayoutOptions {
  moduleUrl?: string | URL;
  resourcesPath?: string;
}

export interface NativePackageOptions {
  /** Parent package whose dependency graph owns the target package. */
  from?: string;
  /** Module URL or file path to anchor resolution from (defaults to `@getpaseo/server`). */
  resolveFrom?: string;
}

export class ServerPackageResolutionError extends Error {
  constructor(moduleUrl: string) {
    super(`Unable to resolve ${SERVER_PACKAGE_NAME} version from module URL ${moduleUrl}.`);
    this.name = "ServerPackageResolutionError";
  }
}

interface ClassifiedLayout {
  kind: "source" | "dist";
  packageRoot: string;
  distServerDir: string;
  asarParentDir: string | null;
}

function classifyLayout(moduleUrl: string | URL = import.meta.url): ClassifiedLayout {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  const archiveIndex = moduleDir.indexOf(ASAR_SEGMENT);
  const asarParentDir = archiveIndex === -1 ? null : moduleDir.slice(0, archiveIndex);

  // This file lives at <root>/runtime-assets/internal/layout.{ts,js} where <root> is:
  // - <pkg>/src          (source checkout)
  // - <pkg>/dist/server  (built server package)
  // - <pkg>/dist/src     (built supervisor scripts mirror)
  const rootDir = path.resolve(moduleDir, "..", "..");
  const rootName = path.basename(rootDir);
  const parentDir = path.dirname(rootDir);
  const parentName = path.basename(parentDir);

  if (rootName === "src" && parentName !== "dist") {
    return {
      kind: "source",
      packageRoot: parentDir,
      distServerDir: path.join(parentDir, "dist", "server"),
      asarParentDir,
    };
  }

  if ((rootName === "server" || rootName === "src") && parentName === "dist") {
    return {
      kind: "dist",
      packageRoot: path.dirname(parentDir),
      distServerDir: path.join(parentDir, "server"),
      asarParentDir,
    };
  }

  return {
    kind: "dist",
    packageRoot: rootDir,
    distServerDir: rootDir,
    asarParentDir,
  };
}

function readProcessResourcesPath(): string | undefined {
  const resourcesPath = "resourcesPath" in process ? process.resourcesPath : undefined;
  return typeof resourcesPath === "string" && resourcesPath.length > 0 ? resourcesPath : undefined;
}

function rewriteAsarToUnpacked(targetPath: string): string {
  const index = targetPath.indexOf(ASAR_SEGMENT);
  if (index === -1) {
    return targetPath;
  }
  return `${targetPath.slice(0, index)}${UNPACKED_ASAR_SEGMENT}${targetPath.slice(
    index + ASAR_SEGMENT.length,
  )}`;
}

function toFilePath(location: string): string {
  return location.startsWith("file:") ? fileURLToPath(location) : location;
}

function resolvePackageManifest(name: string, anchor: string): string | null {
  const manifestSpecifier = `${name}/package.json`;
  try {
    const req = createRequire(anchor);
    return req.resolve(manifestSpecifier);
  } catch {
    return null;
  }
}

function readServerPackageVersion({
  packageJsonPath,
  moduleUrl,
}: {
  packageJsonPath: string;
  moduleUrl: string;
}): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const { name, version } = parsed as { name?: unknown; version?: unknown };
  if (name !== SERVER_PACKAGE_NAME) {
    return null;
  }
  if (typeof version === "string" && version.trim().length > 0) {
    return version.trim();
  }
  throw new ServerPackageResolutionError(moduleUrl);
}

/**
 * A directory shipped with Paseo, for reads in this process (`readFile`, `readdir`, `stat`).
 * It may live inside `app.asar`. Never pass it to a child process, native code, `copyFile`,
 * or `realpath`.
 */
export function bundledDirectory(
  name: BundledDirectoryName,
  options?: RuntimeLayoutOptions,
): string {
  const layout = classifyLayout(options?.moduleUrl);

  switch (name) {
    case "skills":
      return layout.kind === "source"
        ? path.resolve(layout.packageRoot, "..", "..", "skills")
        : path.join(layout.distServerDir, "skills");

    case "terminal-worker":
      return path.join(layout.distServerDir, "terminal-worker");

    case "web-ui": {
      if (layout.kind === "source") {
        return path.join(layout.distServerDir, "web-ui");
      }
      const resourcesDir =
        options?.resourcesPath ?? readProcessResourcesPath() ?? layout.asarParentDir;
      if (resourcesDir) {
        const appDistDir = path.join(resourcesDir, "app-dist");
        if (existsSync(appDistDir)) {
          return appDistDir;
        }
      }
      return path.join(layout.distServerDir, "web-ui");
    }

    case "opencode-bridge":
      return layout.kind === "source"
        ? path.join(layout.packageRoot, "src", "server", "agent", "providers", "opencode")
        : path.join(layout.distServerDir, "opencode-bridge");

    case "speech":
      return layout.kind === "source"
        ? path.join(
            layout.packageRoot,
            "src",
            "server",
            "speech",
            "providers",
            "local",
            "sherpa",
            "assets",
          )
        : path.join(layout.distServerDir, "speech");
  }
}

/**
 * A shipped directory that other processes can open. Always a real directory on disk
 * (`Resources/builtin-plugins` in packaged Electron).
 */
export function onDiskDirectory(name: OnDiskDirectoryName, options?: RuntimeLayoutOptions): string {
  const layout = classifyLayout(options?.moduleUrl);

  switch (name) {
    case "builtin-plugins":
      if (layout.asarParentDir !== null) {
        return path.join(layout.asarParentDir, "builtin-plugins");
      }
      return layout.kind === "source"
        ? path.resolve(layout.packageRoot, "..", "..", "plugins")
        : path.join(layout.distServerDir, "builtin-plugins");
  }
}

/**
 * Root of an installed native package as a real directory on disk (rewriting `app.asar`
 * to `app.asar.unpacked` in Electron). When `options.from` is provided, resolves `name`
 * through that parent package's manifest so strict package managers and Electron ASAR
 * layouts anchor on the parent's dependency graph while rewriting only the final directory.
 * Returns `null` when the package or its on-disk directory is absent.
 */
export function nativePackageDirectory(
  name: string,
  options?: NativePackageOptions,
): string | null {
  const baseAnchor = options?.resolveFrom
    ? toFilePath(options.resolveFrom)
    : fileURLToPath(import.meta.url);
  const resolutionAnchor = options?.from
    ? resolvePackageManifest(options.from, baseAnchor)
    : baseAnchor;
  if (!resolutionAnchor) {
    return null;
  }
  const manifestPath = resolvePackageManifest(name, resolutionAnchor);
  if (!manifestPath) {
    return null;
  }
  const directory = rewriteAsarToUnpacked(path.dirname(manifestPath));
  return existsSync(directory) ? directory : null;
}

/** This server package's root directory and version. */
export function serverPackage(
  options?: Pick<RuntimeLayoutOptions, "moduleUrl">,
): ServerPackageInfo {
  const moduleUrl =
    options?.moduleUrl instanceof URL
      ? options.moduleUrl.href
      : (options?.moduleUrl ?? import.meta.url);
  let currentDir = path.dirname(fileURLToPath(moduleUrl));

  while (true) {
    const packageJsonPath = path.join(currentDir, "package.json");
    if (existsSync(packageJsonPath)) {
      const version = readServerPackageVersion({ packageJsonPath, moduleUrl });
      if (version !== null) {
        return { root: currentDir, version };
      }
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  throw new ServerPackageResolutionError(moduleUrl);
}
