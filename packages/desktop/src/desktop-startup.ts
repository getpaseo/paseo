export interface DesktopStartupDependencies {
  hasPendingGuiLaunchRequest: boolean;
  runCliPassthroughIfRequested: () => Promise<boolean>;
  inheritLoginShellEnv: () => void;
  acquireSingleInstance: () => boolean;
  prestartManagedDaemon: () => Promise<void>;
  bootstrapGui: () => Promise<void>;
}

export async function runDesktopStartup(deps: DesktopStartupDependencies): Promise<void> {
  if (!deps.hasPendingGuiLaunchRequest && (await deps.runCliPassthroughIfRequested())) {
    return;
  }

  deps.inheritLoginShellEnv();
  // A launch that hands over to a running Paseo must not start or replace its daemon.
  if (!deps.acquireSingleInstance()) {
    return;
  }

  void deps.prestartManagedDaemon();
  await deps.bootstrapGui();
}
