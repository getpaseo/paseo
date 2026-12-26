/**
 * Environment variables that carry provider logins, API keys, endpoints, or
 * external config/credential directories. Default test daemons clear these so
 * local runs never read a developer's real credentials or config stores, while
 * preserving PATH and allowing explicit per-test overrides afterward.
 */
export const ISOLATED_TEST_CLEARED_ENV_KEYS = Object.freeze([
  // Anthropic / Claude
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  // OpenAI / Codex / Speech
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_STT_API_KEY",
  "OPENAI_STT_BASE_URL",
  "OPENAI_TTS_API_KEY",
  "OPENAI_TTS_BASE_URL",
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "CODEX_HOME",
  // GitHub / Copilot
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GITHUB_PAT",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "GH_CONFIG_DIR",
  "COPILOT_TOKEN",
  // Cursor
  "CURSOR_ACCESS_TOKEN",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "CURSOR_TOKEN",
  // OpenCode / Pi / OMP
  "OPENCODE_API_KEY",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DB",
  "PI_CODING_AGENT_DIR",
  "PI_CONFIG_DIR",
  "PI_PROFILE",
  "OMP_AUTH_BROKER_TOKEN",
  "OMP_AUTH_BROKER_URL",
  "OMP_PROFILE",
  // Other built-in providers and usage sources
  "OPENROUTER_API_KEY",
  "OPENROUTER_MANAGEMENT_KEY",
  "GROK_API_KEY",
  "GROK_TOKEN",
  "KIMI_API_KEY",
  "KIMI_TOKEN",
  "KIMI_CODE_HOME",
  "MINIMAX_API_KEY",
  "MINIMAX_BASE_URL",
  "ZAI_API_KEY",
  "Z_AI_API_KEY",
  "GLM_API_KEY",
  "MISTRAL_API_KEY",
  "VIBE_HOME",
  "VIBE_TOKEN_STORE",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ANTIGRAVITY_HOME",
  "GOOSE_PATH_ROOT",
  // XDG directories so tools resolve ~/.config, ~/.local/share, etc. under the throwaway HOME
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
]);

function isolateEnvInPlace(targetEnv, home) {
  for (const key of ISOLATED_TEST_CLEARED_ENV_KEYS) {
    delete targetEnv[key];
  }
  targetEnv.HOME = home;
  targetEnv.USERPROFILE = home;
}

/**
 * Returns a copy of `baseEnv` pointed at a throwaway `home` directory with all
 * inherited provider login, API key, and config-dir override variables removed.
 * Preserves `PATH` and all unrelated system environment variables.
 */
export function createIsolatedTestDaemonEnv(baseEnv, home) {
  const next = { ...baseEnv };
  isolateEnvInPlace(next, home);
  return next;
}

/**
 * Applies the same throwaway `home` and blanked provider login isolation
 * directly to `targetEnv` (defaulting to `process.env`) and returns a cleanup
 * function that restores every modified key to its previous state.
 */
export function applyIsolatedTestHomeToProcessEnv(home, targetEnv = process.env) {
  const trackedKeys = ["HOME", "USERPROFILE", ...ISOLATED_TEST_CLEARED_ENV_KEYS];
  const previous = new Map();
  for (const key of trackedKeys) {
    previous.set(key, targetEnv[key]);
  }
  isolateEnvInPlace(targetEnv, home);

  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete targetEnv[key];
      } else {
        targetEnv[key] = value;
      }
    }
  };
}
