import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import type { ProviderInstanceHooks, ProviderRegistration } from "@getpaseo/plugin/server/provider";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { createProviderInstanceStorage } from "./provider-instances/index.js";
import { selectProviderUsageEnv } from "../plugins/usage-sources/provider-env.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { catalogConnection } from "./test-utils/catalog-connection.js";

describe("provider snapshot manager instances", () => {
  let home: string;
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

  function plugin(
    id: string,
    instance: ProviderInstanceHooks,
    extra: Pick<ProviderRegistration, "getCatalogCacheKey" | "requiresConfiguration"> = {},
  ): ProviderRegistration {
    return {
      id,
      label: id,
      command: [process.execPath],
      instance,
      connect: catalogConnection(),
      ...extra,
    };
  }

  function useInstance(base = "inst", label = "Work") {
    manager.applyMutableProviderConfig({
      work: { extends: base, label, instanceDir: true },
    });
  }

  const workEntry = async () =>
    (await manager.listProviders({ wait: true })).find((entry) => entry.provider === "work");

  beforeEach(async () => {
    vi.stubEnv("INSTANCE_AMBIENT", "ambient-login");
    home = await createTempDir("snapshot-instances-");
    cleaned = [];
    manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      instanceStorage: createProviderInstanceStorage({ paseoHome: home }),
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    manager.destroy();
  });

  test("a provider that fails closed on a missing secret still tells the client what to ask for, even when it declares a catalog key", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks(), { getCatalogCacheKey: async () => "shared" }),
    ]);
    useInstance();

    const entry = await workEntry();

    expect(entry).toMatchObject({
      status: "error",
      error: expect.stringContaining("apiKey"),
      instanceSettings: { secretStatus: { apiKey: false } },
    });
    expect(entry?.instanceSettings?.fields.map((field) => field.key)).toEqual(["apiKey"]);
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

  test("a hook-only instance with no env or command of its own is still discovered", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work" } });
    await manager.setInstanceSecrets("work", { apiKey: "sk-work" });

    const [environment] = await manager.listProviderEnvironments();

    expect(environment).toMatchObject({ env: { INSTANCE_KEY: "sk-work" } });
  });

  test("a locator the instance hook sets reaches a usage source that reads that locator", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks({ resolveInstance: () => ({ env: { HOME: "/instance-home" } }) })),
    ]);
    manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work" } });
    await manager.setInstanceSecrets("work", { apiKey: "sk" });

    const [environment] = await manager.listProviderEnvironments();

    expect(selectProviderUsageEnv(environment)).toMatchObject({ HOME: "/instance-home" });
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

  /** An instance whose first launch waits in its prepare hook; `edit` swaps its env key mid-wait. */
  async function instanceWaitingToPrepare() {
    const preparing = Promise.withResolvers<void>();
    const finishPreparing = Promise.withResolvers<void>();
    manager.replacePluginProviders([
      plugin(
        "inst",
        hooks({
          prepareInstance: async () => {
            preparing.resolve();
            await finishPreparing.promise;
          },
        }),
      ),
    ]);
    const configure = (env: Record<string, string>) =>
      manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work", env } });
    configure({ OLD_KEY: "1" });
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    return {
      started: preparing.promise,
      editAndResume: (env: Record<string, string>) => {
        configure(env);
        finishPreparing.resolve();
      },
    };
  }

  test("a usage scope resolved across a config change is discarded, and the next one uses the new configuration", async () => {
    const instance = await instanceWaitingToPrepare();
    const scope = manager.resolveTargetUsageScope({ provider: "work" });
    await instance.started;
    instance.editAndResume({ NEW_KEY: "1" });

    // The superseded configuration's scope is discarded, never mixed with the new one.
    await expect(scope).resolves.toBeNull();
    await expect(manager.resolveTargetUsageScope({ provider: "work" })).resolves.toMatchObject({
      env: { NEW_KEY: "1" },
      launch: { env: { NEW_KEY: "1" } },
    });
  });

  test("usage discovery across a config change skips the superseded entry, and the next call uses the new keys", async () => {
    const instance = await instanceWaitingToPrepare();
    const discovery = manager.listProviderEnvironments();
    await instance.started;
    instance.editAndResume({ NEW_KEY: "1" });

    await expect(discovery).resolves.toEqual([]);
    const [next] = await manager.listProviderEnvironments();
    expect(next.configuredEnvKeys).toContain("NEW_KEY");
    expect(next.configuredEnvKeys).not.toContain("OLD_KEY");
    expect(next.env).toMatchObject({ NEW_KEY: "1" });
  });

  test("an unrelated config change leaves a working instance working", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    const client = manager.getAgentManagerProviderState().clients.work;
    await expect(client.checkAvailability?.()).resolves.toMatchObject({ status: "available" });

    manager.applyMutableProviderConfig({
      work: { extends: "inst", label: "Work", instanceDir: true },
      other: { extends: "inst", label: "Other" },
    });

    expect(manager.getAgentManagerProviderState().clients.work).toBe(client);
    await expect(client.checkAvailability?.()).resolves.toMatchObject({ status: "available" });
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
    expect(await manager.resolveTargetUsageScope({ provider: "work" })).toMatchObject({
      env: { INSTANCE_KEY: "new" },
    });
  });

  test("moving an instance to another base provider cleans up the old one and does not hand it the old secret", async () => {
    manager.replacePluginProviders([plugin("inst", hooks()), plugin("other", hooks())]);
    useInstance("inst");
    await manager.setInstanceSecrets("work", { apiKey: "for-inst" });

    useInstance("other");

    await expect.poll(() => cleaned, { timeout: 10_000 }).toEqual(["work"]);
    const availability = await manager
      .getAgentManagerProviderState()
      .clients.work.checkAvailability?.();
    expect(availability).toMatchObject({
      status: "error",
      message: expect.stringContaining("apiKey"),
    });
  });

  test("relabelling an instance keeps its client, and the secrets it launches with, in step", async () => {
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

  test("a plugin that goes away does not clean up the instances derived from it", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });

    manager.replacePluginProviders([]);
    manager.replacePluginProviders([plugin("inst", hooks())]);

    expect(cleaned).toEqual([]);
    expect(await manager.resolveTargetUsageScope({ provider: "work" })).toMatchObject({
      env: { INSTANCE_KEY: "sk" },
    });
  });

  test("deleting a hook-only instance while its plugin is offline still removes its secret", async () => {
    const hookOnly = { extends: "inst", label: "Work" };
    manager.replacePluginProviders([plugin("inst", hooks())]);
    manager.applyMutableProviderConfig({ work: hookOnly });
    await manager.setInstanceSecrets("work", { apiKey: "sk" });

    manager.replacePluginProviders([]);
    manager.applyMutableProviderConfig({}, { removeProviders: ["work"] });
    manager.replacePluginProviders([plugin("inst", hooks())]);
    manager.applyMutableProviderConfig({ work: hookOnly });

    expect(await workEntry()).toMatchObject({
      status: "error",
      instanceSettings: { secretStatus: { apiKey: false } },
    });
  });

  test("deleting a configured plugin provider while its plugin is offline still removes its secret", async () => {
    const own = () => plugin("inst", hooks(), { requiresConfiguration: true });
    const ownEntry = async () =>
      (await manager.listProviders({ wait: true })).find((entry) => entry.provider === "inst");
    manager.replacePluginProviders([own()]);
    manager.applyMutableProviderConfig({ inst: {} });
    await manager.setInstanceSecrets("inst", { apiKey: "sk" });

    manager.replacePluginProviders([]);
    manager.applyMutableProviderConfig({}, { removeProviders: ["inst"] });
    manager.replacePluginProviders([own()]);
    manager.applyMutableProviderConfig({ inst: {} });

    expect(await ownEntry()).toMatchObject({
      status: "error",
      instanceSettings: { secretStatus: { apiKey: false } },
    });
  });
});
