import { classifyInvocation, type CliInvocation } from "@getpaseo/cli/dist/classify.js";

export interface DesktopStartupDependencies {
  hasPendingGuiLaunchRequest: boolean;
  runCliPassthroughIfRequested: () => Promise<boolean>;
  inheritLoginShellEnv: () => void;
  bootstrapGui: () => Promise<void>;
}

export async function runDesktopStartup(deps: DesktopStartupDependencies): Promise<void> {
  if (!deps.hasPendingGuiLaunchRequest && (await deps.runCliPassthroughIfRequested())) {
    return;
  }

  deps.inheritLoginShellEnv();
  await deps.bootstrapGui();
}

function readForwardedLaunchArgs(additionalData: unknown): string[] | null {
  if (
    typeof additionalData !== "object" ||
    additionalData === null ||
    !("launchArgs" in additionalData)
  ) {
    return null;
  }
  const { launchArgs } = additionalData;
  if (!Array.isArray(launchArgs) || !launchArgs.every((arg) => typeof arg === "string")) {
    return null;
  }
  return launchArgs;
}

export function classifySecondInstanceLaunch(input: {
  commandLine: string[];
  workingDirectory: string;
  additionalData: unknown;
}): CliInvocation {
  const forwardedArgs = readForwardedLaunchArgs(input.additionalData);
  if (forwardedArgs !== null) {
    return classifyInvocation({ argv: forwardedArgs, cwd: input.workingDirectory });
  }

  // Older builds send no lock data; Chromium prepends the executable and injects
  // switches ahead of positionals in commandLine, so keep only --open-project
  // and non-switch arguments for the fallback classification.
  const legacyArgs = input.commandLine
    .slice(1)
    .filter((arg) => arg === "--open-project" || !arg.startsWith("-"));
  return classifyInvocation({ argv: legacyArgs, cwd: input.workingDirectory });
}
