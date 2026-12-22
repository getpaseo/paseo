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
    const port = instance({ instanceDir: true });

    await expect(launch(port)).resolves.toEqual({
      env: { [homeVariable]: fixture.instanceDir },
      unsetEnv: new Set(provider.ambient),
      args: [],
    });
    const line = await port.signInCommand();
    expect(line).toContain(`${homeVariable}=`);
    expect(line).toContain(fixture.instanceDir);
    expect(line).toContain(provider.login);
  });

  test("a home in the instance's own env is the one signed in to and left as is", async () => {
    await mkdir(path.join(fixture.userHome, "skills"), { recursive: true });
    const chosen = path.join(fixture.home, "chosen-home");
    const port = instance({
      instanceDir: true,
      instanceSettings: { shareStaticConfig: true },
      env: { [homeVariable]: chosen },
    });

    const runtime = await launch(port);
    const line = await port.signInCommand();

    expect(runtime.env[homeVariable]).toBe(chosen);
    expect(line).toContain(chosen);
    expect(line).not.toContain(fixture.instanceDir);
    expect(existsSync(chosen)).toBe(false);
    await expect(readdir(fixture.instanceDir)).resolves.toEqual([]);
  });

  // Both CLIs read an empty value as unset, which is the user's main account.
  test("an instance with its own directory does not launch with a blank home", async () => {
    const port = instance({ instanceDir: true, env: { [homeVariable]: "" } });

    await expect(port.resolveRuntime()).rejects.toThrow(homeVariable);
    await expect(port.signInCommand()).rejects.toThrow(homeVariable);
  });
});
