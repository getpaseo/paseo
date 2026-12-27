import { homedir } from "node:os";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { build } from "esbuild";
import { z } from "zod";
import { DirectoryFieldValueSchema } from "@getpaseo/plugin/server/provider";
import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
} from "@getpaseo/plugin/server/provider";
import {
  createInProcessInstancePort,
  createInstancePort,
  createInstanceRuntimeClient,
  createProviderInstanceStorage,
  createWorkerInstancePort,
  linkStaticEntries,
  ProviderInstanceConfigurationError,
  providerInstancesSchema,
  SymlinkUnavailableError,
  type InstanceHookAdapter,
  type ProviderInstanceRuntime,
  type ProviderInstanceStorage,
  type WorkerInstanceCall,
} from "./index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../../database/index.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  checkClientAvailability,
  type AgentCapabilityFlags,
  type AgentClient,
  type AgentSessionConfig,
} from "../agent-sdk-types.js";
import { ResolvedInstanceSchema, WorkerInstanceRequestSchema } from "./worker.js";
import { createTestAgentClient } from "../../test-utils/fake-agent-client.js";
import { createInstanceDirectories } from "./internal/directories.js";
import { createInstanceSecrets, type InstanceSecrets } from "./internal/secrets.js";

const isPosix = process.platform !== "win32";
let home: string;
let database: DaemonDatabase;
let storage: ProviderInstanceStorage;

const dbFile = () => path.join(home, "paseo.db");
const legacySecretsFile = () => path.join(home, "provider-secrets.json");
const managedPath = (id: string) => path.join(home, "providers", id);

function openDatabase(filePath = dbFile()): DaemonDatabase {
  return openDaemonDatabase({
    path: filePath,
    modules: [providerInstancesSchema],
    logger: createTestLogger(),
  });
}

function reopenStorage(): ProviderInstanceStorage {
  database.close();
  database = openDatabase();
  return createProviderInstanceStorage({ paseoHome: home, database });
}

beforeEach(() => {
  home = createTempDirSync("paseo-instances-");
  database = openDatabase();
  storage = createProviderInstanceStorage({ paseoHome: home, database });
});

afterEach(() => {
  database.close();
  removeTempDirSync(home);
});

function mode(target: string): number {
  return statSync(target).mode & 0o777;
}

function storedSecrets(id: string): Record<string, string> {
  const rows = database.read((sql) =>
    sql.all<{ secret_key: string; secret_value: string }>(
      "SELECT secret_key, secret_value FROM provider_instance_secrets WHERE instance_id = ?",
      id,
    ),
  );
  return Object.fromEntries(rows.map((row) => [row.secret_key, row.secret_value]));
}

function recordedOwner(id: string): string | undefined {
  return (
    database.read((sql) =>
      sql.get<{ owner_provider: string | null }>(
        "SELECT owner_provider FROM provider_instances WHERE instance_id = ?",
        id,
      ),
    )?.owner_provider ?? undefined
  );
}

function instanceRows(): Array<{
  instance_id: string;
  owner_provider: string | null;
  owns_directory: number;
  deletion_pending: number;
}> {
  return database.read((sql) =>
    sql.all(
      "SELECT instance_id, owner_provider, owns_directory, deletion_pending FROM provider_instances ORDER BY instance_id",
    ),
  );
}

/**
 * Gives work that does not wait for what it should wait for the chance to show itself: yields to
 * the event loop until `happened` is true. Code that waits correctly never makes it true, so this
 * gives up after a fixed number of turns, which is not a duration.
 */
