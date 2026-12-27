import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { DirectoryFieldValueSchema } from "@getpaseo/plugin/server/provider";
import type { ProviderInstanceHooks, ProviderRegistration } from "@getpaseo/plugin/server/provider";

import { isPlatform } from "../../test-utils/platform.js";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { DaemonDatabase } from "../database/index.js";
import { openProviderInstanceTestDatabase } from "../test-utils/provider-instance.js";
import { createProviderInstanceStorage } from "./provider-instances/index.js";
import { selectProviderUsageEnv } from "../plugins/usage-sources/provider-env.js";
import { SIGN_IN_COMMAND_HOLD_MS } from "./first-status-hold.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { createClaudeInstanceHooks } from "./providers/claude/instance-hooks.js";
import { codexInstanceHooks } from "./providers/codex/instance-hooks.js";
import { catalogConnection } from "./test-utils/catalog-connection.js";

const NOT_LISTED = "not listed";
const NO_COMMAND = "no command";

/**
 * From here on: what each published status says about `provider`'s sign-in command, and the
 * providers each invalidation named.
 */
function recordStatuses(manager: ProviderSnapshotManager, provider: string) {
  const statuses: string[] = [];
  const invalidated: string[][] = [];
  manager.on("change", ({ current, invalidatedProviders }) => {
    const entry = current.records.find((record) => record.entry.provider === provider)?.entry;
    statuses.push(entry ? (entry.signInCommand ?? NO_COMMAND) : NOT_LISTED);
    if (invalidatedProviders) invalidated.push([...invalidatedProviders]);
  });
  return { statuses, invalidated };
}

