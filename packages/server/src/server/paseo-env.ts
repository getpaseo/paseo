import path from "node:path";

const PASEO_NODE_ENV = "PASEO_NODE_ENV";
const ELECTRON_RUN_AS_NODE = "ELECTRON_RUN_AS_NODE";
const WINDOWS_NO_DEFAULT_CWD_IN_EXE_PATH = "NoDefaultCurrentDirectoryInExePath";

const RUNTIME_CONTROL_ENV_KEYS = [
  PASEO_NODE_ENV,
  "PASEO_DESKTOP_MANAGED",
  "PASEO_SUPERVISED",
  ELECTRON_RUN_AS_NODE,
  "ELECTRON_NO_ATTACH_CONSOLE",
  "ESBUILD_BINARY_PATH",
] as const;

const APPIMAGE_RUNTIME_ENV_KEYS = [
  "APPIMAGE",
  "APPDIR",
  "ARGV0",
  "OWD",
  "APPIMAGE_LIBRARY_PATH",
] as const;

const APPIMAGE_PATH_LIST_VARS = [
  { key: "PATH", splitRegex: /:/ },
  { key: "LD_LIBRARY_PATH", splitRegex: /[:;]/ },
  { key: "XDG_DATA_DIRS", splitRegex: /:/ },
  { key: "GSETTINGS_SCHEMA_DIR", splitRegex: /:/ },
] as const;

export type PaseoNodeEnv = "development" | "production" | "test";
export type ProcessEnvRecord = Record<string, string | undefined>;
export type ExternalProcessEnv = NodeJS.ProcessEnv & Record<string, string>;

function normalizeAppDir(rawAppDir: string | undefined): string | null {
  if (!rawAppDir) return null;
  const normalized = path.posix.normalize(rawAppDir).replace(/\/+$/, "");
  return normalized.startsWith("/") ? normalized : null;
}

function isAppDirPathSegment(segment: string, appDir: string): boolean {
  if (!segment.startsWith("/")) return false;
  const normalized = path.posix.normalize(segment).replace(/\/+$/, "");
  return normalized === appDir || normalized.startsWith(`${appDir}/`);
}

function stripAppDirSegments(
  value: string,
  appDir: string,
  splitRegex: RegExp,
): string | undefined {
  const segments = value.split(splitRegex);
  const filtered = segments.filter((segment) => !isAppDirPathSegment(segment, appDir));
  if (filtered.length === segments.length) {
    return value.length === 0 ? undefined : value;
  }
  const joined = filtered.join(":");
  return joined.length === 0 ? undefined : joined;
}

/**
 * Remove Linux AppImage runtime variables and `$APPDIR` path-list entries from a
 * child environment object without touching Electron main's own `process.env`.
 */
export function stripAppImageRuntimeEnv(
  env: ProcessEnvRecord,
  options?: { platform?: NodeJS.Platform },
): void {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux") return;
  if (!env.APPIMAGE && !env.APPDIR) return;

  const appDir = normalizeAppDir(env.APPDIR);

  for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
    delete env[key];
  }

  if (!appDir) return;

  for (const { key, splitRegex } of APPIMAGE_PATH_LIST_VARS) {
    const value = env[key];
    if (typeof value !== "string") continue;
    const scrubbed = stripAppDirSegments(value, appDir, splitRegex);
    if (scrubbed === undefined) {
      delete env[key];
    } else {
      env[key] = scrubbed;
    }
  }
}

/** Keep Linux launcher metadata in the desktop process that owns it. */
export function stripLinuxDesktopRuntimeEnv(
  env: ProcessEnvRecord,
  options?: { platform?: NodeJS.Platform },
): void {
  const platform = options?.platform ?? process.platform;
  if (platform !== "linux") return;

  if (env.CHROME_DESKTOP === "Paseo.desktop" || env.CHROME_DESKTOP === "paseo-desktop.desktop") {
    delete env.CHROME_DESKTOP;
  }
  delete env.PASEO_DESKTOP_SANDBOX_REASON;
  stripAppImageRuntimeEnv(env, { platform });
}

export const AGENT_IDENTITY_ENV = {
  agentId: "PASEO_AGENT_ID",
  agentCwd: "PASEO_AGENT_CWD",
  workspaceId: "PASEO_WORKSPACE_ID",
} as const;

export const AGENT_IDENTITY_ENV_KEYS: ReadonlySet<string> = new Set(
  Object.values(AGENT_IDENTITY_ENV),
);