async function yieldUntil(happened: () => boolean): Promise<void> {
  // Only for a signal that is reached without file I/O, so one turn already runs its whole path.
  for (let turn = 0; turn < 500 && !happened(); turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("instance directories", () => {
  test("a failed ownership write leaves the directory available to retry", async () => {
    const secrets = createInstanceSecrets(database);
    let fail = true;
    const state = createProviderInstanceStorage({
      paseoHome: home,
      database,
      secrets: {
        ...secrets,
        async recordDirectory(id) {
          if (fail) {
            fail = false;
            throw new Error("disk full");
          }
          await secrets.recordDirectory(id);
        },
      },
    }).forInstance("work", "claude");
    await expect(state.ensureDirectory()).rejects.toThrow("disk full");
    expect(existsSync(managedPath("work"))).toBe(false);
    await expect(state.ensureDirectory()).resolves.toBe(managedPath("work"));
  });

  test("launches that overlap on first use share the directory one of them creates", async () => {
    const state = storage.forInstance("work", "claude");

    const directories = await Promise.all([state.ensureDirectory(), state.ensureDirectory()]);

    expect(directories).toEqual([managedPath("work"), managedPath("work")]);
    await state.retire(async () => {});
    expect(existsSync(managedPath("work"))).toBe(false);
  });

  test("launches that overlap never adopt a folder the user already had there", async () => {
    mkdirSync(managedPath("work"), { recursive: true });
    const state = storage.forInstance("work", "claude");

    const launches = await Promise.allSettled([state.ensureDirectory(), state.ensureDirectory()]);

    expect(launches.map((launch) => launch.status)).toEqual(["rejected", "rejected"]);
    await state.retire(async () => {});
    expect(existsSync(managedPath("work"))).toBe(true);
  });

  test.each([
    { owner: "claude", pendingDeletion: 0, ownsDirectory: 1, removed: true },
    { owner: null, pendingDeletion: 1, ownsDirectory: 1, removed: true },
    { owner: "claude", pendingDeletion: 0, ownsDirectory: 0, removed: false },
  ])(
    "takeover respects persisted directory ownership %o",
    async ({ owner, pendingDeletion, ownsDirectory, removed }) => {
      mkdirSync(managedPath("work"), { recursive: true });
      database.write((sql) => {
        sql.run(
          "INSERT INTO provider_instances (instance_id, owner_provider, owns_directory, deletion_pending) VALUES (?, ?, ?, ?)",
          "work",
          owner,
          ownsDirectory,
          pendingDeletion,
        );
      });
      await storage.forInstance("work", "codex").readSecrets();
      expect(existsSync(managedPath("work"))).toBe(!removed);
    },
  );

  test.skipIf(!isPosix)("managed fields refuse a linked home", async () => {
    const target = path.join(home, "target");
    mkdirSync(target);
    mkdirSync(path.dirname(managedPath("work")));
    symlinkSync(target, managedPath("work"));
    const state = storage.forInstance("work", "claude");

    await expect(state.ensureDirectory()).rejects.toThrow(/EEXIST/);
  });

  test("allocates a private directory under the daemon home", async () => {
    const state = storage.forInstance("claude-work", "claude");

    const dir = await state.ensureDirectory();

    expect(dir).toBe(managedPath("claude-work"));
    expect(dir.endsWith(path.sep)).toBe(false);
    expect(existsSync(dir)).toBe(true);
    if (isPosix) expect(mode(dir)).toBe(0o700);
    expect(await state.ensureDirectory()).toBe(dir);
  });

  test("keeps the daemon home's own spelling, so two spellings never share a directory", async () => {
    const decomposedHome = path.join(home, "cafe\u0301");
    const composedHome = path.join(home, "caf\u00e9");

    const decomposed = await createProviderInstanceStorage({ paseoHome: decomposedHome, database })
      .forInstance("work", "claude")
      .ensureDirectory();
    const composed = createProviderInstanceStorage({
      paseoHome: composedHome,
      database,
    }).directoryPath("work");

    expect(decomposed).toBe(path.join(decomposedHome, "providers", "work"));
    expect(composed).toBe(path.join(composedHome, "providers", "work"));
    expect(existsSync(decomposed)).toBe(true);
  });

  test.each(["../escape", "a/b", "a\\b", "..", ".hidden", "Upper", "", "-lead", "x/../../y"])(
    "rejects the instance id %j before touching anything",
    (id) => {
      expect(() => storage.forInstance(id, "claude")).toThrow(/provider id/i);
      expect(instanceRows()).toEqual([]);
      expect(existsSync(legacySecretsFile())).toBe(false);
    },
  );

  test("retiring removes the directory and everything in it, and again is not an error", async () => {
    const state = storage.forInstance("work", "claude");
    const dir = await state.ensureDirectory();
    writeFileSync(path.join(dir, "login.json"), "{}");

    await state.retire(async () => {});

    expect(existsSync(dir)).toBe(false);
    await expect(
      storage.forInstance("work", "claude").retire(async () => {}),
    ).resolves.toBeUndefined();
  });
});

describe("instance secrets", () => {
  test("stores secrets in private SQLite tables apart from config.json", async () => {
    await storage.forInstance("zai", "claude").setSecrets({ apiKey: "sk-1" });

    expect(instanceRows()).toEqual([
      { instance_id: "zai", owner_provider: "claude", owns_directory: 0, deletion_pending: 0 },
    ]);
    expect(storedSecrets("zai")).toEqual({ apiKey: "sk-1" });
    if (isPosix) expect(mode(dbFile())).toBe(0o600);
    expect(existsSync(legacySecretsFile())).toBe(false);
    expect(existsSync(path.join(home, "config.json"))).toBe(false);
    expect(await storage.forInstance("zai", "claude").readSecrets()).toEqual({ apiKey: "sk-1" });
    expect(await storage.forInstance("other", "claude").readSecrets()).toEqual({});
  });

  test("a string sets a key, null clears it, and omitted keys stay", async () => {
    const state = storage.forInstance("zai", "claude");
    await state.setSecrets({ apiKey: "sk-1", token: "t-1", region: "r-1" });
    await state.setSecrets({ apiKey: "sk-2", token: null });

    expect(await state.readSecrets()).toEqual({ apiKey: "sk-2", region: "r-1" });
    await state.setSecrets({ apiKey: null, region: null });
    expect(storedSecrets("zai")).toEqual({});
  });

  test("reports which keys are set without returning values", async () => {
    const state = storage.forInstance("zai", "claude");
    await state.setSecrets({ apiKey: "sk-1" });

    expect(await state.secretStatus(["apiKey", "token"])).toEqual({
      apiKey: true,
      token: false,
    });
  });

  test("retiring an instance drops only its entry", async () => {
    const a = storage.forInstance("a", "claude");
    await a.setSecrets({ k: "1" });
    await storage.forInstance("b", "claude").setSecrets({ k: "2" });

    await a.retire(async () => {});

    expect(storedSecrets("a")).toEqual({});
    expect(storedSecrets("b")).toEqual({ k: "2" });
  });

  test("a state for another provider replaces the earlier one, which can no longer read or retire", async () => {
    const claude = storage.forInstance("work", "claude");
    await claude.setSecrets({ apiKey: "claude-key" });
    const codex = storage.forInstance("work", "codex");
    await codex.setSecrets({ apiKey: "codex-key" });

    await expect(claude.readSecrets()).rejects.toThrow(ProviderInstanceConfigurationError);
    await expect(claude.setSecrets({ apiKey: "late" })).rejects.toThrow(/removed/);
    await expect(claude.retire(async () => {})).rejects.toThrow(/replaced/);
    expect(claude.isRetired()).toBe(true);
    expect(storedSecrets("work")).toEqual({ apiKey: "codex-key" });
  });

  test("a newer state for the same provider also replaces the earlier one", async () => {
    const first = storage.forInstance("work", "claude");
    await first.setSecrets({ apiKey: "key" });
    const second = storage.forInstance("work", "claude");

    await expect(first.readSecrets()).rejects.toThrow(/removed/);
    expect(await second.readSecrets()).toEqual({ apiKey: "key" });
  });

  test("upgrades an existing paseo.db cleanly via schema_versions", async () => {
    const existingDbPath = path.join(home, "existing.db");
    const prior = openDaemonDatabase({
      path: existingDbPath,
      modules: [
        {
          name: "existing_store",
          migrations: [
            { up: (sql) => sql.exec("CREATE TABLE existing_items (id TEXT PRIMARY KEY)") },
          ],
        },
      ],
      logger: createTestLogger(),
    });
    prior.write((sql) => sql.run("INSERT INTO existing_items (id) VALUES ('kept')"));
    prior.close();

    const upgraded = openDaemonDatabase({
      path: existingDbPath,
      modules: [
        {
          name: "existing_store",
          migrations: [
            { up: (sql) => sql.exec("CREATE TABLE existing_items (id TEXT PRIMARY KEY)") },
          ],
        },
        providerInstancesSchema,
      ],
      logger: createTestLogger(),
    });
    try {
      const version = upgraded.read((sql) =>
        sql.get<{ version: number; min_reader_version: number }>(
          "SELECT version, min_reader_version FROM schema_versions WHERE module = ?",
          "provider_instances",
        ),
      );
      expect(version).toEqual({ version: 1, min_reader_version: 1 });
      expect(
        upgraded.read((sql) => sql.get<{ id: string }>("SELECT id FROM existing_items")),
      ).toEqual({ id: "kept" });
      const upgradedStorage = createProviderInstanceStorage({
        paseoHome: home,
        database: upgraded,
      });
      await upgradedStorage.forInstance("zai", "claude").setSecrets({ apiKey: "sk-migrated" });
      expect(await upgradedStorage.forInstance("zai", "claude").readSecrets()).toEqual({
        apiKey: "sk-migrated",
      });
    } finally {
      upgraded.close();
    }
  });

  test("ignores a corrupt leftover provider-secrets.json without reading or modifying it", async () => {
    writeFileSync(legacySecretsFile(), "{ not json");

    await storage.forInstance("zai", "claude").setSecrets({ apiKey: "sk-1" });

    expect(await storage.forInstance("zai", "claude").readSecrets()).toEqual({ apiKey: "sk-1" });
    expect(readFileSync(legacySecretsFile(), "utf8")).toBe("{ not json");
  });

  test("abandon clears secrets and owner while keeping directory ownership and pending deletion", async () => {
    const secrets = createInstanceSecrets(database);
    await secrets.setOwner("work", "claude");
    await secrets.recordDirectory("work");
    await secrets.set("work", { apiKey: "sk-1", token: "tok-1" });

    await secrets.abandon("work");

    expect(instanceRows()).toEqual([
      { instance_id: "work", owner_provider: null, owns_directory: 1, deletion_pending: 1 },
    ]);
    expect(storedSecrets("work")).toEqual({});
    expect(await secrets.owner("work")).toBeUndefined();
    expect(await secrets.ownsDirectory("work")).toBe(true);
    expect(await secrets.hasPendingDeletion("work")).toBe(true);

    await secrets.deleteInstance("work");

    expect(instanceRows()).toEqual([]);
    expect(storedSecrets("work")).toEqual({});
  });

  test("clearing a missing key leaves no phantom instance row", async () => {
    const secrets = createInstanceSecrets(database);
    await secrets.set("missing", { apiKey: null });
    expect(instanceRows()).toEqual([]);
  });
});

describe("static entry links", () => {
  let source: string;
  let target: string;

  beforeEach(() => {
    source = path.join(home, "source");
    target = path.join(home, "target");
    mkdirSync(path.join(source, "skills"), { recursive: true });
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(source, "CLAUDE.md"), "rules");
    writeFileSync(path.join(source, "settings.json"), "mutable");
  });

  // Linking a file needs a symlink privilege that Windows hosts grant only to some users.
  test.skipIf(!isPosix)("links only the entries it is given, and again without error", async () => {
    const entries = ["CLAUDE.md", "skills", "missing"];

    expect(await linkStaticEntries({ sourceDir: source, targetDir: target, entries })).toEqual([
      { entry: "CLAUDE.md", status: "linked" },
      { entry: "skills", status: "linked" },
      { entry: "missing", status: "missing_source" },
    ]);
    expect(readlinkSync(path.join(target, "CLAUDE.md"))).toBe(path.join(source, "CLAUDE.md"));
    expect(existsSync(path.join(target, "settings.json"))).toBe(false);
    const again = await linkStaticEntries({ sourceDir: source, targetDir: target, entries });
    expect(again.map((result) => result.status)).toEqual([
      "already_linked",
      "already_linked",
      "missing_source",
    ]);
  });

  test("never replaces something that is already there", async () => {
    writeFileSync(path.join(target, "CLAUDE.md"), "my own rules");

    const [result] = await linkStaticEntries({
      sourceDir: source,
      targetDir: target,
      entries: ["CLAUDE.md"],
    });

    expect(result).toEqual({ entry: "CLAUDE.md", status: "kept_existing" });
    expect(lstatSync(path.join(target, "CLAUDE.md")).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(target, "CLAUDE.md"), "utf8")).toBe("my own rules");
  });

  test.each(["../settings.json", "/etc/passwd", "a/b"])("rejects the entry %j", async (entry) => {
    await expect(
      linkStaticEntries({ sourceDir: source, targetDir: target, entries: [entry] }),
    ).rejects.toThrow(/static entry/i);
  });

  test("explains a missing symlink permission instead of leaking the errno", async () => {
    const denied = () =>
      Promise.reject(Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }));

    await expect(
      linkStaticEntries({
        sourceDir: source,
        targetDir: target,
        entries: ["CLAUDE.md"],
        symlink: denied,
      }),
    ).rejects.toThrow(SymlinkUnavailableError);
  });

  test.skipIf(!isPosix)("a dangling link at the destination counts as taken", async () => {
    symlinkSync(path.join(home, "nowhere"), path.join(target, "CLAUDE.md"));

    const [result] = await linkStaticEntries({
      sourceDir: source,
      targetDir: target,
      entries: ["CLAUDE.md"],
    });

    expect(result.status).toBe("kept_existing");
  });
});

