import { classifyInvocation, type CliInvocation } from "@getpaseo/cli/dist/classify.js";

export interface DesktopStartupDependencies {
  hasPendingGuiLaunchRequest: boolean;
  runCliPassthroughIfRequested: () => Promise<boolean>;
  /** Begins reading the shell's environment; whoever needs that environment waits for it. */
  startLoginShellEnv: () => void;
  acquireSingleInstance: () => boolean;
  prestartManagedDaemon: () => Promise<void>;
  bootstrapGui: () => Promise<void>;
}

export async function runDesktopStartup(deps: DesktopStartupDependencies): Promise<void> {
  if (!deps.hasPendingGuiLaunchRequest && (await deps.runCliPassthroughIfRequested())) {
    return;
  }

  // A launch that hands over to a running Paseo must not start or replace its daemon.
  if (!deps.acquireSingleInstance()) {
    return;
  }

  // First, so that nothing after it can read the environment without waiting.
  deps.startLoginShellEnv();
  void deps.prestartManagedDaemon();
  await deps.bootstrapGui();
}

export function classifyDesktopLaunch(input: { launchArgs: string[]; cwd: string }): CliInvocation {
  return classifyInvocation({
    argv: input.launchArgs,
    cwd: input.cwd,
    allowUnknownSwitches: true,
  });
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

/**
 * Chromium reorders the command line it forwards and adds switches to it, which separates
 * options from their values, so the second process sends its own launch arguments.
 */
export function classifySecondInstanceLaunch(input: {
  commandLine: string[];
  workingDirectory: string;
  additionalData: unknown;
}): CliInvocation {
  return classifyDesktopLaunch({
    // COMPAT(secondInstanceLaunchArgs): added in v0.22.5, remove after 2027-06-24.
    // Older builds send no launch arguments.
    launchArgs: readForwardedLaunchArgs(input.additionalData) ?? input.commandLine.slice(1),
    cwd: input.workingDirectory,
  });
}