/** Remove per-agent Paseo identity variables before sharing a launch env outside that agent. */
export function stripAgentIdentityEnv(
  env: Readonly<Record<string, string>>,
  options?: { platform?: NodeJS.Platform },
): Record<string, string> {
  const caseInsensitive = (options?.platform ?? process.platform) === "win32";
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    const normalized = caseInsensitive ? key.toUpperCase() : key;
    if (!AGENT_IDENTITY_ENV_KEYS.has(normalized)) {
      next[key] = value;
    }
  }
  return next;
}

/**
 * Set `NoDefaultCurrentDirectoryInExePath=1` on Windows unless the environment
 * already defines it (under any case).
 */
export function applyWindowsNoDefaultCurrentDirectoryInExePath(
  env: ProcessEnvRecord,
  options?: { platform?: NodeJS.Platform },
): void {
  if ((options?.platform ?? process.platform) !== "win32") return;
  const hasExplicitValue = Object.keys(env).some(
    (key) =>
      key.toLowerCase() === WINDOWS_NO_DEFAULT_CWD_IN_EXE_PATH.toLowerCase() &&
      env[key] !== undefined,
  );
  if (!hasExplicitValue) {
    env[WINDOWS_NO_DEFAULT_CWD_IN_EXE_PATH] = "1";
  }
}

function buildInternalProcessEnv<T extends ProcessEnvRecord>(baseEnv: T): T {
  return { ...baseEnv };
}

export function mergeProcessEnv(
  baseEnv: ProcessEnvRecord,
  overlays: readonly ProcessEnvRecord[],
  platform: NodeJS.Platform = process.platform,
): ProcessEnvRecord {
  if (platform !== "win32") {
    return Object.assign({}, baseEnv, ...overlays);
  }
  const merged: ProcessEnvRecord = {};
  const keyByLower = new Map<string, string>();
  for (const layer of [baseEnv, ...overlays]) {
    for (const [key, value] of Object.entries(layer)) {
      const lower = key.toLowerCase();
      const previousKey = keyByLower.get(lower);
      if (previousKey !== undefined && previousKey !== key) {
        delete merged[previousKey];
      }
      merged[key] = value;
      keyByLower.set(lower, key);
    }
  }
  return merged;
}

function buildExternalProcessEnv(
  baseEnv: ProcessEnvRecord,
  overlays: ProcessEnvRecord[],
): ExternalProcessEnv {
  const sanitized = mergeProcessEnv(baseEnv, overlays);
  for (const key of RUNTIME_CONTROL_ENV_KEYS) {
    delete sanitized[key];
  }
  stripLinuxDesktopRuntimeEnv(sanitized);
  for (const [key, value] of Object.entries(sanitized)) {
    if (value === undefined) {
      delete sanitized[key];
    }
  }
  return sanitized as ExternalProcessEnv;
}

export function createPaseoInternalEnv(baseEnv: ProcessEnvRecord): NodeJS.ProcessEnv {
  return buildInternalProcessEnv(baseEnv) as NodeJS.ProcessEnv;
}

export function createExternalProcessEnv(
  baseEnv: ProcessEnvRecord,
  ...overlays: ProcessEnvRecord[]
): ExternalProcessEnv {
  return buildExternalProcessEnv(baseEnv, overlays);
}

export function createExternalCommandProcessEnv(
  _command: string,
  baseEnv: ProcessEnvRecord,
  ...overlays: ProcessEnvRecord[]
): ExternalProcessEnv {
  // Deprecated command parameter: retained while callers migrate to createExternalProcessEnv.
  return buildExternalProcessEnv(baseEnv, overlays);
}

// `baseEnv` is the child's whole environment: keys a caller removed from it must not
// come back from the daemon's own process.env.
export function buildSelfNodeCommand(
  args: string[],
  baseEnv: ProcessEnvRecord = process.env,
): {
  command: string;
  args: string[];
  env: ExternalProcessEnv;
} {
  const env = buildExternalProcessEnv(baseEnv, []);
  env[ELECTRON_RUN_AS_NODE] = "1";
  return {
    command: process.execPath,
    args,
    env,
  };
}

export function resolvePaseoNodeEnv(env: NodeJS.ProcessEnv): PaseoNodeEnv | undefined {
  const value = env[PASEO_NODE_ENV];
  return value === "development" || value === "production" || value === "test" ? value : undefined;
}