describe("instance port", () => {
  const settingsSchema = z.object({
    config: DirectoryFieldValueSchema.optional(),
    credentialSource: z.enum(["login", "api_key"]).default("login"),
    baseUrl: z.string().optional(),
  });
  type Settings = z.infer<typeof settingsSchema>;

  function makeHooks(
    overrides: Partial<ProviderInstanceHooks<Settings>> = {},
    secretKey = "apiKey",
  ): ProviderInstanceHooks<Settings> {
    return {
      instanceSettings: {
        schema: settingsSchema,
        fields: [
          { type: "directory", key: "config", label: "Config" },
          {
            type: "select",
            key: "credentialSource",
            label: "Sign-in",
            options: [
              { value: "login", label: "Login" },
              { value: "api_key", label: "API key" },
            ],
          },
          { type: "text", key: "baseUrl", label: "Base URL" },
          {
            type: "secret",
            key: secretKey,
            label: "API key",
            required: true,
            visibleWhen: { key: "credentialSource", equals: "api_key" },
          },
        ],
      },
      ...overrides,
    };
  }

  function makePort(
    options: {
      hooks?: ProviderInstanceHooks<Settings>;
      override?: {
        instanceSettings?: Record<string, string | { mode: string }>;
        env?: Record<string, string>;
      };
    } = {},
  ) {
    return createInProcessInstancePort({
      id: "claude-work",
      baseProvider: "claude",
      label: () => "Work",
      hooks: options.hooks ?? makeHooks(),
      override: options.override ?? {},
      storage,
    });
  }

  test("the schema default applies to directory resolution", async () => {
    let seen: ProviderInstanceContext["directories"] | undefined;
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      storage,
      override: {},
      hooks: {
        instanceSettings: {
          schema: z.object({
            config: z.object({ mode: z.literal("managed") }).default({ mode: "managed" }),
          }),
          fields: [{ type: "directory", key: "config", label: "Config" }],
        },
        resolveInstance(ctx) {
          seen = ctx.directories;
          return {};
        },
      },
    });
    await port.resolveRuntime();
    expect(seen).toEqual({ config: { mode: "managed", path: managedPath("work") } });
  });

  test("a custom directory at the managed location stays user-owned", async () => {
    const dir = managedPath("work");
    mkdirSync(dir, { recursive: true });
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      storage,
      override: { instanceSettings: { config: { mode: "custom", path: dir } } },
      hooks: {
        instanceSettings: {
          schema: z.object({}).passthrough(),
          fields: [{ type: "directory", key: "config", label: "Home" }],
        },
      },
    });
    await port.resolveRuntime();
    await port.cleanup();
    expect(existsSync(dir)).toBe(true);
  });
  test("directory fields share a lazy home retained until deletion and leave custom paths alone", async () => {
    const dir = managedPath("work");
    const custom = path.join(home, "custom");
    mkdirSync(custom);
    let seen: ProviderInstanceContext["directories"] | undefined;
    const portFor = (instanceSettings: Record<string, { mode: string; path?: string }>) =>
      createInProcessInstancePort({
        id: "work",
        baseProvider: "claude",
        label: () => "Work",
        storage,
        override: { instanceSettings },
        hooks: {
          instanceSettings: {
            schema: z.object({}).passthrough(),
            fields: ["a", "b"].map((key) => ({ type: "directory", key, label: key })),
          },
          resolveInstance(ctx) {
            seen = ctx.directories;
            return {};
          },
        },
      });
    expect((await makePort().describeSettings())?.managedDirPath).toBe(managedPath("claude-work"));
    const empty = portFor({});
    expect((await empty.describeSettings())?.managedDirPath).toBe(dir);
    await empty.resolveRuntime();
    expect(seen).toEqual({});
    const managed = portFor({ a: { mode: "managed" }, b: { mode: "managed" } });
    expect(existsSync(dir)).toBe(false);
    const entry = { mode: "managed", path: dir };
    await managed.resolveRuntime();
    expect(seen).toEqual({ a: entry, b: entry });
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
    const other = portFor({
      a: { mode: "custom", path: custom },
      b: { mode: "custom", path: " ~/test " },
    });
    await other.resolveRuntime();
    expect(seen).toEqual({
      a: { mode: "custom", path: custom },
      b: { mode: "custom", path: path.join(homedir(), "test") },
    });
    expect(existsSync(dir)).toBe(true);
    await other.cleanup();
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(custom)).toBe(true);
  });

  test("fails closed when a visible required secret is missing", async () => {
    let resolved = 0;
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => {
          resolved += 1;
          return {};
        },
      }),
      override: { instanceSettings: { credentialSource: "api_key" } },
    });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
    await expect(port.resolveRuntime()).rejects.toThrow(/API key/);
    expect(resolved).toBe(0);
  });

  test("a required secret hidden by visibleWhen does not block launch", async () => {
    const port = makePort({ override: { instanceSettings: { credentialSource: "login" } } });

    await expect(port.resolveRuntime()).resolves.toMatchObject({ env: expect.any(Object) });
  });

  test("storing the missing secret lets the next launch through", async () => {
    const port = makePort({ override: { instanceSettings: { credentialSource: "api_key" } } });
    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);

    expect(await port.setSecrets({ apiKey: "sk-1" })).toEqual({ apiKey: true });

    await expect(port.resolveRuntime()).resolves.toBeDefined();
  });

  test("clearing a secret puts the instance back in error", async () => {
    const port = makePort({ override: { instanceSettings: { credentialSource: "api_key" } } });
    await port.setSecrets({ apiKey: "sk-1" });
    await port.resolveRuntime();

    expect(await port.setSecrets({ apiKey: null })).toEqual({ apiKey: false });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
  });

  test("rejects secret updates for keys the provider never declared", async () => {
    const port = makePort();

    await expect(port.setSecrets({ nope: "x" })).rejects.toThrow(/nope/);
    await expect(port.setSecrets({ credentialSource: "x" })).rejects.toThrow(/credentialSource/);
  });

  test("rejects settings the provider's schema does not accept", async () => {
    const port = makePort({ override: { instanceSettings: { credentialSource: "oauth" } } });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
  });

  test("resolves once per generation, however many callers ask", async () => {
    let resolved = 0;
    let prepared = 0;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const port = makePort({
      hooks: makeHooks({
        async resolveInstance() {
          resolved += 1;
          entered.resolve();
          await release.promise;
          return {};
        },
        async prepareInstance() {
          prepared += 1;
        },
      }),
    });

    const both = Promise.all([port.resolveRuntime(), port.resolveRuntime()]);
    await entered.promise;
    release.resolve();
    const [first, second] = await both;
    await port.resolveRuntime();

    expect(second).toEqual(first);
    expect({ resolved, prepared }).toEqual({ resolved: 1, prepared: 1 });
  });

  test("a failed resolution is retried, not cached", async () => {
    let attempts = 0;
    const port = makePort({
      hooks: makeHooks({
        resolveInstance() {
          attempts += 1;
          if (attempts === 1) throw new Error("disk busy");
          return {};
        },
      }),
    });

    await expect(port.resolveRuntime()).rejects.toThrow("disk busy");
    await expect(port.resolveRuntime()).resolves.toBeDefined();
  });

  test("reports what the instance adds to a launch, leaving layering to the launcher", async () => {
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => ({
          unsetEnv: ["AMBIENT"],
          env: { CLAUDE_CONFIG_DIR: "/instance" },
          args: ["--home", "x"],
        }),
      }),
      override: { env: { EXPLICIT: "user" } },
    });

    await expect(port.resolveRuntime()).resolves.toEqual({
      env: { CLAUDE_CONFIG_DIR: "/instance", EXPLICIT: "user" },
      unsetEnv: ["AMBIENT"],
      args: ["--home", "x"],
    });
  });

  test("the sign-in command is a line that runs as written in the host's shell", async () => {
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => ({ env: { HOME_DIR: "/a b's" } }),
        signInCommand: (_ctx, resolved) => [
          `SIGN_IN_HOME=${resolved.env?.HOME_DIR}`,
          process.execPath,
          "-e",
          "process.stdout.write(process.env.SIGN_IN_HOME + process.argv[1])",
          " $HOME; x",
        ],
      }),
    });

    const command = await port.signInCommand();
    const after = `"${process.execPath}" -e "process.stdout.write('|' + (process.env.SIGN_IN_HOME ?? 'unset'))"`;

    // What the line sets ends with the login: the same terminal keeps its own account afterwards.
    expect(execSync(`${command} && ${after}`, { encoding: "utf8" })).toBe("/a b's $HOME; x|unset");
  });

  test.runIf(!isPosix)(
    "offers no sign-in command whose environment cmd.exe cannot scope",
    async () => {
      const port = makePort({
        hooks: makeHooks({ signInCommand: () => ["TOOL_HOME=C:\\a&b", "tool", "login"] }),
      });

      await expect(port.signInCommand()).resolves.toBeUndefined();
    },
  );

  test("never offers the key a rotation is replacing while it builds the sign-in command", async () => {
    const written = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const port = createInProcessInstancePort({
      id: "claude-work",
      baseProvider: "claude",
      label: () => "Work",
      override: { instanceSettings: { credentialSource: "api_key" } },
      // Holds the save of the new key after it reached disk, before the port hears it did.
      storage: {
        directoryPath: (id) => storage.directoryPath(id),
        forInstance(id, baseProvider) {
          const state = storage.forInstance(id, baseProvider);
          return {
            ...state,
            async setSecrets(updates) {
              await state.setSecrets(updates);
              if (updates.apiKey !== "sk-new") return;
              written.resolve();
              await finish.promise;
            },
          };
        },
      },
      hooks: makeHooks({
        resolveInstance: (ctx) => ({ env: { KEY: ctx.secrets.apiKey ?? "" } }),
        signInCommand: (_ctx, resolved) => ["tool", "login", resolved.env?.KEY ?? ""],
      }),
    });
    await port.setSecrets({ apiKey: "sk-old" });
    await port.resolveRuntime();

    const rotating = port.setSecrets({ apiKey: "sk-new" });
    await written.promise;
    const command = await port.signInCommand();
    finish.resolve();
    await rotating;

    expect(command).toBeUndefined();
  });

  test("offers no sign-in command that would only change the user's terminal", async () => {
    const port = makePort({ hooks: makeHooks({ signInCommand: () => ["TOOL_HOME=/work"] }) });

    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test.each([
    ["as an argument", (secret: string) => ["tool", "login", secret]],
    ["inside an environment assignment", (secret: string) => [`KEY=${secret}`, "tool", "login"]],
  ])("never offers a sign-in command that carries a secret %s", async (_where, argv) => {
    const port = makePort({
      hooks: makeHooks({ signInCommand: (ctx) => argv(ctx.secrets.apiKey ?? "") }),
      override: { instanceSettings: { credentialSource: "api_key" } },
    });
    await port.setSecrets({ apiKey: "sk-secret" });

    await expect(port.signInCommand()).resolves.toBeUndefined();
  });

  test("hooks see the directory only when the user turned it on, and only visible secrets", async () => {
    const seen: Array<
      Parameters<NonNullable<ProviderInstanceHooks<Settings>["resolveInstance"]>>[0]
    > = [];
    const hooks = makeHooks({
      resolveInstance(ctx) {
        seen.push(ctx);
        return {};
      },
    });
    await storage.forInstance("claude-work", "claude").setSecrets({ apiKey: "sk-1", stale: "old" });

    await makePort({
      hooks,
      override: { instanceSettings: { credentialSource: "login" } },
    }).resolveRuntime();
    await makePort({
      hooks,
      override: {
        instanceSettings: {
          config: { mode: "managed" },
          credentialSource: "api_key",
          apiKey: "leak",
        },
      },
    }).resolveRuntime();

    expect(seen[0]).toMatchObject({
      id: "claude-work",
      baseProvider: "claude",
      settings: { credentialSource: "login" },
    });
    expect(seen[0].secrets).toEqual({});
    expect(seen[0].directories).toEqual({});
    expect(seen[1]).toMatchObject({
      directories: { config: { mode: "managed", path: managedPath("claude-work") } },
      settings: { credentialSource: "api_key" },
    });
    expect(seen[1].secrets).toEqual({ apiKey: "sk-1" });
    expect(seen[1].settings).not.toHaveProperty("apiKey");
  });

  test("an instance without hooks adds only what the user set on it", async () => {
    const port = createInProcessInstancePort({
      id: "proxy",
      baseProvider: "claude",
      label: () => "Work",
      override: { env: { ANTHROPIC_BASE_URL: "https://proxy" } },
      storage,
    });

    await expect(port.resolveRuntime()).resolves.toEqual({
      env: { ANTHROPIC_BASE_URL: "https://proxy" },
      unsetEnv: [],
      args: [],
    });
    expect(await port.describeSettings()).toBeUndefined();
  });

  test("describes settings with values and secret presence, never a secret", async () => {
    await storage.forInstance("claude-work", "claude").setSecrets({ apiKey: "sk-1" });
    const port = makePort({
      override: {
        instanceSettings: { credentialSource: "api_key", baseUrl: "https://x", apiKey: "leak" },
      },
    });

    const described = await port.describeSettings();

    expect(described?.fields.map((field) => field.key)).toEqual([
      "config",
      "credentialSource",
      "baseUrl",
      "apiKey",
    ]);
    expect(described?.values).toEqual({ credentialSource: "api_key", baseUrl: "https://x" });
    expect(described?.secretStatus).toEqual({ apiKey: true });
    expect(JSON.stringify(described)).not.toContain("sk-1");
    expect(JSON.stringify(described)).not.toContain("leak");
  });

  test("hands over the settings its schema accepted, defaults included and never a secret", async () => {
    await storage.forInstance("claude-work", "claude").setSecrets({ apiKey: "sk-1" });
    const port = makePort({
      override: { instanceSettings: { baseUrl: "https://x", apiKey: "leak", undeclared: "extra" } },
    });

    expect(await port.validatedSettings()).toEqual({
      credentialSource: "login",
      baseUrl: "https://x",
    });
    expect(
      await makePort({ hooks: { resolveInstance: () => ({}) } }).validatedSettings(),
    ).toBeUndefined();
  });

  // A secret named like an Object property that only applies in one mode: hidden must not block
  // launch, and visible must not count the prototype's `constructor` as a stored key.
  test("a hidden secret named like an Object property does not block launch", async () => {
    const hooks = makeHooks({}, "constructor");

    await expect(
      makePort({
        hooks,
        override: { instanceSettings: { credentialSource: "login" } },
      }).resolveRuntime(),
    ).resolves.toBeDefined();
  });

  test("a visible secret named like an Object property is missing until it is stored", async () => {
    const port = makePort({
      hooks: makeHooks({}, "constructor"),
      override: { instanceSettings: { credentialSource: "api_key" } },
    });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
    await port.setSecrets({ constructor: "sk" });
    await expect(port.resolveRuntime()).resolves.toBeDefined();
  });

  test("cleanup runs the hook, then removes the directory, then the secrets", async () => {
    const order: string[] = [];
    const dir = await storage.forInstance("claude-work", "claude").ensureDirectory();
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => ({ args: ["resolved"] }),
        async cleanupInstance(ctx, resolved) {
          order.push(
            `hook dir=${existsSync(dir)} secrets=${Object.keys(storedSecrets("claude-work")).length} dir-arg=${ctx.directories.config?.path === dir} args=${resolved.args?.join()}`,
          );
        },
      }),
      override: { instanceSettings: { config: { mode: "managed" }, credentialSource: "login" } },
    });
    await port.setSecrets({ apiKey: "sk-1" });

    await port.cleanup();

    expect(order).toEqual(["hook dir=true secrets=1 dir-arg=true args=resolved"]);
    expect(existsSync(dir)).toBe(false);
    expect(storedSecrets("claude-work")).toEqual({});
  });

  test("cleanup still removes files, then reports, when the hook fails", async () => {
    const dir = await storage.forInstance("claude-work", "claude").ensureDirectory();
    const port = makePort({
      hooks: makeHooks({
        async cleanupInstance() {
          throw new Error("keychain locked");
        },
      }),
      override: { instanceSettings: { config: { mode: "managed" } } },
    });
    await port.setSecrets({ apiKey: "sk-1" });

    await expect(port.cleanup()).rejects.toThrow("keychain locked");

    expect(existsSync(dir)).toBe(false);
    expect(storedSecrets("claude-work")).toEqual({});
  });

  test("cleanup works for an instance that was missing its secret", async () => {
    const port = makePort({ override: { instanceSettings: { credentialSource: "api_key" } } });

    await expect(port.cleanup()).resolves.toBeUndefined();
  });
});

