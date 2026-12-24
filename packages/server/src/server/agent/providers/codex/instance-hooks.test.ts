import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import {
  CODEX_AMBIENT_AUTH,
  createInstanceFixture,
  launch,
} from "../../../test-utils/provider-instance.js";
import { createCodexInstanceHooks } from "./instance-hooks.js";

// File symlinks need a privilege on Windows that a test host may not have.
const isWindows = process.platform === "win32";
const FILE_STORE = 'cli_auth_credentials_store = "file"\n';

/** The `-c key=value` launch arguments as settings, so their order does not matter. */
function overrides(args: readonly string[]): Record<string, unknown> {
  expect(args.filter((_, index) => index % 2 === 0).every((flag) => flag === "-c")).toBe(true);
  return Object.fromEntries(
    args
      .filter((_, index) => index % 2 === 1)
      .map((override) => {
        const separator = override.indexOf("=");
        return [override.slice(0, separator), JSON.parse(override.slice(separator + 1))];
      }),
  );
}

/** What Codex needs to read its key from the environment. */
function apiKeyProvider(baseUrl: string): Record<string, unknown> {
  const provider = "model_providers.paseo:codex-work";
  return {
    model_provider: "paseo:codex-work",
    [`${provider}.name`]: "OpenAI API key",
    [`${provider}.base_url`]: baseUrl,
    [`${provider}.wire_api`]: "responses",
    [`${provider}.env_key`]: "OPENAI_API_KEY",
    [`${provider}.requires_openai_auth`]: false,
  };
}

describe("Codex instance hooks", () => {
  let fixture: Awaited<ReturnType<typeof createInstanceFixture>>;
  let managedPath: string;
  let userHome: string;

  beforeEach(async () => {
    fixture = await createInstanceFixture("codex");
    ({ managedPath, userHome } = fixture);
  });

  function instance(override: Parameters<typeof fixture.port>[0] = {}) {
    return fixture.port(override, createCodexInstanceHooks({ env: { CODEX_HOME: userHome } }));
  }

  const config = () => readFile(path.join(managedPath, "config.toml"), "utf8");

  async function writeConfig(content: string): Promise<void> {
    await fixture.prepareHome();
    await writeFile(path.join(managedPath, "config.toml"), content);
  }

  test("its login is kept in a file inside the directory", async () => {
    await instance({ instanceSettings: { codexHome: { mode: "managed" } } }).resolveRuntime();

    await expect(config()).resolves.toBe(FILE_STORE);
  });

  test("the user's config.toml keeps its content and gets the setting once", async () => {
    const written = '# mine\nmodel = "gpt-5"\n\n[projects."/work"]\ntrust_level = "trusted"\n';
    await writeConfig(`\uFEFF${written}`);

    await instance({ instanceSettings: { codexHome: { mode: "managed" } } }).resolveRuntime();
    await instance({ instanceSettings: { codexHome: { mode: "managed" } } }).resolveRuntime();

    await expect(config()).resolves.toBe(FILE_STORE + written);
  });

  test("a credential store the user chose is left alone", async () => {
    const chosen = 'model = "gpt-5"\ncli_auth_credentials_store = "keyring"\n';
    await writeConfig(chosen);

    await instance({ instanceSettings: { codexHome: { mode: "managed" } } }).resolveRuntime();

    await expect(config()).resolves.toBe(chosen);
  });

  test("an API key instance points Codex at the key, so it needs no ChatGPT login", async () => {
    const port = instance({ instanceSettings: { credentialSource: "api_key" } });
    await port.setSecrets({ apiKey: "sk-openai" });

    const runtime = await launch(port);

    expect(runtime.env).toEqual({ OPENAI_API_KEY: "sk-openai" });
    expect(runtime.unsetEnv).toEqual(new Set(CODEX_AMBIENT_AUTH));
    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://api.openai.com/v1"));
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("an API key instance with a gateway sends its key there", async () => {
    const port = instance({
      instanceSettings: {
        codexHome: { mode: "managed" },
        credentialSource: "api_key",
        baseUrl: "https://gateway.test/",
      },
    });
    await port.setSecrets({ apiKey: "sk-gateway" });

    const runtime = await launch(port);

    expect(runtime.env).toEqual({
      CODEX_HOME: managedPath,
      OPENAI_API_KEY: "sk-gateway",
      OPENAI_BASE_URL: "https://gateway.test/",
    });
    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://gateway.test/v1"));
    expect(runtime.args.join(" ")).not.toContain("sk-gateway");
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("the gateway in the instance's own env wins over the setting", async () => {
    const port = instance({
      instanceSettings: { credentialSource: "api_key", baseUrl: "https://setting.test/v1" },
      env: { OPENAI_BASE_URL: "https://env.test/v1" },
    });
    await port.setSecrets({ apiKey: "sk" });

    const runtime = await launch(port);

    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://env.test/v1"));
  });

  test("an API key instance with nothing entered launches Codex with no key", async () => {
    const port = instance({ instanceSettings: { credentialSource: "api_key" } });

    // Codex owns its login and reports the missing variable itself.
    const runtime = await launch(port);

    expect(runtime.env).toEqual({});
    expect(runtime.unsetEnv).toEqual(new Set(CODEX_AMBIENT_AUTH));
    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://api.openai.com/v1"));
  });

  async function writeUserHome(): Promise<void> {
    for (const directory of ["skills", "rules", "sessions", "plugins"]) {
      await mkdir(path.join(userHome, directory), { recursive: true });
    }
    for (const file of [
      "AGENTS.md",
      "config.toml",
      "auth.json",
      "state_5.sqlite",
      "logs_2.sqlite",
    ]) {
      await writeFile(path.join(userHome, file), file);
    }
  }

  test.skipIf(isWindows)(
    "sharing static config links instructions and skills, never state or credentials",
    async () => {
      await writeUserHome();

      await instance({
        instanceSettings: { codexHome: { mode: "managed" }, shareStaticConfig: true },
      }).resolveRuntime();

      const entries = (await readdir(managedPath)).sort();
      expect(entries).toEqual(["AGENTS.md", "config.toml", "rules", "skills"]);
      const linked = await Promise.all(
        entries.map(async (entry) => (await lstat(path.join(managedPath, entry))).isSymbolicLink()),
      );
      expect(linked).toEqual([true, false, true, true]);
      await expect(config()).resolves.toBe(FILE_STORE);
    },
  );

  test("nothing is shared until the user asks", async () => {
    await writeUserHome();

    await instance({ instanceSettings: { codexHome: { mode: "managed" } } }).resolveRuntime();

    await expect(readdir(managedPath)).resolves.toEqual(["config.toml"]);
  });
});
