import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import type {
  ProviderEvent,
  ProviderInstanceHooks,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  createProviderInstanceStorage,
  type ProviderInstanceStorage,
} from "./provider-instances/index.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";

describe("provider snapshot manager instances", () => {
  let home: string;
  let storage: ProviderInstanceStorage;
  let manager: ProviderSnapshotManager;
  let cleaned: string[];

  function hooks(overrides: Partial<ProviderInstanceHooks> = {}): ProviderInstanceHooks {
    return {
      instanceSettings: {
        schema: z.object({}),
        fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
      },
      resolveInstance: (ctx) => ({
        env: { INSTANCE_KEY: ctx.secrets.apiKey ?? "" },
        unsetEnv: ["INSTANCE_AMBIENT"],
      }),
      cleanupInstance: async (ctx) => {
        cleaned.push(ctx.id);
      },
      ...overrides,
    };
  }

  function plugin(id: string, instance: ProviderInstanceHooks): ProviderRegistration {
    return {
      id,
      label: id,
      command: [process.execPath],
      instance,
      async connect() {
        let listener: ((event: ProviderEvent) => void) | undefined;
        return {
          version: 1,
          capabilities: [],
          async send(input) {
            if (input.type === "catalog") {
              listener?.({
                type: "catalog",
                requestId: input.requestId,
                catalog: { models: [{ id: "m", label: "M" }], modes: [] },
              });
            }
          },
          onEvent(next) {
            listener = next;
            return () => {
              listener = undefined;
            };
          },
          async close() {},
        };
      },
    };
  }

  function useInstance(base = "inst", label = "Work") {
    manager.applyMutableProviderConfig({
      work: { extends: base, label, instanceDir: true },
    });
  }

  beforeEach(async () => {
    process.env.INSTANCE_AMBIENT = "ambient-login";
    home = await createTempDir("snapshot-instances-");
    storage = createProviderInstanceStorage({ paseoHome: home });
    cleaned = [];
    manager = new ProviderSnapshotManager({ logger: createTestLogger(), instanceStorage: storage });
  });

  afterEach(() => {
    delete process.env.INSTANCE_AMBIENT;
    manager.destroy();
  });

  test("usage discovery sees the instance's env, and skips an instance that cannot resolve", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();

    expect(await manager.listProviderEnvironments()).toEqual([]);
    expect(await manager.resolveTargetUsageScope({ provider: "work" })).toBeNull();

    await manager.setInstanceSecrets("work", { apiKey: "sk-work" });
    const [environment] = await manager.listProviderEnvironments();

    expect(environment).toMatchObject({ provider: "inst", env: { INSTANCE_KEY: "sk-work" } });
    expect(environment.env).not.toHaveProperty("INSTANCE_AMBIENT");
  });

  test("clearing a key stops usage discovery from reusing the scope the key produced", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk-work" });
    expect(await manager.resolveTargetUsageScope({ provider: "work" })).toMatchObject({
      env: { INSTANCE_KEY: "sk-work" },
    });

    await manager.setInstanceSecrets("work", { apiKey: null });

    expect(await manager.resolveTargetUsageScope({ provider: "work" })).toBeNull();
  });

  test("an instance recreated under a deleted ID keeps its own secrets while the old cleanup runs", async () => {
    const cleanupStarted = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    manager.replacePluginProviders([
      plugin(
        "inst",
        hooks({
          cleanupInstance: async () => {
            cleanupStarted.resolve();
            await finishCleanup.promise;
          },
        }),
      ),
    ]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "old" });

    manager.applyMutableProviderConfig({}, { removeProviders: ["work"] });
    await cleanupStarted.promise;
    useInstance();
    const saved = manager.setInstanceSecrets("work", { apiKey: "new" });
    finishCleanup.resolve();

    await expect(saved).resolves.toEqual({ apiKey: true });
    expect(await storage.secrets.get("work")).toEqual({ apiKey: "new" });
  });

  test("moving an instance to another base provider does not hand it the old secret", async () => {
    manager.replacePluginProviders([plugin("inst", hooks()), plugin("other", hooks())]);
    useInstance("inst");
    await manager.setInstanceSecrets("work", { apiKey: "for-inst" });

    useInstance("other");

    await expect.poll(() => cleaned, { timeout: 10_000 }).toEqual(["work"]);
    const settings = await manager
      .getAgentManagerProviderState()
      .clients.work.checkAvailability?.();
    expect(settings).toMatchObject({ status: "error", message: expect.stringContaining("apiKey") });
  });

  test("relabelling an instance keeps the client and the secrets it launches with in step", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    const client = manager.getAgentManagerProviderState().clients.work;
    await client.fetchCatalog({ scope: "global" });

    useInstance("inst", "Renamed");
    await manager.setInstanceSecrets("work", { apiKey: null });

    expect(manager.getAgentManagerProviderState().clients.work).toBe(client);
    await expect(client.fetchCatalog({ scope: "global" })).rejects.toThrow(/apiKey/);
  });
});