describe("instance secrets storage", () => {
  test("an ID or key named like an Object property is not a stored secret", async () => {
    await storage.forInstance("constructor", "claude").setSecrets({ apiKey: "k" });

    expect(
      await storage.forInstance("constructor", "claude").secretStatus(["apiKey", "toString"]),
    ).toEqual({ apiKey: true, toString: false });
    expect(await storage.forInstance("work", "claude").readSecrets()).toEqual({});
    expect(await storage.forInstance("work", "claude").secretStatus(["constructor"])).toEqual({
      constructor: false,
    });
  });

  test("an empty value is not a secret", async () => {
    const state = storage.forInstance("work", "claude");
    await state.setSecrets({ apiKey: "" });

    expect(await state.secretStatus(["apiKey"])).toEqual({ apiKey: false });
  });
});

/**
 * Storage over in-memory owners, so everything before its first deletion or write needs no file
 * I/O. The accounts using it have no secret fields. `changes` lists each deletion and write in
 * the order they happened.
 */
function storageRecordingChanges(): { observed: ProviderInstanceStorage; changes: string[] } {
  const changes: string[] = [];
  const owners = new Map<string, string>();
  const pending = new Set<string>();
  const directories = createInstanceDirectories(home);
  const secrets: InstanceSecrets = {
    get: async () => ({}),
    set: async () => {
      changes.push("secrets set");
    },
    deleteInstance: async (id) => {
      changes.push("secrets deleted");
      owners.delete(id);
      pending.delete(id);
    },
    abandon: async (id) => {
      changes.push("secrets abandoned");
      owners.delete(id);
      pending.add(id);
    },
    hasPendingDeletion: async (id) => pending.has(id),
    ownsDirectory: async (id) => existsSync(managedPath(id)),
    recordDirectory: async () => {},
    owner: async (id) => owners.get(id),
    setOwner: async (id, baseProvider) => {
      changes.push("owner set");
      owners.set(id, baseProvider);
    },
    secretStatus: async (_id, keys) => Object.fromEntries(keys.map((key) => [key, false])),
  };
  return {
    changes,
    observed: createProviderInstanceStorage({
      paseoHome: home,
      database,
      secrets,
      directories: {
        ...directories,
        remove: async (id) => {
          changes.push("directory removed");
          await directories.remove(id);
        },
      },
    }),
  };
}

/** Storage whose directory deletion always fails, as when another process holds a file open. */
function stuckDirectoryStorage(): ProviderInstanceStorage {
  return createProviderInstanceStorage({
    paseoHome: home,
    database,
    directories: {
      ...createInstanceDirectories(home),
      remove: async () => {
        throw new Error("EBUSY: resource busy");
      },
    },
  });
}

