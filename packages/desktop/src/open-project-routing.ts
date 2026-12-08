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
  const args = input.argv.slice(input.isDefaultApp ? 2 : 1);
  const positionalArgs = args.filter((arg) => !arg.startsWith("-"));
  const [projectPath] = positionalArgs;

  if (projectPath === undefined) {
    return null;
  }

  // A CLI invocation can have multiple directory-valued options, such as repeated --home.
  const candidates = positionalArgs.length === 1 ? positionalArgs : args;
  return candidates.every(isExistingDirectoryAbsolutePath) ? projectPath : null;
}
