import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentClient } from "./agent-sdk-types.js";
import {
  createProviderInstanceStorage,
  type ProviderInstanceStorage,
} from "./provider-instances/index.js";
import { buildProviderRegistry } from "./provider-registry.js";

const HOOKS: ProviderInstanceHooks = {
  instanceSettings: {
    schema: z.object({}),
    fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
  },
  resolveInstance: (ctx) => ({
    env: { INSTANCE_HOME: ctx.instanceDir ?? "", INSTANCE_KEY: ctx.secrets.apiKey ?? "" },
    unsetEnv: ["INSTANCE_AMBIENT"],
    args: ["--instance-flag"],
  }),
};

// Both built-in agent clients layer the instance's runtime the same way, so one table covers them.
describe.each(["claude", "codex"] as const)("%s instances", (base) => {
  const instanceId = `${base}-work`;
  let home: string;
  let storage: ProviderInstanceStorage;

  beforeEach(async () => {
    home = await createTempDir(`builtin-instances-${base}-`);
    storage = createProviderInstanceStorage({ paseoHome: home });
    vi.stubEnv("INSTANCE_AMBIENT", "ambient");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function instanceClient(): AgentClient {
    const registry = buildProviderRegistry(createTestLogger(), {
      builtinInstanceHooks: { [base]: HOOKS },
      instanceStorage: storage,
      providerOverrides: {
        [instanceId]: {
          extends: base,
          label: `${base} (Work)`,
          instanceDir: true,
          env: { USER_ONLY: "u" },
        },
      },
    });
    return registry[instanceId]!.createClient(createTestLogger());
  }

  test("a launch carries the instance's env, unset keys and args", async () => {
    await storage.forInstance(instanceId, base).setSecrets({ apiKey: "sk-work" });
    const instanceDir = path.join(home, "providers", instanceId);

    const launch = await instanceClient().resolveUsageLaunch?.();

    expect(launch?.args).toEqual(["--instance-flag"]);
    expect(launch?.env).toMatchObject({
      INSTANCE_HOME: instanceDir,
      INSTANCE_KEY: "sk-work",
      USER_ONLY: "u",
    });
    expect(launch?.env).not.toHaveProperty("INSTANCE_AMBIENT");
  });

  test("a missing required secret fails closed before any call reaches the client", async () => {
    const client = instanceClient();

    await expect(client.resolveUsageLaunch?.()).rejects.toThrow(/apiKey/);
    await expect(client.checkAvailability?.()).resolves.toMatchObject({ status: "error" });
    await expect(client.createSession({ provider: instanceId, cwd: home })).rejects.toThrow(
      /apiKey/,
    );
    await expect(client.fetchCatalog({ scope: "global" })).rejects.toThrow(/apiKey/);
  });

  test("what the base provider configures stays under the instance's own settings", async () => {
    vi.stubEnv("INSTANCE_AMBIENT", "ambient");
    const registry = buildProviderRegistry(createTestLogger(), {
      builtinInstanceHooks: { [base]: HOOKS },
      instanceStorage: storage,
      providerOverrides: {
        [base]: {
          env: { INSTANCE_AMBIENT: "base-key", INSTANCE_HOME: "/base-home", BASE_ONLY: "b" },
        },
        [instanceId]: {
          extends: base,
          label: "Work",
          instanceDir: true,
          env: { INSTANCE_KEY: "explicit" },
        },
      },
    });
    await registry[instanceId]!.instancePort!.setSecrets({ apiKey: "sk-work" });

    const launch =
      await registry[instanceId]!.createClient(createTestLogger()).resolveUsageLaunch?.();

    expect(launch?.env).toMatchObject({
      BASE_ONLY: "b",
      INSTANCE_HOME: path.join(home, "providers", instanceId),
      INSTANCE_KEY: "explicit",
    });
    expect(launch?.env).not.toHaveProperty("INSTANCE_AMBIENT");
  });

  test("a provider without an instance port launches exactly as on main", async () => {
    const registry = buildProviderRegistry(createTestLogger(), {
      instanceStorage: storage,
      providerOverrides: {
        [instanceId]: { extends: base, label: "Plain", env: { USER_ONLY: "u" } },
      },
    });
    expect(registry[instanceId]!.instancePort).toBeUndefined();

    const launch =
      await registry[instanceId]!.createClient(createTestLogger()).resolveUsageLaunch?.();

    expect(launch?.args).toEqual([]);
    expect(launch?.env).toMatchObject({ USER_ONLY: "u", INSTANCE_AMBIENT: "ambient" });
  });
});

describe("native session stores", () => {
  const codexHome: ProviderInstanceHooks = {
    resolveInstance: (ctx) => ({ env: { CODEX_HOME: ctx.instanceDir ?? "" } }),
  };

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("an instance with its own directory never shares the default Codex session store", async () => {
    const home = await createTempDir("builtin-instances-store-");
    const registry = buildProviderRegistry(createTestLogger(), {
      builtinInstanceHooks: { codex: codexHome },
      instanceStorage: createProviderInstanceStorage({ paseoHome: home }),
      providerOverrides: {
        "codex-work": { extends: "codex", label: "Work", instanceDir: true },
        "codex-home": { extends: "codex", label: "Home", instanceDir: true },
        "codex-shared": { extends: "codex", label: "Shared" },
      },
    });
    const storeKey = (id: string) => {
      const fromDefinition = registry[id]!.nativeSessionStoreKey?.();
      // AgentManager asks the client first and the definition when the provider is disabled.
      expect(registry[id]!.createClient(createTestLogger()).nativeSessionStoreKey?.()).toBe(
        fromDefinition,
      );
      return fromDefinition;
    };

    expect(storeKey("codex-shared")).toBe(storeKey("codex"));
    expect(new Set(["codex", "codex-work", "codex-home"].map(storeKey)).size).toBe(3);
  });

  test("the user's own environment decides the store when it moves it, directory or not", async () => {
    const home = await createTempDir("builtin-instances-moved-store-");
    const moved = { CODEX_HOME: path.join(home, "one-codex-home") };
    const registry = buildProviderRegistry(createTestLogger(), {
      builtinInstanceHooks: { codex: codexHome },
      instanceStorage: createProviderInstanceStorage({ paseoHome: home }),
      providerOverrides: {
        "codex-a": { extends: "codex", label: "A", instanceDir: true, env: moved },
        "codex-b": { extends: "codex", label: "B", instanceDir: true, env: moved },
        "codex-c": { extends: "codex", label: "C", env: moved },
        "codex-keyed": {
          extends: "codex",
          label: "Keyed",
          instanceDir: true,
          env: { OPENAI_API_KEY: "sk" },
        },
      },
    });
    const storeKey = (id: string) => registry[id]!.nativeSessionStoreKey?.();

    expect(new Set(["codex-a", "codex-b", "codex-c"].map(storeKey)).size).toBe(1);
    expect(storeKey("codex-keyed")).not.toBe(storeKey("codex"));
  });

  test("a shared HOME does not merge instances whose own directories are their Codex homes", async () => {
    const home = await createTempDir("builtin-instances-shared-home-");
    vi.stubEnv("CODEX_HOME", undefined);
    const env = { HOME: path.join(home, "user"), USERPROFILE: path.join(home, "user") };
    const registry = buildProviderRegistry(createTestLogger(), {
      builtinInstanceHooks: { codex: codexHome },
      instanceStorage: createProviderInstanceStorage({ paseoHome: home }),
      providerOverrides: {
        "codex-a": { extends: "codex", label: "A", instanceDir: true, env },
        "codex-b": { extends: "codex", label: "B", instanceDir: true, env },
      },
    });
    const storeKey = (id: string) => registry[id]!.nativeSessionStoreKey?.();

    expect(storeKey("codex-a")).not.toBe(storeKey("codex-b"));
  });
});