describe("removing an instance", () => {
  test("a new instance that reuses the ID waits for the old cleanup and keeps its own secrets", async () => {
    const cleanupStarted = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    const hooks: ProviderInstanceHooks = {
      cleanupInstance: async () => {
        cleanupStarted.resolve();
        await finishCleanup.promise;
      },
    };
    await storage.forInstance("work", "claude").setSecrets({ apiKey: "old" });
    const options = {
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      override: {},
      storage,
    };
    const removed = createInProcessInstancePort({ ...options, hooks });

    const removing = removed.cleanup();
    await cleanupStarted.promise;
    const replacement = createInProcessInstancePort({ ...options, hooks: makeSecretHooks() });
    const saved = replacement.setSecrets({ apiKey: "new" });
    finishCleanup.resolve();
    await removing;

    expect(await saved).toEqual({ apiKey: true });
    expect(storedSecrets("work")).toEqual({ apiKey: "new" });
    await expect(removed.resolveRuntime()).rejects.toThrow(/was removed/);
  });

  test("a replacement is refused, and never reads the old keys, when the old state could not be deleted", async () => {
    const options = {
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      override: {},
      storage: stuckDirectoryStorage(),
    };
    const removed = createInProcessInstancePort({ ...options, hooks: makeSecretHooks() });
    await storage.forInstance("work", "claude").setSecrets({ apiKey: "old" });

    await storage.forInstance("work", "claude").ensureDirectory();
    await expect(removed.cleanup()).rejects.toThrow(/EBUSY/);

    expect(storedSecrets("work")).toEqual({});
    const replacement = createInProcessInstancePort({ ...options, hooks: makeSecretHooks() });
    await expect(replacement.setSecrets({ apiKey: "new" })).rejects.toThrow(
      ProviderInstanceConfigurationError,
    );
    await expect(replacement.resolveRuntime()).rejects.toThrow(/removing the previous instance/);
  });

  test("a directory that was locked is removed by the next claim of the ID, without a restart", async () => {
    let locked = true;
    const directories = createInstanceDirectories(home);
    const flaky = createProviderInstanceStorage({
      paseoHome: home,
      database,
      directories: {
        ...directories,
        remove: async (id) => {
          if (locked) throw new Error("EBUSY: resource busy");
          await directories.remove(id);
        },
      },
    });
    const removed = flaky.forInstance("work", "claude");
    await removed.setSecrets({ apiKey: "old" });
    const directory = await removed.ensureDirectory();
    writeFileSync(path.join(directory, "login"), "stale-login");
    await expect(removed.retire(async () => {})).rejects.toThrow(/EBUSY/);
    const replacement = flaky.forInstance("work", "claude");
    await expect(replacement.readSecrets()).rejects.toThrow(/removing the previous instance/);

    locked = false;

    await expect(replacement.readSecrets()).resolves.toEqual({});
    expect(existsSync(path.join(directory, "login"))).toBe(false);
  });

  test("keys that could not be deleted are deleted before a replacement reads them", async () => {
    let locked = false;
    const secrets = createInstanceSecrets(database);
    const flaky = createProviderInstanceStorage({
      paseoHome: home,
      database,
      secrets: {
        ...secrets,
        deleteInstance: async (id) => {
          if (locked) throw new Error("EBUSY: resource busy");
          await secrets.deleteInstance(id);
        },
      },
    });
    const removed = flaky.forInstance("work", "claude");
    await removed.setSecrets({ apiKey: "old" });
    locked = true;
    await expect(removed.retire(async () => {})).rejects.toThrow(/EBUSY/);

    locked = false;

    await expect(flaky.forInstance("work", "claude").readSecrets()).resolves.toEqual({});
  });

  test("an ID that now belongs to another provider starts without the old provider's keys and files", async () => {
    const options = {
      id: "work",
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
    };
    const before = createInProcessInstancePort({
      ...options,
      baseProvider: "claude",
      label: () => "Work",
      hooks: makeSecretHooks(),
    });
    await before.setSecrets({ apiKey: "claude-key" });
    const directory = await storage.forInstance("work", "claude").ensureDirectory();
    writeFileSync(path.join(directory, "login"), "claude-login");

    // The daemon restarted with `extends` changed, so nothing in memory remembers the old owner.
    const restarted = reopenStorage();
    const after = createInProcessInstancePort({
      ...options,
      storage: restarted,
      baseProvider: "codex",
      label: () => "Work",
      hooks: makeSecretHooks(),
    });

    expect(await after.describeSettings()).toMatchObject({ secretStatus: { apiKey: false } });
    expect(storedSecrets("work")).toEqual({});
    expect(existsSync(path.join(directory, "login"))).toBe(false);
    await expect(after.setSecrets({ apiKey: "codex-key" })).resolves.toEqual({ apiKey: true });
    const same = createInProcessInstancePort({
      ...options,
      storage: reopenStorage(),
      baseProvider: "codex",
      label: () => "Work",
      hooks: makeSecretHooks(),
    });
    expect(await same.describeSettings()).toMatchObject({ secretStatus: { apiKey: true } });
  });
});

describe("cleaning up an instance after its owner changed", () => {
  function cleanupSpy() {
    const seen: Array<{ secrets: Readonly<Record<string, string>>; managedPath?: string }> = [];
    const hooks: ProviderInstanceHooks = {
      ...makeSecretHooks(),
      cleanupInstance: async (ctx) => {
        seen.push({ secrets: ctx.secrets, managedPath: ctx.directories.config?.path });
      },
    };
    return { seen, hooks };
  }

  async function leaveClaudeStateBehind() {
    const claude = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      hooks: makeSecretHooks(),
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
    });
    await claude.setSecrets({ apiKey: "claude-key" });
    await claude.resolveRuntime();
    const directory = managedPath("work");
    writeFileSync(path.join(directory, "login"), "claude-login");
    return directory;
  }

  test("a provider that took over the ID never sees the previous provider's keys or directory", async () => {
    const directory = await leaveClaudeStateBehind();
    // The daemon restarted with `extends` changed, so nothing in memory remembers the old owner.
    const restarted = reopenStorage();
    const { seen, hooks } = cleanupSpy();
    const codex = createInProcessInstancePort({
      id: "work",
      baseProvider: "codex",
      label: () => "Work",
      hooks,
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage: restarted,
    });

    await codex.cleanup();

    expect(seen).toEqual([]);
    expect(existsSync(directory)).toBe(false);
    expect(storedSecrets("work")).toEqual({});
    expect(recordedOwner("work")).toBeUndefined();
  });

  test("the owner's cleanup after a restart still receives its own keys and directory", async () => {
    const directory = await leaveClaudeStateBehind();
    const restarted = reopenStorage();
    const { seen, hooks } = cleanupSpy();
    const claude = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      hooks,
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage: restarted,
    });

    await claude.cleanup();

    expect(seen).toEqual([{ secrets: { apiKey: "claude-key" }, managedPath: directory }]);
    expect(existsSync(directory)).toBe(false);
  });
});

describe("an instance port over a custom hook adapter", () => {
  test("the port stores, claims and sequences while the adapter decides validation and visibility", async () => {
    const calls: string[] = [];
    const adapter: InstanceHookAdapter = {
      fields: [{ type: "secret", key: "token", label: "Token" }],
      // A worker adapter validates over IPC, so both may answer later.
      contextFor: async ({ settings, stored }) => {
        await Promise.resolve();
        return { settings, secrets: { ...stored } };
      },
      resolve: async (ctx) => {
        calls.push(`resolve ${JSON.stringify(ctx.secrets)} ${JSON.stringify(ctx.settings)}`);
        return { env: { REMOTE: "1" } };
      },
      cleanup: async (ctx) => {
        calls.push(`cleanup ${JSON.stringify(ctx.secrets)}`);
      },
    };
    const port = createInstancePort({
      id: "remote",
      baseProvider: "plugin",
      label: () => "Remote",
      override: { instanceSettings: { anything: ["goes", 1] } },
      storage,
      adapter,
    });

    await port.setSecrets({ token: "t" });
    await expect(port.resolveRuntime()).resolves.toEqual({
      env: { REMOTE: "1" },
      unsetEnv: [],
      args: [],
    });
    await port.cleanup();

    expect(calls).toEqual([
      'resolve {"token":"t"} {"anything":["goes",1]}',
      'cleanup {"token":"t"}',
    ]);
    expect(recordedOwner("remote")).toBeUndefined();
  });

  test("a launch the adapter refuses starts nothing and creates no directory", async () => {
    let resolved = 0;
    const port = createInstancePort({
      id: "remote",
      baseProvider: "plugin",
      label: () => "Remote",
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
      adapter: {
        contextFor: async () => {
          await Promise.resolve();
          throw new ProviderInstanceConfigurationError("not ready");
        },
        resolve: () => {
          resolved += 1;
          return {};
        },
      },
    });

    await expect(port.resolveRuntime()).rejects.toThrow("not ready");

    expect(resolved).toBe(0);
    expect(existsSync(path.join(home, "providers", "remote"))).toBe(false);
  });
});

