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
}): string | null {
  const args = input.argv.slice(input.isDefaultApp ? 2 : 1);
  const firstPositionalIndex = args.findIndex((arg) => !arg.startsWith("-"));
  if (firstPositionalIndex === -1) {
    return null;
  }

  const trailingArgs = args.slice(firstPositionalIndex);
  const positionalArgs = trailingArgs.filter((arg) => !arg.startsWith("-"));
  const projectPath = positionalArgs.find(isExistingDirectoryAbsolutePath);

  if (projectPath === undefined) {
    return null;
  }

  // Leading switches (such as --no-sandbox or Electron's second-instance flags)
  // precede dropped paths, whereas repeated CLI options like --home interleave
  // flags after the first path and stay in CLI mode.
  const candidates = positionalArgs.length === 1 ? positionalArgs : trailingArgs;
  return candidates.every(isExistingAbsolutePath) ? projectPath : null;
}
