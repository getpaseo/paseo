import { spawnSync } from "node:child_process";

export function createElectronSpawnOptions({ env, colorEnv, expoDevUrl, devBuildLabel }) {
  return {
    // Electron must stay in the runner's process group. Paseo workspace scripts
    // own the terminal process group, so detaching Electron lets it survive a
    // service stop with broken stdout/stderr pipes and block the next launch.
    detached: false,
    env: {
      ...env,
      ...colorEnv,
      EXPO_DEV_URL: expoDevUrl,
      ...(devBuildLabel ? { EXPO_PUBLIC_PASEO_DEV_BUILD_LABEL: devBuildLabel } : {}),
    },
  };
}

export function resolveChildKillTarget(pid, detached) {
  return detached ? -pid : pid;
}

// A child that owns its tree leads a process group on macOS and Linux. Windows has no group to
// signal, so taskkill walks the tree.
export function killChild({ pid, ownsTree }, signal) {
  if (ownsTree && process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    return;
  }
  process.kill(resolveChildKillTarget(pid, ownsTree), signal);
}

export function registerDevRunnerShutdownSignals({ signalSource, stop }) {
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    signalSource.on(signal, () => stop("SIGTERM"));
  }
}
