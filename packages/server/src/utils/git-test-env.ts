const NULL_GIT_CONFIG_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

const AMBIENT_GIT_ENV_KEYS = [
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_REPLACE_REF_BASE",
] as const;

/**
 * Returns a child-process environment with ambient `GIT_CONFIG_*` and relocating `GIT_*`
 * variables scrubbed, global (`NUL` / `/dev/null`) and system (`GIT_CONFIG_NOSYSTEM="1"`)
 * Git configuration disabled, and interactive prompts suppressed.
 */
export function createIsolatedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of AMBIENT_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = NULL_GIT_CONFIG_PATH;
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/**
 * Scrubs ambient `GIT_CONFIG_*` and relocating `GIT_*` environment variables for test
 * determinism, disabling global (`GIT_CONFIG_GLOBAL=""`) and system (`GIT_CONFIG_NOSYSTEM="1"`)
 * Git configuration so host hooks or includes cannot affect test runs.
 * Uses `""` rather than `/dev/null` or `NUL` because `git-metadata` treats non-empty device
 * paths as unsignable files and disables topology caching.
 * Returns a cleanup callback that restores the original process environment.
 */
export function isolateTestGitEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of AMBIENT_GIT_ENV_KEYS) {
    saved.set(key, key in process.env ? process.env[key] : undefined);
    delete process.env[key];
  }
  process.env.GIT_CONFIG_GLOBAL = "";
  process.env.GIT_CONFIG_NOSYSTEM = "1";

  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}
