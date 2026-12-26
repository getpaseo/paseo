import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ISOLATED_TEST_CLEARED_ENV_KEYS,
  applyIsolatedTestHomeToProcessEnv,
  createIsolatedTestDaemonEnv,
} from "./isolated-daemon-env.mjs";

describe("isolated test daemon env", () => {
  it("isolates the default server vitest process to a throwaway HOME under tmpdir", () => {
    const resolvedTmp = path.resolve(tmpdir());
    const resolvedHome = path.resolve(homedir());

    expect(resolvedHome.startsWith(`${resolvedTmp}${path.sep}`)).toBe(true);
    expect(path.basename(resolvedHome)).toMatch(/^paseo-server-test-home-/);
    expect(process.env.HOME).toBe(process.env.USERPROFILE);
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
    };

    const isolated = createIsolatedTestDaemonEnv(baseEnv, "/tmp/throwaway-home");

    expect(isolated.HOME).toBe("/tmp/throwaway-home");
    expect(isolated.USERPROFILE).toBe("/tmp/throwaway-home");
    expect(isolated.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(isolated.UNRELATED_FLAG).toBe("keep-me");
    for (const key of ISOLATED_TEST_CLEARED_ENV_KEYS) {
      expect(isolated[key]).toBeUndefined();
      expect(key in isolated).toBe(false);
    }
    // Never mutates the caller's base environment.
    expect(baseEnv.HOME).toBe("/real/home");
    expect(baseEnv.ANTHROPIC_API_KEY).toBe("secret-ANTHROPIC_API_KEY");
  });

  it("mutates target env in place and restores every touched key on cleanup", () => {
    const target: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/real/home",
      ANTHROPIC_API_KEY: "real-anthropic",
      OPENAI_API_KEY: "real-openai",
      GH_TOKEN: "real-gh",
      XDG_CONFIG_HOME: "/real/config",
    };

    const restore = applyIsolatedTestHomeToProcessEnv("/tmp/vitest-home", target);

    expect(target.HOME).toBe("/tmp/vitest-home");
    expect(target.USERPROFILE).toBe("/tmp/vitest-home");
    expect(target.PATH).toBe("/usr/bin");
    expect(target.ANTHROPIC_API_KEY).toBeUndefined();
    expect(target.OPENAI_API_KEY).toBeUndefined();
    expect(target.GH_TOKEN).toBeUndefined();
    expect(target.XDG_CONFIG_HOME).toBeUndefined();

    restore();

    expect(target).toEqual({
      PATH: "/usr/bin",
      HOME: "/real/home",
      ANTHROPIC_API_KEY: "real-anthropic",
      OPENAI_API_KEY: "real-openai",
      GH_TOKEN: "real-gh",
      XDG_CONFIG_HOME: "/real/config",
    });
  });
});