describe("provider snapshot manager instances", () => {
  let home: string;
  let database: DaemonDatabase;
  let manager: ProviderSnapshotManager;
  let cleaned: string[];

  function hooks(overrides: Partial<ProviderInstanceHooks> = {}): ProviderInstanceHooks {
    return {
      instanceSettings: {
        schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
        fields: [
          { type: "directory", key: "config", label: "Config" },
          { type: "secret", key: "apiKey", label: "API key", required: true },
        ],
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
    extra: Pick<
      ProviderRegistration,
      "getCatalogCacheKey" | "installation" | "requiresConfiguration"
    > = {},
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
      work: { extends: base, label, instanceSettings: { config: { mode: "managed" } } },
    });
  }

  const workEntry = async () =>
    (await manager.listProviders({ wait: true })).find((entry) => entry.provider === "work");

  const environments = async () => (await manager.listUsageProviders()).environments;

  function publishedEntry(provider: string, snapshot = manager.getSnapshot()) {
    return snapshot.records.find((record) => record.entry.provider === provider)?.entry;
  }

  const publishedWorkEntry = (snapshot = manager.getSnapshot()) => publishedEntry("work", snapshot);

  beforeEach(async () => {
    vi.stubEnv("INSTANCE_AMBIENT", "ambient-login");
    home = await createTempDir("snapshot-instances-");
    database = openProviderInstanceTestDatabase(path.join(home, "paseo.db"));
    cleaned = [];
    manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    manager.destroy();
    database.close();
  });

  test("a provider that fails closed on a missing secret still tells the client what to ask for, even when it declares a catalog key", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks(), { getCatalogCacheKey: async () => "shared" }),
    ]);
    useInstance();

    const entry = await workEntry();

    expect(entry).toMatchObject({
      status: "error",
      error: "Work is missing its API key. Add it in the provider's settings.",
      instanceSettings: { secretStatus: { apiKey: false } },
    });
    expect(entry?.instanceSettings?.fields.map((field) => field.key)).toEqual(["config", "apiKey"]);
  });

  test("usage discovery gets the base provider's and each instance's settings without secrets", async () => {
    manager.replacePluginProviders([
      plugin(
        "inst",
        hooks({
          instanceSettings: {
            schema: z.object({ autoRefresh: z.boolean().default(false) }),
            fields: [
              { type: "toggle", key: "autoRefresh", label: "Auto-refresh", default: false },
              { type: "secret", key: "apiKey", label: "API key" },
            ],
          },
        }),
      ),
    ]);
    const settings = async () =>
      Object.fromEntries((await environments()).map((entry) => [entry.id, entry.settings]));
    expect(await settings()).toEqual({ inst: { autoRefresh: false } });

    manager.applyMutableProviderConfig({
      inst: { instanceSettings: { autoRefresh: true, apiKey: "sk-in-config", stray: "x" } },
      work: { extends: "inst", label: "Work", instanceSettings: { autoRefresh: false } },
    });
    await manager.setInstanceSecrets("inst", { apiKey: "sk-stored" });

    expect(await settings()).toEqual({
      inst: { autoRefresh: true },
      work: { autoRefresh: false },
    });
  });

  const refusedWithoutKey = {
    status: "error",
    message: "Work is missing its API key. Add it in the provider's settings.",
  };

  test("saving or clearing a secret drops the inspection read before it", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks(), {
        installation: {
          inspect: async ({ launch }) => ({
            status: "installed",
            version: launch?.env.INSTANCE_KEY,
          }),
        },
      }),
    ]);
    useInstance();
    const inspection = async () => (await manager.installations.inspect("work"))?.inspection;
    await expect(inspection()).resolves.toEqual(refusedWithoutKey);

    for (const apiKey of ["sk-first", "sk-replaced"]) {
      await manager.setInstanceSecrets("work", { apiKey });
      await expect(inspection()).resolves.toEqual({ status: "installed", version: apiKey });
    }

    await manager.setInstanceSecrets("work", { apiKey: null });
    await expect(inspection()).resolves.toEqual(refusedWithoutKey);
  });

  // The installed version stays put, so only dropping the answer makes the host ask again.
  test("saving or clearing a secret drops the update check read before it", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks(), {
        installation: {
          inspect: async () => ({ status: "installed", version: "1.0.0" }),
          checkForUpdates: async ({ launch }) => ({
            status: "unknown",
            message: launch?.env.INSTANCE_KEY,
          }),
        },
      }),
    ]);
    useInstance();
    const updateCheck = () => manager.installations.checkForUpdates("work");
    await expect(updateCheck()).resolves.toEqual(refusedWithoutKey);

    for (const apiKey of ["sk-first", "sk-replaced"]) {
      await manager.setInstanceSecrets("work", { apiKey });
      await expect(updateCheck()).resolves.toEqual({ status: "unknown", message: apiKey });
    }

    await manager.setInstanceSecrets("work", { apiKey: null });
    await expect(updateCheck()).resolves.toEqual(refusedWithoutKey);
  });

  test("usage discovery sees the instance's env, and skips an instance that cannot resolve", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();

    expect(await environments()).toEqual([]);
    expect(await manager.resolveTargetUsageScope({ provider: "work" })).toBeNull();

    await manager.setInstanceSecrets("work", { apiKey: "sk-work" });
    const [environment] = await environments();

    expect(environment).toMatchObject({ provider: "inst", env: { INSTANCE_KEY: "sk-work" } });
    expect(environment.env).not.toHaveProperty("INSTANCE_AMBIENT");
  });

  test("a hook-only instance with no env or command of its own is still discovered", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work" } });
    await manager.setInstanceSecrets("work", { apiKey: "sk-work" });

    const [environment] = await environments();

    expect(environment).toMatchObject({ env: { INSTANCE_KEY: "sk-work" } });
  });

  test("usage discovery learns which instance an environment belongs to, and follows a rename", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk-work" });

    const [before] = await environments();
    useInstance("inst", "Client");
    const [renamed] = await environments();

    expect(before).toMatchObject({
      id: "work",
      label: "Work",
      managedDirPath: path.join(home, "providers", "work"),
    });
    expect(renamed).toMatchObject({ id: "work", label: "Client" });
  });

  test("only providers that launch with nothing of their own run on the host's logins", async () => {
    manager.replacePluginProviders([
      plugin(
        "inst",
        hooks({
          instanceSettings: {
            schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
            fields: [{ type: "directory", key: "config", label: "Config" }],
          },
          resolveInstance: ({ directories: { config } }) => ({
            env: config ? { INSTANCE_HOME: config.path } : {},
          }),
        }),
      ),
    ]);
    manager.applyMutableProviderConfig({
      preset: { extends: "inst", label: "Preset" },
      folder: {
        extends: "inst",
        label: "Folder",
        instanceSettings: { config: { mode: "managed" } },
      },
      keyed: { extends: "inst", label: "Keyed", env: { INSTANCE_KEY: "sk" } },
    });

    const { hostProviders } = await manager.listUsageProviders();

    expect(hostProviders.filter((entry) => entry.provider === "inst")).toEqual([
      { id: "inst", label: "inst", provider: "inst" },
      { id: "preset", label: "Preset", provider: "inst" },
    ]);
  });

  test("a locator the instance hook sets reaches a usage source that reads that locator", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks({ resolveInstance: () => ({ env: { HOME: "/instance-home" } }) })),
    ]);
    manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work" } });
    await manager.setInstanceSecrets("work", { apiKey: "sk" });

    const [environment] = await environments();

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

  type MutableProviders = Parameters<ProviderSnapshotManager["applyMutableProviderConfig"]>[0];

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
    const configure = (env: Record<string, string>, added: MutableProviders = {}) =>
      manager.applyMutableProviderConfig({
        work: { extends: "inst", label: "Work", env },
        ...added,
      });
    configure({ OLD_KEY: "1" });
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    return {
      started: preparing.promise,
      editAndResume: (env: Record<string, string>, added?: MutableProviders) => {
        configure(env, added);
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
    const discovery = environments();
    await instance.started;
    instance.editAndResume({ NEW_KEY: "1" });

    await expect(discovery).resolves.toEqual([]);
    const [next] = await environments();
    expect(next.configuredEnvKeys).toContain("NEW_KEY");
    expect(next.configuredEnvKeys).not.toContain("OLD_KEY");
    expect(next.env).toMatchObject({ NEW_KEY: "1" });
  });

  test("one usage read describes one configuration, even when it changes mid-read", async () => {
    const instance = await instanceWaitingToPrepare();
    const discovery = manager.listUsageProviders();
    await instance.started;
    instance.editAndResume({ NEW_KEY: "1" }, { later: { extends: "claude", label: "Later" } });

    const { hostProviders } = await discovery;
    const next = await manager.listUsageProviders();

    expect(hostProviders.map((entry) => entry.id)).not.toContain("later");
    expect(next.hostProviders.map((entry) => entry.id)).toContain("later");
  });

  test.skipIf(isPlatform("win32"))(
    "an instance reloads its catalogue on the next read after its executable changes",
    async () => {
      const executable = path.join(home, "harness");
      await writeFile(executable, "#!/bin/sh\n", { mode: 0o755 });
      let catalogReads = 0;
      manager.replacePluginProviders([
        {
          ...plugin("inst", hooks()),
          command: [executable],
          connect: catalogConnection({ onCatalog: () => (catalogReads += 1) }),
        },
      ]);
      useInstance();
      await manager.setInstanceSecrets("work", { apiKey: "sk" });
      await workEntry();
      await workEntry();
      expect(catalogReads).toBe(1);

      await writeFile(executable, "#!/bin/sh\n# upgraded\n");
      await workEntry();

      expect(catalogReads).toBe(2);
    },
  );

  test("an unrelated config change leaves a working instance working", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    const client = manager.getAgentManagerProviderState().clients.work;
    await expect(client.checkAvailability?.()).resolves.toMatchObject({ status: "available" });

    manager.applyMutableProviderConfig({
      work: { extends: "inst", label: "Work", instanceSettings: { config: { mode: "managed" } } },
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
      message: "Work is missing its API key. Add it in the provider's settings.",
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
    await expect(client.fetchCatalog({ scope: "global" })).rejects.toThrow(
      "Renamed is missing its API key.",
    );
  });

  test("renaming a provider in error renames it in the error too", async () => {
    const refusal = "Claude Work is missing its API key. Add it in the provider's settings.";
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance("inst", "Claude 2");
    await workEntry();

    useInstance("inst", "Claude Work");

    expect(await workEntry()).toMatchObject({ label: "Claude Work", error: refusal });
    await expect(manager.resolveCreateConfig({ provider: "work", cwd: home })).rejects.toThrow(
      refusal,
    );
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

  test("a disabled instance still describes its settings, and shows a saved secret at once", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    manager.applyMutableProviderConfig({
      work: { extends: "inst", label: "Work", enabled: false },
    });
    expect(await workEntry()).toMatchObject({
      enabled: false,
      status: "unavailable",
      instanceSettings: { secretStatus: { apiKey: false } },
    });

    await manager.setInstanceSecrets("work", { apiKey: "sk" });

    expect(publishedWorkEntry()).toMatchObject({
      enabled: false,
      instanceSettings: { secretStatus: { apiKey: true } },
    });
  });

  /** The manager over storage that reports each read of secrets and of which ones are set. */
  function useStorage({
    beforeStatus = async () => {},
    afterSecrets = () => {},
  }: {
    beforeStatus?: (id: string) => Promise<void>;
    afterSecrets?: (id: string) => void;
  }) {
    const storage = createProviderInstanceStorage({ paseoHome: home, database });
    manager.destroy();
    manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      instanceStorage: {
        directoryPath: (id) => storage.directoryPath(id),
        forInstance(id, baseProvider) {
          const state = storage.forInstance(id, baseProvider);
          return {
            ...state,
            async readSecrets() {
              const secrets = await state.readSecrets();
              afterSecrets(id);
              return secrets;
            },
            async secretStatus(keys) {
              await beforeStatus(id);
              return state.secretStatus(keys);
            },
          };
        },
      },
    });
  }

  test("an instance that cannot launch carries its settings from the first outcome on", async () => {
    const held = Promise.withResolvers<void>();
    const foundUnlaunchable = Promise.withResolvers<void>();
    const peerFailed = Promise.withResolvers<void>();
    useStorage({
      // `peer` starts only once `work` has read what stops it launching, then goes through its
      // settings, catalogue and outcome. A `work` that did not wait for its own settings has
      // published before that.
      beforeStatus: (id) => (id === "work" ? held.promise : foundUnlaunchable.promise),
      afterSecrets: (id) => {
        if (id === "work") foundUnlaunchable.resolve();
      },
    });
    const signInCommand = () => ["tool", "login"];
    manager.replacePluginProviders([
      plugin("inst", hooks({ signInCommand }), { getCatalogCacheKey: async () => "shared" }),
    ]);
    const outcomes: unknown[] = [];
    manager.on("change", ({ current }) => {
      const entry = publishedWorkEntry(current);
      if (entry?.status === "error") outcomes.push(entry.instanceSettings?.secretStatus);
      if (publishedEntry("peer", current)?.status === "error") peerFailed.resolve();
    });
    manager.applyMutableProviderConfig({
      work: { extends: "inst", label: "Work", instanceSettings: { config: { mode: "managed" } } },
      peer: { extends: "inst", label: "Peer", instanceSettings: { config: { mode: "managed" } } },
    });
    const listed = workEntry();

    await peerFailed.promise;
    expect(outcomes).toEqual([]);
    held.resolve();
    await listed;

    expect(outcomes[0]).toEqual({ apiKey: false });
  });

  test("a secret save publishes what it returns without asking the provider twice", async () => {
    let statusReads = 0;
    let commands = 0;
    useStorage({
      beforeStatus: async () => {
        statusReads += 1;
      },
    });
    const signInCommand = () => {
      commands += 1;
      return ["tool", "login"];
    };
    manager.replacePluginProviders([plugin("inst", hooks({ signInCommand }))]);
    useInstance();
    await workEntry();
    // Listening, unlike reading the snapshot, starts no reads of its own.
    let published: ReturnType<typeof publishedWorkEntry>;
    manager.on("change", ({ current }) => {
      published = publishedWorkEntry(current);
    });
    statusReads = 0;

    const saved = await manager.setInstanceSecrets("work", { apiKey: "sk" });
    const reads = statusReads;

    expect(saved).toEqual({ apiKey: true });
    expect(published).toMatchObject({
      instanceSettings: { secretStatus: saved },
      signInCommand: "tool login",
    });
    // At most one read to answer the save and one to describe the instance.
    expect(reads).toBeLessThanOrEqual(2);
    // Shutting down waits out every hook still running.
    await manager.shutdown();
    expect(commands).toBe(1);
  });

  test("an instance keeps its settings while it reloads and after a relabel", async () => {
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    await workEntry();

    useInstance("inst", "Renamed");

    expect(publishedWorkEntry()).toMatchObject({
      label: "Renamed",
      instanceSettings: { secretStatus: { apiKey: true } },
    });
    manager.invalidateProviders(["work"]);
    expect(publishedWorkEntry()).toMatchObject({
      status: "loading",
      instanceSettings: { secretStatus: { apiKey: true } },
    });
  });

  const configurable = (): ProviderInstanceHooks =>
    hooks({
      instanceSettings: {
        schema: z.object({ baseUrl: z.string().optional() }),
        fields: [
          { type: "secret", key: "apiKey", label: "API key", required: true },
          { type: "text", key: "baseUrl", label: "Base URL" },
        ],
      },
    });

  /** The settings of `work` in every snapshot published while an edit is applied. */
  async function settingsPublishedDuring(edit: () => void) {
    const published: unknown[] = [];
    manager.on("change", ({ current }) => {
      published.push(publishedWorkEntry(current)?.instanceSettings);
    });
    edit();
    published.push(publishedWorkEntry()?.instanceSettings);
    await workEntry();
    published.push(publishedWorkEntry()?.instanceSettings);
    return published;
  }

  test("every snapshot published across a settings edit carries the saved settings", async () => {
    manager.replacePluginProviders([plugin("inst", configurable())]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    await workEntry();

    const published = await settingsPublishedDuring(() =>
      manager.applyMutableProviderConfig({
        work: {
          extends: "inst",
          label: "Work",
          instanceSettings: { config: { mode: "managed" }, baseUrl: "https://llm.example.test" },
        },
      }),
    );

    expect(published.length).toBeGreaterThan(2);
    for (const settings of published) {
      expect(settings).toMatchObject({
        values: { baseUrl: "https://llm.example.test" },
        secretStatus: { apiKey: true },
      });
    }
  });

  test("an instance moved to another provider does not report the old provider's secrets", async () => {
    manager.replacePluginProviders([
      plugin("inst", configurable()),
      plugin("other", configurable()),
    ]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    await workEntry();

    const published = await settingsPublishedDuring(() => useInstance("other"));

    expect(published).not.toContainEqual(
      expect.objectContaining({ secretStatus: { apiKey: true } }),
    );
    expect(published.at(-1)).toMatchObject({ secretStatus: { apiKey: false } });
  });

  test("built-in providers take their instance hooks from the manager's options", async () => {
    manager.destroy();
    manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
      builtinInstanceHooks: { codex: hooks() },
    });
    manager.applyMutableProviderConfig({ codex: { enabled: false } });

    const codex = (await manager.listProviders({ wait: true })).find((e) => e.provider === "codex");

    expect(codex?.instanceSettings?.fields.map((field) => field.key)).toEqual(["config", "apiKey"]);
  });

  test("an instance offers its sign-in command once it can resolve", async () => {
    manager.replacePluginProviders([
      plugin(
        "inst",
        hooks({
          signInCommand: (ctx) => [`TOOL_HOME=${ctx.directories.config?.path}`, "tool", "login"],
        }),
      ),
    ]);
    useInstance();
    const unresolved = await workEntry();
    expect(unresolved?.status).toBe("error");
    expect(unresolved).not.toHaveProperty("signInCommand");

    await manager.setInstanceSecrets("work", { apiKey: "sk-secret" });
    const entry = await workEntry();

    expect(entry?.status).toBe("ready");
    expect(entry?.signInCommand).toContain(path.join(home, "providers", "work"));
    expect(entry?.signInCommand).toContain("tool login");
    expect(JSON.stringify(entry)).not.toContain("sk-secret");
  });

  test("the first status after a required key is cleared has no sign-in command", async () => {
    manager.replacePluginProviders([
      plugin("inst", hooks({ signInCommand: () => ["tool", "login"] })),
    ]);
    useInstance();
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    expect((await workEntry())?.signInCommand).toBe("tool login");
    const { statuses } = recordStatuses(manager, "work");

    await manager.setInstanceSecrets("work", { apiKey: null });
    await workEntry();

    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses).toEqual(statuses.map(() => NO_COMMAND));
  });

  type SignInAnswer = () => readonly string[] | Promise<readonly string[]>;

  /**
   * Instances `ids`, settled and offering `tool login`, on faked timers from here on. The statuses
   * recorded are `work`'s. `rebuild` returns once the rebuilt instance's hook has been asked.
   */
  async function offeringSignIn(ids: readonly string[] = ["work"]) {
    const answers = new Map<string, SignInAnswer>(ids.map((id) => [id, () => ["tool", "login"]]));
    manager.replacePluginProviders([
      plugin("inst", hooks({ signInCommand: async (ctx) => await answers.get(ctx.id)!() })),
    ]);
    // The config is applied whole, so every instance is named each time.
    const envs = new Map<string, Record<string, string>>(ids.map((id) => [id, {}]));
    const configure = () =>
      manager.applyMutableProviderConfig(
        Object.fromEntries(
          Array.from(envs, ([id, env]) => [
            id,
            {
              extends: "inst",
              label: id,
              env,
              instanceSettings: { config: { mode: "managed" } },
            },
          ]),
        ),
      );
    configure();
    for (const id of ids) await manager.setInstanceSecrets(id, { apiKey: "sk" });
    await manager.refreshSettingsSnapshot({ providers: [...ids] });
    const recorded = recordStatuses(manager, "work");
    // Only timers: the instance's files and database still answer in their own time.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    async function rebuild(edit: string, next: SignInAnswer, id = "work") {
      const asked = Promise.withResolvers<void>();
      answers.set(id, () => {
        asked.resolve();
        return next();
      });
      envs.set(id, { EDIT: edit });
      configure();
      await asked.promise;
    }

    return { ...recorded, rebuild };
  }

  /** Let whatever has answered run, without any time passing. */
  const runAnswered = () => vi.advanceTimersByTimeAsync(0);

  test("subscribers hear nothing until a rebuilt instance's command is read, then at once", async () => {
    const { statuses, invalidated, rebuild } = await offeringSignIn();
    const command = Promise.withResolvers<string[]>();
    await rebuild("1", () => command.promise);
    await vi.advanceTimersByTimeAsync(SIGN_IN_COMMAND_HOLD_MS - 1);
    expect(statuses).toEqual([]);

    command.resolve(["tool", "login", "--again"]);
    await runAnswered();

    expect(statuses).toEqual(["tool login --again"]);
    expect(invalidated).toEqual([expect.arrayContaining(["work"])]);
  });

  test("a command slower than the bound follows the status that stopped waiting for it", async () => {
    const { statuses, rebuild } = await offeringSignIn();
    const command = Promise.withResolvers<string[]>();
    await rebuild("1", () => command.promise);

    await vi.advanceTimersByTimeAsync(SIGN_IN_COMMAND_HOLD_MS);
    expect(statuses).toEqual([NO_COMMAND]);

    command.resolve(["tool", "login"]);
    await vi.advanceTimersByTimeAsync(SIGN_IN_COMMAND_HOLD_MS);
    expect(statuses.at(-1)).toBe("tool login");
  });

  test("instances held together are released in one status once both are read", async () => {
    const { statuses, invalidated, rebuild } = await offeringSignIn(["work", "other"]);
    const other = recordStatuses(manager, "other");
    const first = Promise.withResolvers<string[]>();
    const second = Promise.withResolvers<string[]>();
    await rebuild("1", () => first.promise);
    await rebuild("1", () => second.promise, "other");

    first.resolve(["tool", "login", "--work"]);
    await runAnswered();
    expect(statuses).toEqual([]);

    second.resolve(["tool", "login", "--other"]);
    await runAnswered();

    expect(statuses).toEqual(["tool login --work"]);
    expect(other.statuses).toEqual(["tool login --other"]);
    expect(invalidated).toEqual([expect.arrayContaining(["work", "other"])]);
  });

  test("an instance that joins a hold waits only until its deadline", async () => {
    const { rebuild } = await offeringSignIn(["work", "other"]);
    const other = recordStatuses(manager, "other");
    const slow = Promise.withResolvers<string[]>();
    await rebuild("1", () => slow.promise);
    await vi.advanceTimersByTimeAsync(SIGN_IN_COMMAND_HOLD_MS - 1);
    await rebuild("1", () => slow.promise, "other");

    await vi.advanceTimersByTimeAsync(1);

    expect(other.statuses).toEqual([NO_COMMAND]);
    expect(other.invalidated).toEqual([expect.arrayContaining(["work", "other"])]);
    slow.resolve(["tool", "login"]);
  });

  test("a sign-in command read that throws releases the status without it", async () => {
    const { statuses, rebuild } = await offeringSignIn();

    await rebuild("1", () => {
      throw new Error("no command");
    });
    await runAnswered();

    expect(statuses).toEqual([NO_COMMAND]);
  });

  test("removing an instance whose command is being read releases the status at once", async () => {
    const { statuses, invalidated, rebuild } = await offeringSignIn();
    const command = Promise.withResolvers<string[]>();
    await rebuild("1", () => command.promise);

    manager.applyMutableProviderConfig({}, { removeProviders: ["work"] });
    await runAnswered();

    expect(statuses).toEqual([NOT_LISTED]);
    expect(invalidated).toEqual([expect.arrayContaining(["work"])]);
    command.resolve(["tool", "login"]);
  });

  test("an instance rebuilt while its command is being read publishes only the newest", async () => {
    const { statuses, rebuild } = await offeringSignIn();
    const first = Promise.withResolvers<string[]>();
    await rebuild("1", () => first.promise);
    const second = rebuild("2", () => ["tool", "login", "--second"]);
    expect(statuses).toEqual([]);

    // The replacement takes over the instance's files once the first read is done with them.
    first.resolve(["tool", "login", "--first"]);
    await second;
    await runAnswered();

    expect(statuses).toEqual(["tool login --second"]);
  });

  test("stopping the daemon while a command is being read publishes nothing", async () => {
    const { statuses, rebuild } = await offeringSignIn();
    const command = Promise.withResolvers<string[]>();
    await rebuild("1", () => command.promise);

    const stopped = manager.shutdown();
    await vi.advanceTimersByTimeAsync(SIGN_IN_COMMAND_HOLD_MS);
    command.resolve(["tool", "login"]);
    await stopped;

    expect(statuses).toEqual([]);
  });

  test("a change to an instance's secrets names the providers whose usage is now stale", async () => {
    const changed: string[][] = [];
    manager.onInstanceSecretsChanged((providers) => changed.push([...providers]));
    manager.replacePluginProviders([plugin("inst", hooks())]);
    useInstance();

    await manager.setInstanceSecrets("work", { apiKey: "sk" });

    expect(changed).toEqual([["work", "inst"]]);
  });

  test("a changed secret drops the saved catalogue the old one produced", async () => {
    const catalogCachePath = path.join(home, "catalog-cache.json");
    /** A catalogue that names the key it was read with, and cannot be read without one. */
    const keyed: ProviderRegistration = {
      ...plugin(
        "inst",
        hooks({
          instanceSettings: {
            schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
            fields: [
              { type: "directory", key: "config", label: "Config" },
              { type: "secret", key: "apiKey", label: "API key" },
            ],
          },
        }),
      ),
      catalogRefresh: "on_demand",
      connect: async (request) => {
        const key = request.launch?.env.INSTANCE_KEY;
        if (!key) throw new Error("sign in first");
        return await catalogConnection({ model: key })(request);
      },
    };
    const start = () => {
      manager.destroy();
      manager = new ProviderSnapshotManager({
        logger: createTestLogger(),
        instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
        catalogCachePath,
      });
      manager.replacePluginProviders([keyed]);
      manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work" } });
    };
    start();
    await manager.setInstanceSecrets("work", { apiKey: "sk-old" });
    expect(await workEntry()).toMatchObject({ status: "ready", models: [{ id: "sk-old" }] });

    await manager.setInstanceSecrets("work", { apiKey: null });
    await manager.shutdown();
    start();

    expect(await workEntry()).toMatchObject({ status: "error" });
  });

  test("a config edit releases the client it replaces", async () => {
    const closed: (string | undefined)[] = [];
    manager.replacePluginProviders([
      {
        ...plugin("inst", hooks()),
        connect: (request) => {
          const edit = request.launch?.env.EDIT;
          return catalogConnection({ onClose: () => closed.push(edit) })(request);
        },
      },
    ]);
    const configure = (env: Record<string, string>) =>
      manager.applyMutableProviderConfig({ work: { extends: "inst", label: "Work", env } });
    configure({ EDIT: "1" });
    await manager.setInstanceSecrets("work", { apiKey: "sk" });
    await manager.getAgentManagerProviderState().clients.work.fetchCatalog({ scope: "global" });
    expect(closed).not.toContain("1");

    configure({ EDIT: "2" });

    await expect.poll(() => closed, { timeout: 10_000 }).toContain("1");
  });
});

