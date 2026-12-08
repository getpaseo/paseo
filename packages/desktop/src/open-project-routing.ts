import { existsSync, statSync } from "node:fs";
import path from "node:path";

function isExistingAbsolutePath(candidate: string): boolean {
  return path.isAbsolute(candidate) && existsSync(candidate);
}

function isExistingDirectoryAbsolutePath(candidate: string): boolean {
  if (!isExistingAbsolutePath(candidate)) {
    return false;
  }

  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

export function parseOpenProjectPathFromArgv(input: {
  argv: string[];
  isDefaultApp: boolean;
  isSecondInstance?: boolean;
}): string | null {
  const args = input.argv.slice(input.isDefaultApp ? 2 : 1);
  const positionalArgs = args.filter((arg) => !arg.startsWith("-"));
  const projectPath = positionalArgs.find(isExistingDirectoryAbsolutePath);

  if (projectPath === undefined) {
    return null;
  }

  // Second-instance argv prepends Chromium switches before dropped paths, and CLI
  // passthrough already handled cold-start commands before single-instance forwarding.
  // On cold start, repeated directory-valued options (e.g. --home) stay in CLI mode.
  const candidates = input.isSecondInstance || positionalArgs.length === 1 ? positionalArgs : args;
  return candidates.every(isExistingAbsolutePath) ? projectPath : null;
}
