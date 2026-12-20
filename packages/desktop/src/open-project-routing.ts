import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { getDesktopLaunchArgs } from "./desktop-launch-args.js";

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

/**
 * A project launch is switches followed by one trailing existing absolute directory
 * (`--open-project <dir>` included). Anything else belongs to the CLI.
 */
export function parseOpenProjectPathFromArgv(input: {
  argv: string[];
  isDefaultApp: boolean;
}): string | null {
  const args = getDesktopLaunchArgs(input);
  const projectPath = args.at(-1);
  const switches = args.slice(0, -1);
  if (!projectPath || !switches.every((arg) => arg.startsWith("-"))) {
    return null;
  }
  return isExistingDirectoryAbsolutePath(projectPath) ? projectPath : null;
}