describe("built-in Claude and Codex instances", () => {
  const SECRET = "sk-zai-only-in-the-secrets-file";
  let home: string;
  let database: DaemonDatabase;
  let manager: ProviderSnapshotManager;

  // No CLI is installed for these providers, so listing them starts no process.
  const missing = () => ({ command: [path.join(home, "no-such-cli")] });
  const configured = () => ({
    claude: missing(),
    codex: missing(),
    copilot: { enabled: false },
    opencode: { enabled: false },
    pi: { enabled: false },
    omp: { enabled: false },
  });
  const instances = () => ({
    ...configured(),
    "claude-work": {
      extends: "claude",
      label: "Claude (Work)",
      instanceSettings: { configDir: { mode: "managed" } },
    },
    "claude-zai": {
      extends: "claude",
      label: "Claude (Z.AI)",
      instanceSettings: { credentialSource: "api_key", baseUrl: "https://api.z.ai/api/anthropic" },
    },
    "codex-work": {
      extends: "codex",
      label: "Codex (Work)",
      instanceSettings: { codexHome: { mode: "managed" } },
    },
  });

  const settles = { timeout: 10_000 };

  async function entries() {
    const listed = await manager.listProviders({ wait: true });
    return Object.fromEntries(listed.map((entry) => [entry.provider, entry]));
  }

  /** Every file under the daemon home that mentions the secret. */
  async function filesHoldingSecret(): Promise<string[]> {
    const found = await readdir(home, { recursive: true, withFileTypes: true });
    const files = found.filter((entry) => entry.isFile());
    const holding = await Promise.all(
      files.map(async (entry) => {
        const file = path.join(entry.parentPath, entry.name);
        const content = await readFile(file, "utf8");
        return content.includes(SECRET) ? path.relative(home, file) : null;
      }),
    );
    return holding.filter((file): file is string => file !== null);
  }

  beforeEach(async () => {
    home = await createTempDir("snapshot-builtin-instances-");
    database = openProviderInstanceTestDatabase(path.join(home, "paseo.db"));
    manager = new ProviderSnapshotManager({
      logger: createTestLogger(),
      instanceStorage: createProviderInstanceStorage({ paseoHome: home, database }),
      builtinInstanceHooks: {
        // Removing an instance on macOS would otherwise reach the developer's Keychain.
        claude: createClaudeInstanceHooks({ runSecurity: async () => {} }),
        codex: codexInstanceHooks,
      },
    });
    manager.applyMutableProviderConfig(instances());
  });

  afterEach(async () => {
    await manager.shutdown();
    database.close();
  });

  test("the default providers offer their settings and their terminal sign-in command", async () => {
    const { claude, codex } = await entries();

    expect(claude.instanceSettings).toMatchObject({
      values: {},
      secretStatus: { apiKey: false, oauthToken: false },
    });
    expect(claude.instanceSettings?.fields.map((field) => field.key)).toEqual([
      "configDir",
      "shareStaticConfig",
      "credentialSource",
      "apiKey",
      "oauthToken",
      "baseUrl",
    ]);
    expect(codex.instanceSettings).toMatchObject({ values: {}, secretStatus: { apiKey: false } });
    expect(codex.instanceSettings?.fields.map((field) => field.key)).toEqual([
      "codexHome",
      "shareStaticConfig",
      "credentialSource",
      "apiKey",
      "baseUrl",
    ]);
    await expect
      .poll(async () => (await entries()).claude.signInCommand, settles)
      .toBe("claude auth login");
    await expect
      .poll(async () => (await entries()).codex.signInCommand, settles)
      .toBe("codex login");
  });

  test("accounts with their own directories run side by side, each with its own sign-in", async () => {
    await entries();
    await expect
      .poll(async () => (await entries())["claude-work"].signInCommand, settles)
      .toContain(
        createProviderInstanceStorage({ paseoHome: home, database }).directoryPath("claude-work"),
      );
    await expect
      .poll(async () => (await entries())["codex-work"].signInCommand, settles)
      .toContain(
        createProviderInstanceStorage({ paseoHome: home, database }).directoryPath("codex-work"),
      );

    const { clients } = manager.getAgentManagerProviderState();
    const workStore = clients["codex-work"].nativeSessionStoreKey?.();
    const defaultStore = clients.codex.nativeSessionStoreKey?.();
    expect(workStore).toEqual(expect.any(String));
    expect(defaultStore).toEqual(expect.any(String));
    expect(workStore).not.toBe(defaultStore);
  });

  /** What every status published after `provider`'s settings change says about its command. */
  async function statusesAfter(provider: "claude-work" | "codex-work", settings: object) {
    const signInCommand = async () => (await entries())[provider].signInCommand;
    await expect.poll(signInCommand, settles).toEqual(expect.any(String));
    const { statuses } = recordStatuses(manager, provider);
    const saved = instances()[provider];
    manager.applyMutableProviderConfig({
      [provider]: { ...saved, instanceSettings: { ...saved.instanceSettings, ...settings } },
    });
    await entries();
    expect(statuses.length).toBeGreaterThan(0);
    return statuses;
  }

  test.each([
    ["claude-work", "a toggle", { shareStaticConfig: true }],
    ["claude-work", "the Base URL", { baseUrl: "https://llm.example.test" }],
    ["codex-work", "a toggle", { shareStaticConfig: true }],
    ["codex-work", "the Base URL", { baseUrl: "https://llm.example.test/v1" }],
  ] as const)(
    "%s keeps its sign-in command in every status after %s changes",
    async (provider, _field, settings) => {
      const statuses = await statusesAfter(provider, settings);

      expect(statuses).toEqual(statuses.map(() => expect.stringContaining("login")));
    },
  );

  test.each(["claude-work", "codex-work"] as const)(
    "%s drops its sign-in command in the first status after it moves to an API key",
    async (provider) => {
      const statuses = await statusesAfter(provider, { credentialSource: "api_key" });

      expect(statuses).toEqual(statuses.map(() => NO_COMMAND));
    },
  );

  test("a gateway key lives in the secrets file and nowhere a client can read", async () => {
    await manager.setInstanceSecrets("claude-zai", { apiKey: SECRET });
    const listed = await entries();

    expect(listed["claude-zai"].instanceSettings).toMatchObject({
      values: { credentialSource: "api_key", baseUrl: "https://api.z.ai/api/anthropic" },
      secretStatus: { apiKey: true },
    });
    const { clients } = manager.getAgentManagerProviderState();
    await expect(clients["claude-zai"].resolveUsageLaunch?.()).resolves.toMatchObject({
      env: { ANTHROPIC_API_KEY: SECRET, ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" },
    });
    expect(JSON.stringify([listed, manager.getSnapshot()])).not.toContain(SECRET);
    const files = await filesHoldingSecret();
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((file) => file === "paseo.db" || file === "paseo.db-wal")).toBe(true);
    expect(existsSync(path.join(home, "provider-secrets.json"))).toBe(false);
  });

  test("deleting instances removes their directories and keys", async () => {
    await manager.setInstanceSecrets("claude-zai", { apiKey: SECRET });
    const { clients } = manager.getAgentManagerProviderState();
    await clients["codex-work"].resolveUsageLaunch?.();
    await clients["claude-work"].resolveUsageLaunch?.();
    const storage = createProviderInstanceStorage({ paseoHome: home, database });
    const directories = ["claude-work", "codex-work"].map((id) => storage.directoryPath(id));
    const existing = () => directories.filter((directory) => existsSync(directory));
    expect(existing()).toEqual(directories);

    manager.applyMutableProviderConfig(configured(), {
      removeProviders: ["claude-work", "claude-zai", "codex-work"],
    });

    const hasZaiSecret = async () =>
      (await storage.forInstance("claude-zai", "claude").secretStatus(["apiKey"])).apiKey;
    await expect.poll(existing, settles).toEqual([]);
    await expect.poll(hasZaiSecret, settles).toBe(false);
  });
});
