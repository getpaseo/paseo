import { existsSync, statSync } from "node:fs";
import path from "node:path";

function isExistingDirectoryAbsolutePath(candidate: string): boolean {
  if (!path.isAbsolute(candidate) || !existsSync(candidate)) {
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
}): string | null {
  const [projectPath, otherPositionalArg] = input.argv
    .slice(input.isDefaultApp ? 2 : 1)
    .filter((arg) => !arg.startsWith("-"));

  if (projectPath === undefined || otherPositionalArg !== undefined) {
    return null;
  }

  return isExistingDirectoryAbsolutePath(projectPath) ? projectPath : null;
}
