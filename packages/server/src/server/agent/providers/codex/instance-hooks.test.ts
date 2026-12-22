import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";

import { createTempDir } from "../../../../test-utils/temp-dir.js";
import {
  createInProcessInstancePort,
  createProviderInstanceStorage,
  type ProviderInstancePort,
  type ProviderInstanceStorage,
} from "../../provider-instances/index.js";
import { createCodexInstanceHooks } from "./instance-hooks.js";

const ID = "codex-work";
// File symlinks need a privilege on Windows that a test host may not have.
const isWindows = process.platform === "win32";
const AMBIENT = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"];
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
  const provider = `model_providers.paseo:${ID}`;
  return {
    model_provider: `paseo:${ID}`,
    [`${provider}.name`]: "OpenAI API key",
    [`${provider}.base_url`]: baseUrl,
    [`${provider}.wire_api`]: "responses",
    [`${provider}.env_key`]: "OPENAI_API_KEY",
    [`${provider}.requires_openai_auth`]: false,
  };
}

/** What a launch gets. The order of the removed names means nothing. */
async function launch(port: ProviderInstancePort) {
  const runtime = await port.resolveRuntime();
  return { ...runtime, unsetEnv: new Set(runtime.unsetEnv) };
}

describe("Codex instance hooks", () => {
  let home: string;
  let instanceDir: string;
  let userHome: string;
  let storage: ProviderInstanceStorage;

  beforeEach(async () => {
    home = await createTempDir("codex-instance-");
    userHome = path.join(home, "user-codex");
    storage = createProviderInstanceStorage({ paseoHome: home });
    instanceDir = storage.directoryPath(ID);
  });

  function instance(
    override: {
      instanceDir?: true;
      instanceSettings?: Record<string, string | boolean>;
      env?: Record<string, string>;
    } = {},
  ) {
    return createInProcessInstancePort({
      id: ID,
      baseProvider: "codex",
      override,
      storage,
      hooks: createCodexInstanceHooks({ env: { CODEX_HOME: userHome } }),
    });
  }

  const config = () => readFile(path.join(instanceDir, "config.toml"), "utf8");

  async function writeConfig(content: string): Promise<void> {
    await mkdir(instanceDir, { recursive: true });
    await writeFile(path.join(instanceDir, "config.toml"), content);
  }

  test("an instance the user configured nothing on launches with the ambient environment", async () => {
    const port = instance({ env: { OPENAI_API_KEY: "from-config" } });

    await expect(launch(port)).resolves.toEqual({
      env: { OPENAI_API_KEY: "from-config" },
      unsetEnv: new Set(),
      args: [],
    });
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("an instance with its own directory is cut off from the ambient login", async () => {
    const port = instance({ instanceDir: true });

    await expect(launch(port)).resolves.toEqual({
      env: { CODEX_HOME: instanceDir },
      unsetEnv: new Set(AMBIENT),
      args: [],
    });
    const line = await port.signInCommand();
    expect(line).toContain("CODEX_HOME=");
    expect(line).toContain(instanceDir);
    expect(line).toContain("codex login");
  });

  test("a Codex home in the instance's own env is the one signed in to and left as is", async () => {
    await writeUserHome();
    const chosen = path.join(home, "chosen-codex");
    const port = instance({
      instanceDir: true,
      instanceSettings: { shareStaticConfig: true },
      env: { CODEX_HOME: chosen },
    });

    const runtime = await launch(port);
    const line = await port.signInCommand();

    expect(runtime.env.CODEX_HOME).toBe(chosen);
    expect(line).toContain(chosen);
    expect(line).not.toContain(instanceDir);
    expect(existsSync(chosen)).toBe(false);
    await expect(readdir(instanceDir)).resolves.toEqual([]);
  });

  test("its login is kept in a file inside the directory", async () => {
    await instance({ instanceDir: true }).resolveRuntime();

    await expect(config()).resolves.toBe(FILE_STORE);
  });

  test("the user's config.toml keeps its content and gets the setting once", async () => {
    const written = '# mine\nmodel = "gpt-5"\n\n[projects."/work"]\ntrust_level = "trusted"\n';
    await writeConfig(`\uFEFF${written}`);

    await instance({ instanceDir: true }).resolveRuntime();
    await instance({ instanceDir: true }).resolveRuntime();

    await expect(config()).resolves.toBe(FILE_STORE + written);
  });

  test("a credential store the user chose is left alone", async () => {
    const chosen = 'model = "gpt-5"\ncli_auth_credentials_store = "keyring"\n';
    await writeConfig(chosen);

    await instance({ instanceDir: true }).resolveRuntime();

    await expect(config()).resolves.toBe(chosen);
  });

  test("an API key instance points Codex at the key, so it needs no ChatGPT login", async () => {
    const port = instance({ instanceSettings: { authMode: "api_key" } });
    await port.setSecrets({ apiKey: "sk-openai" });

    const runtime = await launch(port);

    expect(runtime.env).toEqual({ OPENAI_API_KEY: "sk-openai" });
    expect(runtime.unsetEnv).toEqual(new Set(AMBIENT));
    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://api.openai.com/v1"));
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("an API key instance with a gateway sends its key there", async () => {
    const port = instance({
      instanceDir: true,
      instanceSettings: { authMode: "api_key", baseUrl: "https://gateway.test/" },
    });
    await port.setSecrets({ apiKey: "sk-gateway" });

    const runtime = await launch(port);

    expect(runtime.env).toEqual({
      CODEX_HOME: instanceDir,
      OPENAI_API_KEY: "sk-gateway",
      OPENAI_BASE_URL: "https://gateway.test/",
    });
    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://gateway.test/v1"));
    expect(runtime.args.join(" ")).not.toContain("sk-gateway");
    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("the gateway in the instance's own env wins over the setting", async () => {
    const port = instance({
      instanceSettings: { authMode: "api_key", baseUrl: "https://setting.test/v1" },
      env: { OPENAI_BASE_URL: "https://env.test/v1" },
    });
    await port.setSecrets({ apiKey: "sk" });

    const runtime = await launch(port);

    expect(overrides(runtime.args)).toEqual(apiKeyProvider("https://env.test/v1"));
  });

  test("an API key instance without its key does not launch", async () => {
    const port = instance({ instanceSettings: { authMode: "api_key" } });

    await expect(port.resolveRuntime()).rejects.toThrow("apiKey");
  });

  // Codex reads an empty value as unset, which is the user's main account.
  test("an instance with its own directory does not launch with a blank CODEX_HOME", async () => {
    const port = instance({ instanceDir: true, env: { CODEX_HOME: "" } });

    await expect(port.resolveRuntime()).rejects.toThrow("CODEX_HOME");
    await expect(port.signInCommand()).rejects.toThrow("CODEX_HOME");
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
        instanceDir: true,
        instanceSettings: { shareStaticConfig: true },
      }).resolveRuntime();

      const entries = (await readdir(instanceDir)).sort();
      expect(entries).toEqual(["AGENTS.md", "config.toml", "rules", "skills"]);
      const linked = await Promise.all(
        entries.map(async (entry) => (await lstat(path.join(instanceDir, entry))).isSymbolicLink()),
      );
      expect(linked).toEqual([true, false, true, true]);
      await expect(config()).resolves.toBe(FILE_STORE);
    },
  );

  test("nothing is shared until the user asks", async () => {
    await writeUserHome();

    await instance({ instanceDir: true }).resolveRuntime();

    await expect(readdir(instanceDir)).resolves.toEqual(["config.toml"]);
  });
});