describe("worker contract", () => {
  const providerInstances = path.dirname(fileURLToPath(import.meta.url));

  test("a resolved instance keeps working when a newer worker adds a field", () => {
    const parsed = ResolvedInstanceSchema.parse({ env: { A: "1" }, futureField: true });

    expect(parsed.env).toEqual({ A: "1" });
  });

  /** What bundling `entry` for Node would load: its local source files and the modules it imports. */
  async function loadedBy(entry: string): Promise<{ files: string[]; imports: string[] }> {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      metafile: true,
      platform: "node",
      format: "esm",
      packages: "external",
      logLevel: "silent",
    });
    return {
      files: Object.keys(result.metafile.inputs),
      imports: Object.values(result.metafile.inputs).flatMap((input) =>
        input.imports.filter((imported) => imported.external).map((imported) => imported.path),
      ),
    };
  }

  const touchesStorage = ({ files, imports }: { files: string[]; imports: string[] }) => [
    ...files.filter((file) =>
      /\/(directories|secrets|storage|symlinks)\.ts$|private-files/.test(file),
    ),
    ...imports.filter((imported) => /^(node:)?fs(\/promises)?$/.test(imported)),
  ];

  test("the worker entry loads no filesystem or storage code", async () => {
    expect(touchesStorage(await loadedBy(path.join(providerInstances, "worker.ts")))).toEqual([]);
  });

  test("the check sees a re-export, a side-effect import and a dynamic import, and ignores type-only imports", async () => {
    const secrets = path.join(providerInstances, "internal", "secrets.ts");
    const directories = path.join(providerInstances, "internal", "directories.ts");
    writeFileSync(path.join(home, "helper.ts"), 'import "node:fs";\n');
    writeFileSync(
      path.join(home, "entry.ts"),
      [
        `export { createInstanceSecrets } from ${JSON.stringify(secrets)};`,
        'export * from "./helper.js";',
        'export const later = () => import("node:fs/promises");',
        `import type { InstanceDirectories } from ${JSON.stringify(directories)};`,
        'import { type Stats } from "node:fs";',
        "",
      ].join("\n"),
    );

    const loaded = await loadedBy(path.join(home, "entry.ts"));

    expect(loaded.files.some((file) => file.endsWith("internal/directories.ts"))).toBe(false);
    expect(touchesStorage(loaded)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/internal\/secrets\.ts$/),
        "node:fs",
        "node:fs/promises",
      ]),
    );
  });
});

describe("removing an instance while it is in use", () => {
  test("a launch already preparing finishes before its directory is deleted, even with no cleanup hook", async () => {
    const order: string[] = [];
    const observed = createProviderInstanceStorage({
      paseoHome: home,
      database,
      directories: {
        ...createInstanceDirectories(home),
        remove: async (id) => {
          order.push("remove");
          await createInstanceDirectories(home).remove(id);
        },
      },
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      hooks: {
        ...makeSecretHooks(),
        prepareInstance: async () => {
          entered.resolve();
          await release.promise;
          order.push("prepared");
        },
      },
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage: observed,
    });
    const launching = port.resolveRuntime();
    await entered.promise;

    const cleaning = port.cleanup();
    await yieldUntil(() => order.includes("remove"));
    release.resolve();
    await launching;
    await cleaning;

    expect(order).toEqual(["prepared", "remove"]);
    expect(existsSync(managedPath("work"))).toBe(false);
  });

  test.each(["prepareInstance", "signInCommand"] as const)(
    "a replacement for the ID waits for a paused %s hook, so the old hook cannot overwrite its login",
    async (pausedHook) => {
      const { observed, changes } = storageRecordingChanges();
      const events: string[] = [];
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const loginOf = (ctx: ProviderInstanceContext) =>
        path.join(ctx.directories.config?.path as string, "login");
      const pauseThenWrite = async (ctx: ProviderInstanceContext) => {
        entered.resolve();
        await release.promise;
        writeFileSync(loginOf(ctx), "claude");
        events.push("claude wrote");
      };
      const claude = createInProcessInstancePort({
        id: "work",
        baseProvider: "claude",
        label: () => "Work",
        hooks:
          pausedHook === "prepareInstance"
            ? { ...makeSecretHooks(), prepareInstance: pauseThenWrite }
            : {
                ...makeSecretHooks(),
                signInCommand: async (ctx) => {
                  await pauseThenWrite(ctx);
                  return undefined;
                },
              },
        override: { instanceSettings: { config: { mode: "managed" } } },
        storage: observed,
      });
      const running =
        pausedHook === "prepareInstance" ? claude.resolveRuntime() : claude.signInCommand();
      await entered.promise;
      const codex = createInProcessInstancePort({
        id: "work",
        baseProvider: "codex",
        label: () => "Work",
        hooks: {
          ...makeSecretHooks(),
          prepareInstance: async (ctx) => {
            writeFileSync(loginOf(ctx), "codex");
            events.push("codex wrote");
          },
        },
        override: { instanceSettings: { config: { mode: "managed" } } },
        storage: observed,
      });
      changes.length = 0;

      const launchingCodex = codex.resolveRuntime();
      // A claim that does not wait for Claude changes the ID's state at once, while Claude is
      // paused. Reading it first is fine.
      await yieldUntil(() => changes.length > 0);
      expect(changes).toEqual([]);
      release.resolve();
      await running;
      await launchingCodex;

      expect(events).toEqual(["claude wrote", "codex wrote"]);
      expect(readFileSync(path.join(managedPath("work"), "login"), "utf8")).toBe("codex");
    },
  );

  test("an instance deleted before a launch reaches its directory never gets one, and keeps no owner", async () => {
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const port = createInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
      adapter: {
        contextFor: async ({ settings }) => {
          paused.resolve();
          await release.promise;
          return { settings, secrets: {} };
        },
      },
    });
    const launching = port.resolveRuntime().catch((error: unknown) => error);
    await paused.promise;
    const cleaning = port.cleanup();
    release.resolve();

    expect(await launching).toBeInstanceOf(ProviderInstanceConfigurationError);
    await cleaning;

    expect(existsSync(managedPath("work"))).toBe(false);
    expect(recordedOwner("work")).toBeUndefined();
    await expect(port.resolveRuntime()).rejects.toThrow(/was removed/);
    expect(existsSync(managedPath("work"))).toBe(false);
  });

  test("a launch that never started cannot recreate the directory or claim the ID after removal", async () => {
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
    });
    await port.cleanup();

    await expect(port.resolveRuntime()).rejects.toThrow(/was removed/);
    await expect(port.describeSettings()).resolves.toBeUndefined();

    expect(existsSync(managedPath("work"))).toBe(false);
    expect(recordedOwner("work")).toBeUndefined();
  });

  test("a directory that could not be deleted is removed by the next claim of the ID, even by the same provider after a restart", async () => {
    const options = {
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      hooks: makeSecretHooks(),
      override: { instanceSettings: { config: { mode: "managed" } } },
    };
    const removed = createInProcessInstancePort({ ...options, storage: stuckDirectoryStorage() });
    await removed.setSecrets({ apiKey: "old" });
    await removed.resolveRuntime();
    const directory = managedPath("work");
    writeFileSync(path.join(directory, "login"), "stale-login");
    await expect(removed.cleanup()).rejects.toThrow(/EBUSY/);

    const restarted = reopenStorage();
    await createInProcessInstancePort({ ...options, storage: restarted }).resolveRuntime();

    expect(existsSync(path.join(directory, "login"))).toBe(false);
    expect(storedSecrets("work")).toEqual({});
  });

  test("a settings read still claiming the ID cannot erase a replacement's key", async () => {
    const claude = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      hooks: makeSecretHooks(),
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
    });
    await claude.setSecrets({ apiKey: "claude-key" });
    // The ID is owned by claude while this reader belongs to codex, so its claim must delete
    // claude's state, and its first deletion is where it pauses.
    const removing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const removals: string[] = [];
    const secrets = createInstanceSecrets(database);
    const restarted = createProviderInstanceStorage({
      paseoHome: home,
      database,
      secrets: {
        ...secrets,
        deleteInstance: async (id) => {
          const call = removals.length / 2 + 1;
          removals.push(`remove ${call} starts`);
          if (call === 1) {
            removing.resolve();
            await resume.promise;
          }
          await secrets.deleteInstance(id);
          removals.push(`remove ${call} ends`);
        },
      },
    });
    const reader = createInProcessInstancePort({
      id: "work",
      baseProvider: "codex",
      label: () => "Work",
      hooks: makeSecretHooks(),
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage: restarted,
    });
    const reading = reader.describeSettings().catch((error: unknown) => error);
    await removing.promise;

    const cleaning = reader.cleanup();
    const replacement = createInProcessInstancePort({
      id: "work",
      baseProvider: "codex",
      label: () => "Work",
      hooks: makeSecretHooks(),
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage: restarted,
    });
    const saving = replacement.setSecrets({ apiKey: "new-key" });
    // Without serialization the second removal starts now, while the first is still paused.
    await yieldUntil(() => removals.length > 1);
    resume.resolve();
    await reading;
    await cleaning;
    await saving;

    expect(removals).toEqual([
      "remove 1 starts",
      "remove 1 ends",
      "remove 2 starts",
      "remove 2 ends",
    ]);
    expect(storedSecrets("work")).toEqual({ apiKey: "new-key" });
    expect(recordedOwner("work")).toBe("codex");
  });

  test("cleanup after a required key was cleared never runs the resolve hook", async () => {
    let resolved = 0;
    const cleanedWith: unknown[] = [];
    const hooks: ProviderInstanceHooks = {
      instanceSettings: {
        schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
        fields: [
          { type: "directory", key: "config", label: "Config" },
          { type: "secret", key: "apiKey", label: "API key", required: true },
        ],
      },
      resolveInstance: () => {
        resolved += 1;
        return { args: ["fixed"] };
      },
      cleanupInstance: async (_ctx, resolvedInstance) => {
        cleanedWith.push(resolvedInstance);
      },
    };
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      label: () => "Work",
      hooks,
      override: {},
      storage,
    });
    await port.setSecrets({ apiKey: "sk" });
    await port.resolveRuntime();
    await port.setSecrets({ apiKey: null });
    expect(resolved).toBe(1);

    await port.cleanup();

    expect(resolved).toBe(1);
    expect(cleanedWith).toEqual([{}]);
  });
});

