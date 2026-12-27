import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ISOLATED_TEST_CLEARED_ENV_KEYS,
  applyIsolatedTestHomeToProcessEnv,
  createIsolatedTestDaemonEnv,
} from "./isolated-daemon-env.mjs";

// Maintained independently of ISOLATED_TEST_CLEARED_ENV_KEYS so accidentally
// dropping a critical credential or config-dir variable fails regression tests.
const REPRESENTATIVE_PROTECTED_ENV_VARS: Record<string, string> = {
  ANTHROPIC_API_KEY: "real-anthropic-key",
  ANTHROPIC_AUTH_TOKEN: "real-anthropic-token",
  CLAUDE_CODE_OAUTH_TOKEN: "real-claude-oauth",
  CLAUDE_CONFIG_DIR: "/real/.claude",
  OPENAI_API_KEY: "real-openai-key",
  CODEX_API_KEY: "real-codex-key",
  CODEX_HOME: "/real/.codex",
  GH_TOKEN: "real-gh-token",
  GITHUB_TOKEN: "real-github-token",
  GH_CONFIG_DIR: "/real/.config/gh",
  COPILOT_TOKEN: "real-copilot-token",
  OPENROUTER_API_KEY: "real-openrouter-key",
  OPENCODE_CONFIG: "/real/opencode.json",
  OPENCODE_CONFIG_CONTENT: '{"provider":{"openai":{"options":{"apiKey":"secret"}}}}',
  OPENCODE_CONFIG_DIR: "/real/.config/opencode",
  PI_CODING_AGENT_DIR: "/real/.pi",
  XDG_CONFIG_HOME: "/real/.config",
  XDG_DATA_HOME: "/real/.local/share",
};

describe("isolated test daemon env", () => {
  it("isolates the default server vitest process to a throwaway HOME under tmpdir", () => {
    const resolvedTmp = path.resolve(tmpdir());
    const resolvedHome = path.resolve(homedir());

    expect(resolvedHome.startsWith(`${resolvedTmp}${path.sep}`)).toBe(true);
    expect(path.basename(resolvedHome)).toMatch(/^paseo-server-test-home-/);
    expect(process.env.HOME).toBe(process.env.USERPROFILE);
    for (const key of Object.keys(REPRESENTATIVE_PROTECTED_ENV_VARS)) {
      expect(process.env[key]).toBeUndefined();
    }
    for (const key of ISOLATED_TEST_CLEARED_ENV_KEYS) {
      expect(process.env[key]).toBeUndefined();
    }
  });

  it("points HOME and USERPROFILE at the throwaway home, clears provider logins, and preserves PATH", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/real/home",
      USERPROFILE: "C:\\Users\\real",
      UNRELATED_FLAG: "keep-me",
      ...Object.fromEntries(ISOLATED_TEST_CLEARED_ENV_KEYS.map((key) => [key, `secret-${key}`])),
      ...REPRESENTATIVE_PROTECTED_ENV_VARS,
    };

    const isolated = createIsolatedTestDaemonEnv(baseEnv, "/tmp/throwaway-home");

    expect(isolated.HOME).toBe("/tmp/throwaway-home");
    expect(isolated.USERPROFILE).toBe("/tmp/throwaway-home");
    expect(isolated.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(isolated.UNRELATED_FLAG).toBe("keep-me");
    for (const key of Object.keys(REPRESENTATIVE_PROTECTED_ENV_VARS)) {
      expect(isolated[key]).toBeUndefined();
      expect(key in isolated).toBe(false);
    }
    for (const key of ISOLATED_TEST_CLEARED_ENV_KEYS) {
      expect(isolated[key]).toBeUndefined();
      expect(key in isolated).toBe(false);
    }
    // Never mutates the caller's base environment.
    expect(baseEnv.HOME).toBe("/real/home");
    expect(baseEnv.CODEX_HOME).toBe("/real/.codex");
    expect(baseEnv.OPENCODE_CONFIG_CONTENT).toBe(
      REPRESENTATIVE_PROTECTED_ENV_VARS.OPENCODE_CONFIG_CONTENT,
    );
  });

  it("mutates target env in place and restores every touched key on cleanup", () => {
    const target: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/real/home",
      ...REPRESENTATIVE_PROTECTED_ENV_VARS,
    };
    const expectedAfterRestore = { ...target };

    const restore = applyIsolatedTestHomeToProcessEnv("/tmp/vitest-home", target);

    expect(target.HOME).toBe("/tmp/vitest-home");
    expect(target.USERPROFILE).toBe("/tmp/vitest-home");
    expect(target.PATH).toBe("/usr/bin");
    for (const key of Object.keys(REPRESENTATIVE_PROTECTED_ENV_VARS)) {
      expect(target[key]).toBeUndefined();
      expect(key in target).toBe(false);
    }

    restore();

    expect(target).toEqual(expectedAfterRestore);
  });
});
