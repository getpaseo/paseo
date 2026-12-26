export type ProcessLauncherMode = "auto" | "proxy" | "direct";

export type ResolvedProcessLauncherMode = "proxy" | "direct";

const MIN_POSIX_SPAWN_UV_MAJOR = 1;
const MIN_POSIX_SPAWN_UV_MINOR = 53;

/**
 * Returns true when `uvVersion` is `>= 1.53.0`, where libuv uses `posix_spawn`
 * on Linux instead of `fork()` + `execve()`.
 */
export function isLibuvPosixSpawnSupported(uvVersion: string = process.versions.uv): boolean {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(uvVersion.trim());
  if (!match) {
    return false;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major > MIN_POSIX_SPAWN_UV_MAJOR) {
    return true;
  }
  return major === MIN_POSIX_SPAWN_UV_MAJOR && minor >= MIN_POSIX_SPAWN_UV_MINOR;
}

export function resolveProcessLauncherMode(options?: {
  readonly mode?: ProcessLauncherMode;
  readonly platform?: NodeJS.Platform;
  readonly uvVersion?: string;
}): ResolvedProcessLauncherMode {
  const mode = options?.mode ?? "auto";
  if (mode === "direct") {
    return "direct";
  }

  const platform = options?.platform ?? process.platform;
  if (mode === "proxy") {
    return platform === "win32" ? "direct" : "proxy";
  }

  if (platform !== "linux") {
    return "direct";
  }

  return isLibuvPosixSpawnSupported(options?.uvVersion) ? "direct" : "proxy";
}
