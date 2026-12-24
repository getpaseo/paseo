import { codexInstanceHooks } from "./providers/codex/instance-hooks.js";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { DirectoryFieldValueSchema } from "@getpaseo/plugin/server/provider";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentClient } from "./agent-sdk-types.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import {
  createProviderInstanceStorage,
  providerInstancesSchema,
  type ProviderInstanceStorage,
} from "./provider-instances/index.js";
import { buildProviderRegistry } from "./provider-registry.js";

function openTestDatabase(): DaemonDatabase {
  return openDaemonDatabase({
    path: ":memory:",
    modules: [providerInstancesSchema],
    logger: createTestLogger(),
  });
}

const HOOKS: ProviderInstanceHooks = {
  instanceSettings: {
    schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
    fields: [
      { type: "directory", key: "config", label: "Config" },
      { type: "secret", key: "apiKey", label: "API key", required: true },
    ],
  },
  resolveInstance: (ctx) => ({
    env: {
      INSTANCE_HOME: ctx.directories.config?.path ?? "",
      INSTANCE_KEY: ctx.secrets.apiKey ?? "",
    },
    unsetEnv: ["INSTANCE_AMBIENT"],
    args: ["--instance-flag"],
  }),
};

// Both built-in agent clients layer the instance's runtime the same way, so one table covers them.
describe.each(["claude", "codex"] as const)("%s instances", (base) => {
  const instanceId = `${base}-work`;
  let home: string;
  let database: DaemonDatabase;
  let storage: ProviderInstanceStorage;

  beforeEach(async () => {
    home = await createTempDir(`builtin-instances-${base}-`);
    database = openTestDatabase();
    storage = createProviderInstanceStorage({ paseoHome: home, database });
    vi.stubEnv("INSTANCE_AMBIENT", "ambient");
  });

  afterEach(() => {
    database.close();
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
          instanceSettings: { config: { mode: "managed" } },
          env: { USER_ONLY: "u" },
        },
      },
    });
    return registry[instanceId]!.createClient(createTestLogger());
  }

  test("a launch carries the instance's env, unset keys and args", async () => {
    await storage.forInstance(instanceId, base).setSecrets({ apiKey: "sk-work" });
    const managedPath = path.join(home, "providers", instanceId);

    const launch = await instanceClient().resolveUsageLaunch?.();

    expect(launch?.args).toEqual(["--instance-flag"]);
    expect(launch?.env).toMatchObject({
      INSTANCE_HOME: managedPath,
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
          instanceSettings: { config: { mode: "managed" } },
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
  const codexHome = codexInstanceHooks;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("an instance with its own directory never shares the default Codex session store", async () => {
    const home = await createTempDir("builtin-instances-store-");
    const database = openTestDatabase();
    try {
      const registry = buildProviderRegistry(createTestLogger(), {
        builtinInstanceHooks: { codex: codexHome },
        instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
        providerOverrides: {
          "codex-work": {
            extends: "codex",
            label: "Work",
            instanceSettings: { codexHome: { mode: "managed" } },
          },
          "codex-home": {
            extends: "codex",
            label: "Home",
            instanceSettings: { codexHome: { mode: "managed" } },
          },
          "codex-shared": { extends: "codex", label: "Shared" },
          "codex-invalid": {
            extends: "codex",
            label: "Invalid",
            instanceSettings: { codexHome: { mode: "managed" } },
            env: { CODEX_HOME: "" },
          },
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
      expect(storeKey("codex-invalid")).toBe(storeKey("codex"));
      await expect(registry["codex-invalid"]!.instancePort!.resolveRuntime()).rejects.toThrow(
        "CODEX_HOME",
      );
      expect(new Set(["codex", "codex-work", "codex-home"].map(storeKey)).size).toBe(3);
    } finally {
      database.close();
    }
  });

  test("the user's own environment decides the store when it moves it, directory or not", async () => {
    const home = await createTempDir("builtin-instances-moved-store-");
    const moved = { CODEX_HOME: path.join(home, "one-codex-home") };
    const database = openTestDatabase();
    try {
      const registry = buildProviderRegistry(createTestLogger(), {
        builtinInstanceHooks: { codex: codexHome },
        instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
        providerOverrides: {
          "codex-a": {
            extends: "codex",
            label: "A",
            instanceSettings: { codexHome: { mode: "managed" } },
            env: moved,
          },
          "codex-b": {
            extends: "codex",
            label: "B",
            instanceSettings: { codexHome: { mode: "managed" } },
            env: moved,
          },
          "codex-c": { extends: "codex", label: "C", env: moved },
          custom: {
            extends: "codex",
            label: "Custom",
            instanceSettings: { codexHome: { mode: "custom", path: moved.CODEX_HOME } },
          },
          "codex-keyed": {
            extends: "codex",
            label: "Keyed",
            instanceSettings: { codexHome: { mode: "managed" } },
            env: { OPENAI_API_KEY: "sk" },
          },
        },
      });
      const storeKey = (id: string) => registry[id]!.nativeSessionStoreKey?.();

      expect(new Set(["codex-a", "codex-b", "codex-c", "custom"].map(storeKey)).size).toBe(1);
      expect(storeKey("codex-keyed")).not.toBe(storeKey("codex"));
    } finally {
      database.close();
    }
  });

  test("a shared HOME does not merge instances whose own directories are their Codex homes", async () => {
    const home = await createTempDir("builtin-instances-shared-home-");
    vi.stubEnv("CODEX_HOME", undefined);
    const env = { HOME: path.join(home, "user"), USERPROFILE: path.join(home, "user") };
    const database = openTestDatabase();
    try {
      const registry = buildProviderRegistry(createTestLogger(), {
        builtinInstanceHooks: { codex: codexHome },
        instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
        providerOverrides: {
          "codex-a": {
            extends: "codex",
            label: "A",
            instanceSettings: { codexHome: { mode: "managed" } },
            env,
          },
          "codex-b": {
            extends: "codex",
            label: "B",
            instanceSettings: { codexHome: { mode: "managed" } },
            env,
          },
        },
      });
      const storeKey = (id: string) => registry[id]!.nativeSessionStoreKey?.();

      expect(storeKey("codex-a")).not.toBe(storeKey("codex-b"));
    } finally {
      database.close();
    }
  });
});
