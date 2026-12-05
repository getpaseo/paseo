import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { getDesktopLaunchArgs } from "./desktop-launch-args.js";

const OPEN_PROJECT_FLAG = "--open-project";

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
  const [firstArg, secondArg] = getDesktopLaunchArgs(input);
  const projectPath = firstArg === OPEN_PROJECT_FLAG ? secondArg : firstArg;
  return projectPath && isExistingDirectoryAbsolutePath(projectPath) ? projectPath : null;
}
