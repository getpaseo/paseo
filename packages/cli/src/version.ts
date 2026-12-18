import { createRequire } from "node:module";

declare const __PASEO_CLI_VERSION__: string | undefined;

interface CliPackageJson {
  version?: unknown;
}

export const CLI_FORK_BUILD = "djbclark fork 15";

export function formatCliVersionDisplay(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return CLI_FORK_BUILD;
  if (trimmed.includes(CLI_FORK_BUILD)) return trimmed;
  return `${trimmed} (${CLI_FORK_BUILD})`;
}

export function resolveCliVersion(): string {
  if (typeof __PASEO_CLI_VERSION__ === "string" && __PASEO_CLI_VERSION__.length > 0) {
    return __PASEO_CLI_VERSION__;
  }
  const require = createRequire(import.meta.url);
  const packageJson = require("../package.json") as CliPackageJson;
  if (typeof packageJson.version === "string" && packageJson.version.trim().length > 0) {
    return packageJson.version.trim();
  }
  throw new Error("Unable to resolve @getpaseo/cli version from package.json.");
}
