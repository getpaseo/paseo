import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import {
  CLAUDE_AMBIENT_AUTH,
  createInstanceFixture,
  launch,
} from "../../../test-utils/provider-instance.js";
import { createClaudeInstanceHooks, type ClaudeInstanceHookOptions } from "./instance-hooks.js";

// File symlinks need a privilege on Windows that a test host may not have.
const isWindows = process.platform === "win32";
describe("Claude instance hooks", () => {
  let fixture: Awaited<ReturnType<typeof createInstanceFixture>>;
  let managedPath: string;
  let userConfigDir: string;

  beforeEach(async () => {
    fixture = await createInstanceFixture("claude");
    ({ managedPath, userHome: userConfigDir } = fixture);
  });

  function instance(
    override: Parameters<typeof fixture.port>[0] = {},
    options: ClaudeInstanceHookOptions = {},
  ) {
    return fixture.port(
      override,
      createClaudeInstanceHooks({ env: { CLAUDE_CONFIG_DIR: userConfigDir }, ...options }),
    );
  }

  test("the sign-in command chooses where the login is stored, whatever the terminal exports", async () => {
    const line = await instance({
      instanceSettings: { configDir: { mode: "managed" } },
    }).signInCommand();

    expect(line).toContain(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${managedPath}`);
  });

  test("a config directory in the instance's own env also holds the login", async () => {
    const chosen = path.join(fixture.home, "chosen-claude");

    const line = await instance({
      instanceSettings: { configDir: { mode: "managed" } },
      env: { CLAUDE_CONFIG_DIR: chosen },
    }).signInCommand();

    expect(line).toContain(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${chosen}`);
  });

  test("a login store in the instance's own env is the one signed in to and launched with", async () => {
    const chosen = path.join(fixture.home, "chosen-store");
    const port = instance({
      instanceSettings: { configDir: { mode: "managed" } },
      env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: chosen },
    });

    const runtime = await launch(port);
    const line = await port.signInCommand();

    expect(runtime.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(chosen);
    expect(line).toContain(`CLAUDE_CONFIG_DIR=${managedPath}`);
    expect(line).toContain(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${chosen}`);
  });

  // An empty store is the main account's, the same as an empty config directory.
  test("an instance with its own directory does not launch with a blank login store", async () => {
    const port = instance({
      instanceSettings: { configDir: { mode: "managed" } },
      env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" },
    });

    await expect(port.resolveRuntime()).rejects.toThrow("CLAUDE_SECURESTORAGE_CONFIG_DIR");
    await expect(port.signInCommand()).rejects.toThrow("CLAUDE_SECURESTORAGE_CONFIG_DIR");
  });

  test("an API key instance sends its key to the configured endpoint", async () => {
    const port = instance({
      instanceSettings: {
        credentialSource: "api_key",
        baseUrl: " https://api.z.ai/api/anthropic ",
      },
    });
    await port.setSecrets({ apiKey: "sk-zai" });

    await expect(launch(port)).resolves.toEqual({
      env: { ANTHROPIC_API_KEY: "sk-zai", ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
      unsetEnv: new Set(CLAUDE_AMBIENT_AUTH),
      args: [],
    });
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("an API key instance without an endpoint keeps Anthropic's", async () => {
    const port = instance({
      instanceSettings: { configDir: { mode: "managed" }, credentialSource: "api_key" },
    });
    await port.setSecrets({ apiKey: "sk-ant" });

    const runtime = await launch(port);

    expect(runtime.env).toEqual({ CLAUDE_CONFIG_DIR: managedPath, ANTHROPIC_API_KEY: "sk-ant" });
    expect(runtime.unsetEnv).toEqual(new Set(CLAUDE_AMBIENT_AUTH));
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("an OAuth token instance launches with its token only", async () => {
    const port = instance({ instanceSettings: { credentialSource: "oauth_token" } });
    await port.setSecrets({ oauthToken: "sk-oauth", apiKey: "sk-left-over" });

    await expect(launch(port)).resolves.toEqual({
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-oauth" },
      unsetEnv: new Set(CLAUDE_AMBIENT_AUTH),
      args: [],
    });
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test.each(["api_key", "oauth_token"])(
    "%s with nothing entered launches the CLI with no credential",
    async (credentialSource) => {
      const port = instance({ instanceSettings: { credentialSource } });

      // The CLI owns its login and says so itself when it has none.
      await expect(launch(port)).resolves.toEqual({
        env: {},
        unsetEnv: new Set(CLAUDE_AMBIENT_AUTH),
        args: [],
      });
    },
  );

  /** The login Claude would use: the one in the store it is pointed at, or in its config folder. */
  function launchedLogin(env: Record<string, string>): string {
    const store = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR ?? userConfigDir;
    return path.join(store, ".credentials.json");
  }

  describe.each(["api_key", "oauth_token"])(
    "%s with nothing entered and a Base URL",
    (credentialSource) => {
      const baseUrl = "https://gateway.test";

      beforeEach(async () => {
        await mkdir(userConfigDir, { recursive: true });
        await writeFile(path.join(userConfigDir, ".credentials.json"), "main login");
      });

      test.each([
        ["the setting", { instanceSettings: { credentialSource, baseUrl } }],
        [
          "the instance's env",
          { instanceSettings: { credentialSource }, env: { ANTHROPIC_BASE_URL: baseUrl } },
        ],
      ])("launches with no stored login to a Base URL from %s", async (_, override) => {
        const { env } = await launch(instance(override));

        expect(env.ANTHROPIC_BASE_URL).toBe(baseUrl);
        expect(existsSync(launchedLogin(env))).toBe(false);
      });

      test("keeps a login signed in to its own folder away from the Base URL too", async () => {
        await mkdir(managedPath, { recursive: true });
        const chosen = path.join(fixture.home, "chosen-claude");
        await mkdir(chosen);
        await writeFile(path.join(chosen, ".credentials.json"), "other login");

        const { env } = await launch(
          instance({
            instanceSettings: {
              configDir: { mode: "custom", path: chosen },
              credentialSource,
              baseUrl,
            },
          }),
        );

        expect(env.CLAUDE_CONFIG_DIR).toBe(chosen);
        expect(existsSync(launchedLogin(env))).toBe(false);
      });
    },
  );

  async function writeUserConfig(): Promise<void> {
    for (const directory of ["skills", "commands", "agents", "rules", "projects"]) {
      await mkdir(path.join(userConfigDir, directory), { recursive: true });
    }
    for (const file of ["CLAUDE.md", "settings.json", ".credentials.json", ".claude.json"]) {
      await writeFile(path.join(userConfigDir, file), file);
    }
  }

  test.skipIf(isWindows)(
    "sharing static config links instructions and skills, never state or credentials",
    async () => {
      await writeUserConfig();

      await instance({
        instanceSettings: { configDir: { mode: "managed" }, shareStaticConfig: true },
      }).resolveRuntime();

      const entries = (await readdir(managedPath)).sort();
      expect(entries).toEqual(["CLAUDE.md", "agents", "commands", "rules", "skills"]);
      for (const entry of entries) {
        expect((await lstat(path.join(managedPath, entry))).isSymbolicLink()).toBe(true);
      }
    },
  );

  test("nothing is shared until the user asks", async () => {
    await writeUserConfig();

    await instance({ instanceSettings: { configDir: { mode: "managed" } } }).resolveRuntime();

    await expect(readdir(managedPath)).resolves.toEqual([]);
  });

  function keychain(failure?: number) {
    const calls: string[][] = [];
    return {
      calls,
      runSecurity: async (args: string[]) => {
        calls.push(args);
        if (failure !== undefined) throw Object.assign(new Error("security"), { code: failure });
      },
    };
  }

  test.each(["managed", "custom"])("OAuth token with %s folder", async (mode) => {
    const { calls, runSecurity } = keychain();
    const configDir = mode === "custom" ? { mode, path: userConfigDir } : { mode };
    const port = instance(
      {
        instanceSettings: {
          configDir,
          credentialSource: "oauth_token",
          baseUrl: "https://gateway.test",
        },
      },
      { platform: "darwin", runSecurity },
    );
    await port.setSecrets({ oauthToken: "token" });
    expect((await launch(port)).env).toEqual({
      CLAUDE_CONFIG_DIR: mode === "custom" ? userConfigDir : managedPath,
      CLAUDE_CODE_OAUTH_TOKEN: "token",
      ANTHROPIC_BASE_URL: "https://gateway.test",
    });
    await port.cleanup();
    expect(calls).toHaveLength(mode === "managed" ? 1 : 0);
  });
  test("removing an instance on macOS deletes the Keychain entry Claude keyed to its directory", async () => {
    const { calls, runSecurity } = keychain();
    const hooks = createClaudeInstanceHooks({ platform: "darwin", runSecurity });

    // A decomposed "é" in the path: Claude hashes the composed form.
    await hooks.cleanupInstance?.(
      {
        id: fixture.id,
        baseProvider: "claude",
        directories: {},
        managedDirPath: "/Users/Jose\u0301/.paseo/providers/claude-work",
        settings: { credentialSource: "cli_login", shareStaticConfig: false },
        secrets: {},
        env: {},
      },
      { env: {}, unsetEnv: [], args: [] },
    );

    // The same name the Claude usage plugin's tests expect for this directory.
    expect(calls).toEqual([["delete-generic-password", "-s", "Claude Code-credentials-4f13ce40"]]);
  });

  test.each(["default", "custom"])(
    "removal after switching from Managed to %s deletes only the owned login",
    async (mode) => {
      const { calls, runSecurity } = keychain();
      const options = { platform: "darwin", runSecurity } as const;
      await instance(
        { instanceSettings: { configDir: { mode: "managed" } } },
        options,
      ).signInCommand();
      const settings =
        mode === "custom" ? { configDir: { mode: "custom", path: userConfigDir } } : {};
      const switched = instance({ instanceSettings: settings }, options);
      await switched.resolveRuntime();
      await switched.cleanup();
      const digest = createHash("sha256")
        .update(managedPath.normalize("NFC"))
        .digest("hex")
        .slice(0, 8);
      expect(calls).toEqual([
        ["delete-generic-password", "-s", "Claude Code-credentials-" + digest],
      ]);
      expect(existsSync(managedPath)).toBe(false);
    },
  );

  test("a refused managed folder never gives Paseo ownership of a custom login", async () => {
    const { calls, runSecurity } = keychain();
    await mkdir(managedPath, { recursive: true });
    const port = instance(
      { instanceSettings: { configDir: { mode: "managed" } } },
      { platform: "darwin", runSecurity },
    );
    await expect(port.resolveRuntime()).rejects.toMatchObject({ code: "EEXIST" });
    await port.cleanup();
    expect(calls).toEqual([]);
    expect(existsSync(managedPath)).toBe(true);
  });

  test("an instance that never signed in is removed without complaint", async () => {
    const { runSecurity } = keychain(44);
    const port = instance(
      { instanceSettings: { configDir: { mode: "managed" } } },
      { platform: "darwin", runSecurity },
    );
    await port.resolveRuntime();

    await expect(port.cleanup()).resolves.toBeUndefined();
  });

  test("a Keychain that refuses the deletion is reported, and the instance is still removed", async () => {
    const { runSecurity } = keychain(51);
    const port = instance(
      { instanceSettings: { configDir: { mode: "managed" } } },
      { platform: "darwin", runSecurity },
    );
    await port.resolveRuntime();

    await expect(port.cleanup()).rejects.toThrow("security");
    expect(existsSync(managedPath)).toBe(false);
  });

  test.each([
    ["linux", true],
    ["darwin", undefined],
  ] as const)(
    "removal leaves the Keychain alone (%s, directory: %s)",
    async (platform, ownDirectory) => {
      const { calls, runSecurity } = keychain();
      const port = instance(
        { instanceSettings: ownDirectory ? { configDir: { mode: "managed" } } : {} },
        { platform, runSecurity },
      );
      await port.resolveRuntime();

      await port.cleanup();

      expect(calls).toEqual([]);
    },
  );
});
