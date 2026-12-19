import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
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
    process.env.INSTANCE_AMBIENT = "ambient";
  });

  afterEach(async () => {
    delete process.env.INSTANCE_AMBIENT;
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
