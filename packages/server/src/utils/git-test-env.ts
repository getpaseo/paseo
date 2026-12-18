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
 * Scrubs ambient `GIT_CONFIG_*` and relocating `GIT_*` environment variables for test
 * determinism, disabling global (`GIT_CONFIG_GLOBAL=""`) and system (`GIT_CONFIG_NOSYSTEM="1"`)
 * Git configuration so host hooks or includes cannot affect test runs.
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
