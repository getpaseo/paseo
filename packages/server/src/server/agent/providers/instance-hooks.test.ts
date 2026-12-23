import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import {
  CLAUDE_AMBIENT_AUTH,
  CODEX_AMBIENT_AUTH,
  createInstanceFixture,
  launch,
} from "../../test-utils/provider-instance.js";
import { createClaudeInstanceHooks } from "./claude/instance-hooks.js";
import { createCodexInstanceHooks } from "./codex/instance-hooks.js";

const PROVIDERS = [
  {
    baseProvider: "claude",
    createHooks: (userHome: string) =>
      createClaudeInstanceHooks({ env: { CLAUDE_CONFIG_DIR: userHome } }),
    homeVariable: "CLAUDE_CONFIG_DIR",
    ownKey: "ANTHROPIC_AUTH_TOKEN",
    ambient: CLAUDE_AMBIENT_AUTH,
    login: "claude auth login",
  },
  {
    baseProvider: "codex",
    createHooks: (userHome: string) => createCodexInstanceHooks({ env: { CODEX_HOME: userHome } }),
    homeVariable: "CODEX_HOME",
    ownKey: "OPENAI_API_KEY",
    ambient: CODEX_AMBIENT_AUTH,
    login: "codex login",
  },
];

describe.each(PROVIDERS)("which home a $baseProvider instance uses", (provider) => {
  const { homeVariable, ownKey } = provider;
  const directoryKey = provider.baseProvider === "claude" ? "configDir" : "codexHome";
  let fixture: Awaited<ReturnType<typeof createInstanceFixture>>;

  beforeEach(async () => {
    fixture = await createInstanceFixture(provider.baseProvider);
  });

  function instance(override: Parameters<typeof fixture.port>[0] = {}) {
    return fixture.port(override, provider.createHooks(fixture.userHome));
  }

  test("an instance the user configured nothing on launches with the ambient environment", async () => {
    const port = instance({ env: { [ownKey]: "from-config" } });

    await expect(launch(port)).resolves.toEqual({
      env: { [ownKey]: "from-config" },
      unsetEnv: new Set(),
      args: [],
    });
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("an instance with its own directory is cut off from the ambient login", async () => {
    const port = instance({ instanceSettings: { [directoryKey]: { mode: "managed" } } });

    await expect(launch(port)).resolves.toEqual({
      env: { [homeVariable]: fixture.managedPath },
      unsetEnv: new Set(provider.ambient),
      args: [],
    });
    const line = await port.signInCommand();
    expect(line).toContain(`${homeVariable}=`);
    expect(line).toContain(fixture.managedPath);
    expect(line).toContain(provider.login);
  });

  test("Custom signs in without preparing or deleting the user's folder", async () => {
    const chosen = fixture.userHome;
    const port = instance({
      instanceSettings: {
        [directoryKey]: { mode: "custom", path: chosen },
        shareStaticConfig: true,
        baseUrl: "https://gateway.test",
      },
    });
    const runtime = await launch(port);
    expect(runtime.env[homeVariable]).toBe(chosen);
    expect(
      runtime.env[provider.baseProvider === "claude" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL"],
    ).toBe("https://gateway.test");
    expect(await port.signInCommand()).toContain(chosen);
    expect(existsSync(chosen)).toBe(false);
    await mkdir(chosen);
    await port.cleanup();
    expect(existsSync(chosen)).toBe(true);
    expect(existsSync(fixture.managedPath)).toBe(false);
  });

  test.each(["default", "managed", "custom"] as const)(
    "API key and endpoint with %s folder",
    async (mode) => {
      const dir = mode === "custom" ? { mode, path: fixture.userHome } : { mode };
      const baseUrl = "https://gateway.test";
      const port = instance({
        instanceSettings: {
          credentialSource: "api_key",
          baseUrl,
          ...(mode === "default" ? {} : { [directoryKey]: dir }),
        },
      });
      await port.setSecrets({ apiKey: "sk-test" });
      const { env, unsetEnv } = await launch(port);
      const prefix = provider.baseProvider === "claude" ? "ANTHROPIC" : "OPENAI";
      expect(env[prefix + "_API_KEY"]).toBe("sk-test");
      expect(env[prefix + "_BASE_URL"]).toBe(baseUrl);
      const paths = { default: undefined, managed: fixture.managedPath, custom: fixture.userHome };
      expect(env[homeVariable]).toBe(paths[mode]);
      expect(unsetEnv).toEqual(new Set(provider.ambient));
      expect(await port.signInCommand()).toBeUndefined();
      expect(existsSync(fixture.userHome)).toBe(false);
    },
  );

  test("a home in the instance's own env is the one signed in to and left as is", async () => {
    await mkdir(path.join(fixture.userHome, "skills"), { recursive: true });
    const chosen = path.join(fixture.home, "chosen-home");
    const port = instance({
      instanceSettings: { [directoryKey]: { mode: "managed" }, shareStaticConfig: true },
      env: { [homeVariable]: chosen },
    });

    const runtime = await launch(port);
    const line = await port.signInCommand();

    expect(runtime.env[homeVariable]).toBe(chosen);
    expect(line).toContain(chosen);
    expect(line).not.toContain(fixture.managedPath);
    expect(existsSync(chosen)).toBe(false);
    await expect(readdir(fixture.managedPath)).resolves.toEqual([]);
  });

  // Both CLIs read an empty value as unset, which is the user's main account.
  test("an instance with its own directory does not launch with a blank home", async () => {
    const port = instance({
      instanceSettings: { [directoryKey]: { mode: "managed" } },
      env: { [homeVariable]: "" },
    });

    await expect(port.resolveRuntime()).rejects.toThrow(homeVariable);
    await expect(port.signInCommand()).rejects.toThrow(homeVariable);
  });
});
