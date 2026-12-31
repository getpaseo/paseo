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