function makeSecretHooks(): ProviderInstanceHooks {
  return {
    instanceSettings: {
      schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
      fields: [
        { type: "directory", key: "config", label: "Config" },
        { type: "secret", key: "apiKey", label: "API key" },
      ],
    },
  };
}

describe("an instance port over a worker adapter", () => {
  type Call = Parameters<WorkerInstanceCall>[0];

  const fields = [
    { type: "select", key: "mode", label: "Mode", options: [{ value: "key", label: "Key" }] },
    {
      type: "secret",
      key: "apiKey",
      label: "Key",
      required: true,
      visibleWhen: { key: "mode", equals: "key" },
    },
  ] as const;

  /** A worker that applies the schema default `mode: "key"` and rejects `mode: "bad"`. */
  function fakeWorker() {
    const calls: Call[] = [];
    const call: WorkerInstanceCall = async (input) => {
      calls.push(input);
      if (input.operation === "context") {
        const chosen = input.input.settings.mode ?? "key";
        if (chosen === "bad") return { invalid: "mode must be key" };
        return { settings: { ...input.input.settings, mode: chosen }, secrets: input.input.stored };
      }
      if (input.operation === "resolve") {
        return { env: { KEY: input.context.secrets.apiKey ?? "" }, args: ["--home"] };
      }
      return undefined;
    };
    return { calls, call };
  }

  function workerPort(call: WorkerInstanceCall, override = {}) {
    return createWorkerInstancePort({
      id: "remote",
      baseProvider: "plugin",
      label: () => "Remote",
      override,
      storage,
      metadata: { fields: [...fields], operations: ["context", "resolve", "cleanup"] },
      call,
    });
  }

  test("the worker's defaults decide which secrets are required, and the daemon fails closed", async () => {
    const worker = fakeWorker();
    const port = workerPort(worker.call);

    await expect(port.resolveRuntime()).rejects.toThrow(
      "Remote is missing its Key. Add it in the provider's settings.",
    );

    expect(worker.calls.map((call) => call.operation)).not.toContain("resolve");
  });

  test("settings the worker rejects are a configuration error and launch nothing", async () => {
    const worker = fakeWorker();
    const port = workerPort(worker.call, { instanceSettings: { mode: "bad" } });

    await expect(port.resolveRuntime()).rejects.toBeInstanceOf(ProviderInstanceConfigurationError);

    expect(worker.calls.map((call) => call.operation)).not.toContain("resolve");
  });

  test("a stored secret reaches resolve, and cleanup receives what resolve returned", async () => {
    const worker = fakeWorker();
    const port = workerPort(worker.call);
    await port.setSecrets({ apiKey: "sk-1" });

    await expect(port.resolveRuntime()).resolves.toMatchObject({
      env: { KEY: "sk-1" },
      args: ["--home"],
    });
    await port.cleanup();

    const cleanup = worker.calls.find((call) => call.operation === "cleanup");
    expect(cleanup).toMatchObject({ resolved: { env: { KEY: "sk-1" } } });
  });

  test("a resolve hook that answers nothing fails the launch, and an explicit empty answer does not", async () => {
    let answer: unknown;
    const port = workerPort(async (input) => {
      if (input.operation === "context") return { settings: {}, secrets: { apiKey: "sk-1" } };
      return input.operation === "resolve" ? answer : undefined;
    });
    await port.setSecrets({ apiKey: "sk-1" });

    answer = undefined;
    await expect(port.resolveRuntime()).rejects.toThrow();

    answer = {};
    await expect(port.resolveRuntime()).resolves.toEqual({ env: {}, unsetEnv: [], args: [] });
  });

  test("a hook the worker does not declare is never called", async () => {
    const worker = fakeWorker();
    const port = workerPort(worker.call);
    await port.setSecrets({ apiKey: "sk-1" });
    await port.resolveRuntime();

    await expect(port.signInCommand()).resolves.toBeUndefined();

    expect(worker.calls.map((call) => call.operation)).not.toContain("sign_in_command");
  });
});

describe("a request to a plugin's worker", () => {
  const context = {
    id: "work",
    baseProvider: "plugin",
    directories: {},
    settings: {},
    secrets: {},
    env: {},
  };

  test("carries what its operation needs, so a hook never runs on a missing payload", () => {
    expect(WorkerInstanceRequestSchema.safeParse({ operation: "context" }).success).toBe(false);
    expect(WorkerInstanceRequestSchema.safeParse({ operation: "resolve" }).success).toBe(false);
    expect(WorkerInstanceRequestSchema.safeParse({ operation: "cleanup", context }).success).toBe(
      false,
    );
    expect(
      WorkerInstanceRequestSchema.safeParse({ operation: "cleanup", context, resolved: {} })
        .success,
    ).toBe(true);
  });
});

describe("instance state is claimed on first use", () => {
  test("a port that is never used does not displace the one in service", async () => {
    const inService = createInProcessInstancePort({
      id: "work",
      baseProvider: "plugin",
      label: () => "Remote",
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
    });
    await inService.resolveRuntime();

    // A rebuilt registry creates a port for every provider, then keeps the old definition.
    createInProcessInstancePort({
      id: "work",
      baseProvider: "plugin",
      label: () => "Remote",
      override: { instanceSettings: { config: { mode: "managed" } } },
      storage,
    });

    await expect(inService.resolveRuntime()).resolves.toBeDefined();
  });
});

describe("the refusal for an empty required secret", () => {
  const hooks: ProviderInstanceHooks = {
    instanceSettings: {
      schema: z.object({ gateway: z.boolean().default(false) }),
      fields: [
        { type: "boolean", key: "gateway", label: "Gateway" },
        { type: "secret", key: "apiKey", label: "API key", required: true },
        { type: "secret", key: "orgToken", label: "Organization token", required: true },
        {
          type: "secret",
          key: "gatewayKey",
          label: "Gateway key",
          required: true,
          visibleWhen: { key: "gateway", equals: true },
        },
        { type: "secret", key: "proxyToken", label: "Proxy token" },
      ],
    },
  };

  function portNamed(label: () => string, instanceSettings?: { gateway: boolean }) {
    return createInProcessInstancePort({
      id: "claude-work",
      baseProvider: "claude",
      label,
      override: instanceSettings ? { instanceSettings } : {},
      storage,
      hooks,
    });
  }

  async function refusal(port: ReturnType<typeof portNamed>): Promise<string> {
    const error = await port.resolveRuntime().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ProviderInstanceConfigurationError);
    return (error as Error).message;
  }

  test("names the provider and the one empty field as the settings page shows them", async () => {
    const port = portNamed(() => "Claude Work");
    await port.setSecrets({ orgToken: "o" });

    expect(await refusal(port)).toBe(
      "Claude Work is missing its API key. Add it in the provider's settings.",
    );
  });

  test("lists every empty visible field, and no hidden or optional one", async () => {
    expect(await refusal(portNamed(() => "Claude Work"))).toBe(
      "Claude Work is missing its API key and Organization token. Add them in the provider's settings.",
    );
    expect(await refusal(portNamed(() => "Claude Work", { gateway: true }))).toBe(
      "Claude Work is missing its API key, Organization token, and Gateway key. Add them in the provider's settings.",
    );
  });

  test("uses the name the provider has when it refuses", async () => {
    let name = "Claude 2";
    const port = portNamed(() => name);
    await port.setSecrets({ orgToken: "o" });
    await refusal(port);

    name = "Claude Work";

    expect(await refusal(port)).toBe(
      "Claude Work is missing its API key. Add it in the provider's settings.",
    );
  });
});

const STATIC_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
};

