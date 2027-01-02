import { serverPackage, ServerPackageResolutionError } from "../runtime-assets/index.js";

const SERVER_PACKAGE_NAME = "@getpaseo/server";

export class DaemonVersionResolutionError extends Error {
  constructor(params: { moduleUrl: string; packageName: string }) {
    super(`Unable to resolve ${params.packageName} version from module URL ${params.moduleUrl}.`);
    this.name = "DaemonVersionResolutionError";
  }
}

export function resolveDaemonVersion(moduleUrl: string = import.meta.url): string {
  try {
    return serverPackage({ moduleUrl }).version;
  } catch (error) {
    if (error instanceof ServerPackageResolutionError) {
      throw new DaemonVersionResolutionError({
        moduleUrl,
        packageName: SERVER_PACKAGE_NAME,
      });
    }
    throw error;
  }
}
