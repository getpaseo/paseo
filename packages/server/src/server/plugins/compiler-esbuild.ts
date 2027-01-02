import { access } from "node:fs/promises";
import path from "node:path";
import { nativePackageDirectory } from "../../runtime-assets/index.js";
import { PLUGIN_SDK_SPECIFIERS } from "./plugin-sdk-specifiers.js";

export const SERVER_HOST_MODULES = [...PLUGIN_SDK_SPECIFIERS, "zod"];
const ESBUILD_BINARY_PATH = "ESBUILD_BINARY_PATH";

type EsbuildModule = typeof import("esbuild");

export interface EsbuildLoaderDependencies {
  resolveBinaryPath?: () => Promise<string | null>;
  importEsbuild?: () => Promise<EsbuildModule>;
  env?: NodeJS.ProcessEnv;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export interface ResolveEsbuildBinaryOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  resolveFrom?: string;
}

export async function resolveEsbuildBinaryPath(
  options: ResolveEsbuildBinaryOptions = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const platformPkgDir = nativePackageDirectory(
    `@esbuild/${platform}-${arch}`,
    "esbuild",
    options.resolveFrom ? { resolveFrom: options.resolveFrom } : undefined,
  );
  if (!platformPkgDir) {
    return null;
  }
  const binaryPath = path.join(
    platformPkgDir,
    ...(platform === "win32" ? ["esbuild.exe"] : ["bin", "esbuild"]),
  );
  return (await fileExists(binaryPath)) ? binaryPath : null;
}

/**
 * Creates a single-flight `esbuild` loader that shares one in-flight promise so
 * overlapping async loads cannot interleave `ESBUILD_BINARY_PATH` set/restore.
 */
export function createEsbuildLoader(deps: EsbuildLoaderDependencies = {}) {
  const resolveBinary = deps.resolveBinaryPath ?? resolveEsbuildBinaryPath;
  const importEsbuild = deps.importEsbuild ?? (() => import("esbuild"));
  const env = deps.env ?? process.env;
  let inFlight: Promise<EsbuildModule> | null = null;

  return function load(): Promise<EsbuildModule> {
    if (!inFlight) {
      inFlight = (async () => {
        const previousBinaryPath = env[ESBUILD_BINARY_PATH];
        const resolvedBinary = previousBinaryPath ? null : await resolveBinary();
        if (resolvedBinary) {
          env[ESBUILD_BINARY_PATH] = resolvedBinary;
        }
        try {
          // esbuild reads ESBUILD_BINARY_PATH while its module is evaluated. Keep
          // the compatibility bridge local so it cannot leak into an agent's environment.
          return await importEsbuild();
        } finally {
          if (resolvedBinary) {
            if (previousBinaryPath === undefined) {
              delete env[ESBUILD_BINARY_PATH];
            } else {
              env[ESBUILD_BINARY_PATH] = previousBinaryPath;
            }
          }
        }
      })().catch((error) => {
        inFlight = null;
        throw error;
      });
    }
    return inFlight;
  };
}

export const loadEsbuild = createEsbuildLoader();