describe("an instance runtime client", () => {
  const config = { provider: "plugin", cwd: "/work" } satisfies AgentSessionConfig;

  interface Launch {
    client: AgentClient;
    runtime: ProviderInstanceRuntime | undefined;
  }

  function setup(
    resolving: (key: string) => Promise<void> = async () => {},
    cataloguing: () => Promise<void> = async () => {},
  ) {
    const retired: AgentClient[] = [];
    const inspections: (ProviderInstanceRuntime | undefined)[] = [];
    const shutdowns: AgentClient[] = [];
    const launches: Launch[] = [];
    let negotiated: AgentCapabilityFlags = { ...STATIC_CAPABILITIES };
    let available = true;

    function fakeClient(runtime: ProviderInstanceRuntime | undefined): AgentClient {
      // The tests only record which client handled each open; the sessions are the shared fake's.
      const sessions = createTestAgentClient("plugin");
      const client: AgentClient = {
        provider: "plugin",
        // Like a plugin client, only one that launched has negotiated anything.
        get capabilities() {
          return runtime ? negotiated : STATIC_CAPABILITIES;
        },
        async isAvailable() {
          return available;
        },
        async fetchCatalog() {
          await cataloguing();
          return { models: [], modes: [] };
        },
        installation: {
          installUrl: "https://example.test/install",
          async inspect() {
            inspections.push(runtime);
            return { status: "installed" };
          },
        },
        async createSession(...args) {
          launches.push({ client, runtime });
          return sessions.createSession(...args);
        },
        async resumeSession(...args) {
          launches.push({ client, runtime });
          return sessions.resumeSession(...args);
        },
        retire() {
          retired.push(client);
        },
        async shutdown() {
          shutdowns.push(client);
        },
      };
      return client;
    }

    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "plugin",
      label: () => "Remote",
      override: {},
      storage,
      hooks: {
        instanceSettings: {
          schema: z.object({ config: DirectoryFieldValueSchema.optional() }),
          fields: [
            { type: "directory", key: "config", label: "Config" },
            { type: "secret", key: "apiKey", label: "Key", required: true },
          ],
        },
        async resolveInstance(ctx) {
          const key = ctx.secrets.apiKey ?? "";
          await resolving(key);
          return { env: { KEY: key } };
        },
      },
    });
    const client = createInstanceRuntimeClient({ port, createClient: fakeClient });
    return {
      port,
      client,
      retired,
      shutdowns,
      launches,
      inspections,
      negotiate(flags: AgentCapabilityFlags) {
        negotiated = flags;
      },
      setAvailable(next: boolean) {
        available = next;
      },
    };
  }

  test("answers static questions without resolving, and launches nothing while a secret is missing", async () => {
    const { client, launches } = setup();

    expect(client.provider).toBe("plugin");
    await expect(client.createSession(config)).rejects.toThrow(/its Key/);
    await expect(client.checkAvailability?.()).resolves.toMatchObject({ status: "error" });
    await expect(client.isAvailable()).resolves.toBe(false);
    expect(launches).toEqual([]);
  });

  test("launches on a client built with the resolved runtime", async () => {
    const { client, port, launches } = setup();
    await port.setSecrets({ apiKey: "sk-1" });

    await client.createSession(config);

    expect(launches).toHaveLength(1);
    expect(launches[0]?.runtime?.env).toEqual({ KEY: "sk-1" });
  });

  test("a provider that only answers yes or no is as available with an instance as without one", async () => {
    const { client, port, setAvailable } = setup();
    await port.setSecrets({ apiKey: "sk-1" });

    for (const available of [true, false]) {
      setAvailable(available);
      const withoutInstance = await checkClientAvailability({ isAvailable: async () => available });

      expect(withoutInstance).toEqual({ status: available ? "available" : "unavailable" });
      await expect(client.checkAvailability?.()).resolves.toEqual(withoutInstance);
      await expect(client.isAvailable()).resolves.toBe(available);
    }
  });

  test("reports the capabilities the launching client negotiated", async () => {
    const { client, port, negotiate } = setup();
    await port.setSecrets({ apiKey: "sk-1" });
    expect(client.capabilities).toEqual(STATIC_CAPABILITIES);

    await client.createSession(config);
    negotiate({ ...STATIC_CAPABILITIES, supportsSessionListing: true });

    expect(client.capabilities.supportsSessionListing).toBe(true);
  });

  test("inspecting the installation waits for the resolved runtime, like a launch", async () => {
    const { client, port, inspections } = setup();
    const installation = client.installation;
    expect(installation?.installUrl).toBe("https://example.test/install");

    await expect(installation?.inspect?.({ signal: AbortSignal.timeout(1000) })).rejects.toThrow(
      /its Key/,
    );
    expect(inspections).toEqual([]);

    await port.setSecrets({ apiKey: "sk-1" });
    await installation?.inspect?.({ signal: AbortSignal.timeout(1000) });

    expect(inspections).toHaveLength(1);
    expect(inspections[0]?.env).toEqual({ KEY: "sk-1" });
  });

  test("a rotated secret replaces the client once, and hands the old one to retire without shutting it down", async () => {
    const { client, port, retired, shutdowns, launches } = setup();
    await port.setSecrets({ apiKey: "one" });
    await client.createSession(config);

    await port.setSecrets({ apiKey: "two" });
    await client.createSession(config);
    await client.resumeSession({ provider: "plugin", sessionId: "native-1" });

    expect(launches.map((launch) => launch.runtime?.env)).toEqual([
      { KEY: "one" },
      { KEY: "two" },
      { KEY: "two" },
    ]);
    const [first, second, third] = launches.map((launch) => launch.client);
    expect(second).not.toBe(first);
    expect(third).toBe(second);
    expect(retired).toEqual([first]);
    expect(shutdowns).toEqual([]);
  });

  test("retiring the wrapper releases the clients it built without shutting them down", async () => {
    const { client, port, retired, shutdowns, launches } = setup();
    await port.setSecrets({ apiKey: "one" });
    await client.createSession(config);

    client.retire?.();

    expect(retired).toHaveLength(2);
    expect(retired).toContain(launches[0].client);
    expect(shutdowns).toEqual([]);
  });

  test("a client in use when the wrapper is retired is retired once", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { client, port, retired, launches } = setup(undefined, async () => {
      started.resolve();
      await release.promise;
    });
    await port.setSecrets({ apiKey: "one" });
    await client.createSession(config);
    const catalog = client.fetchCatalog({ scope: "global" });
    await started.promise;

    client.retire?.();
    release.resolve();
    await catalog;

    expect(retired.filter((one) => one === launches[0]?.client)).toHaveLength(1);
  });

  /** Holds the launch that resolves with `held` until released. */
  function slowLaunch(held: string) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = setup(async (key) => {
      if (key !== held) return;
      started.resolve();
      await release.promise;
    });
    return { ...harness, started: started.promise, release: release.resolve };
  }

  test("a launch still resolving a replaced secret never replaces the newer client", async () => {
    const { client, port, retired, launches, started, release } = slowLaunch("old");
    await port.setSecrets({ apiKey: "old" });
    const slow = client.createSession(config);
    await started;

    await port.setSecrets({ apiKey: "new" });
    await client.createSession(config);
    release();
    await slow;
    await client.createSession(config);

    expect(launches.map((launch) => launch.runtime?.env)).toEqual([
      { KEY: "new" },
      { KEY: "new" },
      { KEY: "new" },
    ]);
    expect(new Set(launches.map((launch) => launch.client)).size).toBe(1);
    expect(retired).toEqual([]);
  });

  test("a client that a launch builds after the wrapper was retired is released too", async () => {
    const { client, port, retired, launches, started, release } = slowLaunch("old");
    await port.setSecrets({ apiKey: "old" });
    const slow = client.createSession(config);
    await started;

    client.retire?.();
    release();
    await slow;

    expect(retired).toContain(launches[0]?.client);
  });

  test("a launch still resolving a cleared secret never installs it", async () => {
    const { client, port, launches, started, release } = slowLaunch("old");
    await port.setSecrets({ apiKey: "old" });
    const slow = client.createSession(config);
    await started;

    await port.setSecrets({ apiKey: null });
    release();

    await expect(slow).rejects.toThrow(/its Key/);
    expect(launches).toEqual([]);
  });
});

describe("preparing an instance while its secret changes", () => {
  /** A port whose `held` hook call for the "old" key waits, recording what preparing wrote for it. */
  function preparingPort(held: "resolve" | "prepare") {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const resolvedNew = Promise.withResolvers<void>();
    const written: string[] = [];
    async function hold(hook: "resolve" | "prepare", key: string) {
      if (hook !== held || key !== "old") return;
      started.resolve();
      await release.promise;
    }
    const instance = (id: string) =>
      createInProcessInstancePort({
        id,
        baseProvider: "claude",
        label: () => "Work",
        override: {},
        storage,
        hooks: {
          ...makeSecretHooks(),
          async resolveInstance(ctx) {
            await hold("resolve", ctx.secrets.apiKey);
            if (ctx.secrets.apiKey === "new") resolvedNew.resolve();
            return {};
          },
          async prepareInstance(ctx) {
            await hold("prepare", ctx.secrets.apiKey);
            if (ctx.id === "work") written.push(ctx.secrets.apiKey);
          },
        },
      });
    const port = instance("work");
    /** Launches another instance from start to finish, over every step a launch takes. */
    async function launchAnother() {
      const other = instance("other");
      await other.setSecrets({ apiKey: "other" });
      await other.resolveRuntime();
    }
    /** Starts a launch with the "old" key, then replaces the key while it is held. */
    async function replaceKeyMidLaunch() {
      await port.setSecrets({ apiKey: "old" });
      const slow = port.resolveRuntime();
      await started.promise;
      await port.setSecrets({ apiKey: "new" });
      return { slow, next: port.resolveRuntime() };
    }
    return {
      replaceKeyMidLaunch,
      launchAnother,
      written,
      resolvedNew: resolvedNew.promise,
      release: release.resolve,
    };
  }

  test("a launch that reaches preparing with a replaced key writes nothing", async () => {
    const { replaceKeyMidLaunch, written, release } = preparingPort("resolve");
    const { slow, next } = await replaceKeyMidLaunch();
    await next;

    release();
    await slow;

    expect(written).toEqual(["new"]);
  });

  test("a new key is written after a preparation that was already writing the old one", async () => {
    const { replaceKeyMidLaunch, launchAnother, written, resolvedNew, release } =
      preparingPort("prepare");
    const { slow, next } = await replaceKeyMidLaunch();
    // The new launch only has to prepare. A whole launch started now cannot finish before it could.
    await resolvedNew;
    await launchAnother();
    expect(written).toEqual([]);

    release();
    await Promise.all([slow, next]);

    expect(written).toEqual(["old", "new"]);
  });
});
