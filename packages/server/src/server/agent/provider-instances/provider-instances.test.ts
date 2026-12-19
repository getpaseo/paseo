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
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import ts from "typescript";
import { z } from "zod";
import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";
import {
  createInProcessInstancePort,
  createInstancePort,
  createProviderInstanceStorage,
  linkStaticEntries,
  ProviderInstanceConfigurationError,
  SymlinkUnavailableError,
  type InstanceHookAdapter,
  type ProviderInstanceStorage,
} from "./index.js";
import { ResolvedInstanceSchema } from "./worker.js";
import { visibleFields } from "./internal/fields.js";

const isPosix = process.platform !== "win32";
let home: string;
let storage: ProviderInstanceStorage;

beforeEach(() => {
  home = createTempDirSync("paseo-instances-");
  storage = createProviderInstanceStorage({ paseoHome: home });
});

afterEach(() => {
  removeTempDirSync(home);
});

function mode(target: string): number {
  return statSync(target).mode & 0o777;
}

describe("instance directories", () => {
  test("allocates a private directory under the daemon home", async () => {
    const dir = await storage.directories.ensure("claude-work");

    expect(dir).toBe(path.join(home, "providers", "claude-work"));
    expect(dir.endsWith(path.sep)).toBe(false);
    expect(existsSync(dir)).toBe(true);
    if (isPosix) expect(mode(dir)).toBe(0o700);
    expect(await storage.directories.ensure("claude-work")).toBe(dir);
  });

  test("keeps the daemon home's own spelling, so two spellings never share a directory", async () => {
    const decomposedHome = path.join(home, "cafe\u0301");
    const composedHome = path.join(home, "caf\u00e9");

    const decomposed = await createProviderInstanceStorage({
      paseoHome: decomposedHome,
    }).directories.ensure("work");
    const composed = createProviderInstanceStorage({ paseoHome: composedHome }).directories.pathFor(
      "work",
    );

    expect(decomposed).toBe(path.join(decomposedHome, "providers", "work"));
    expect(composed).toBe(path.join(composedHome, "providers", "work"));
    expect(existsSync(decomposed)).toBe(true);
  });

  test.each(["../escape", "a/b", "a\\b", "..", ".hidden", "Upper", "", "-lead", "x/../../y"])(
    "rejects the instance id %j",
    async (id) => {
      await expect(storage.directories.ensure(id)).rejects.toThrow(/provider id/i);
      await expect(storage.directories.remove(id)).rejects.toThrow(/provider id/i);
    },
  );

  test("removes the directory and everything in it", async () => {
    const dir = await storage.directories.ensure("work");
    writeFileSync(path.join(dir, "login.json"), "{}");

    await storage.directories.remove("work");

    expect(existsSync(dir)).toBe(false);
    await expect(storage.directories.remove("work")).resolves.toBeUndefined();
  });
});

describe("instance secrets", () => {
  const secretsFile = () => path.join(home, "provider-secrets.json");

  test("stores secrets in a private versioned file apart from config.json", async () => {
    await storage.secrets.set("zai", { apiKey: "sk-1" });

    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual({
      version: 1,
      instances: { zai: { apiKey: "sk-1" } },
      owners: {},
    });
    if (isPosix) expect(mode(secretsFile())).toBe(0o600);
    expect(existsSync(path.join(home, "config.json"))).toBe(false);
    expect(await storage.secrets.get("zai")).toEqual({ apiKey: "sk-1" });
    expect(await storage.secrets.get("other")).toEqual({});
  });

  test("a string sets a key, null clears it, and omitted keys stay", async () => {
    await storage.secrets.set("zai", { apiKey: "sk-1", token: "t-1", region: "r-1" });
    await storage.secrets.set("zai", { apiKey: "sk-2", token: null });

    expect(await storage.secrets.get("zai")).toEqual({ apiKey: "sk-2", region: "r-1" });
    await storage.secrets.set("zai", { apiKey: null, region: null });
    expect(JSON.parse(readFileSync(secretsFile(), "utf8")).instances).toEqual({});
  });

  test("reports which keys are set without returning values", async () => {
    await storage.secrets.set("zai", { apiKey: "sk-1" });

    expect(await storage.secrets.secretStatus("zai", ["apiKey", "token"])).toEqual({
      apiKey: true,
      token: false,
    });
  });

  test("deleting an instance drops only its entry", async () => {
    await storage.secrets.set("a", { k: "1" });
    await storage.secrets.set("b", { k: "2" });

    await storage.secrets.deleteInstance("a");

    expect(await storage.secrets.get("a")).toEqual({});
    expect(await storage.secrets.get("b")).toEqual({ k: "2" });
  });

  test("refuses to overwrite a file it cannot read", async () => {
    writeFileSync(secretsFile(), "{ not json");

    await expect(storage.secrets.set("zai", { apiKey: "sk-1" })).rejects.toThrow(
      /provider-secrets/,
    );
    expect(readFileSync(secretsFile(), "utf8")).toBe("{ not json");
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
    authMode: z.enum(["login", "api_key"]).default("login"),
    baseUrl: z.string().optional(),
  });
  type Settings = z.infer<typeof settingsSchema>;

  function makeHooks(
    overrides: Partial<ProviderInstanceHooks<Settings>> = {},
  ): ProviderInstanceHooks<Settings> {
    return {
      instanceSettings: {
        schema: settingsSchema,
        fields: [
          {
            type: "select",
            key: "authMode",
            label: "Sign-in",
            options: [
              { value: "login", label: "Login" },
              { value: "api_key", label: "API key" },
            ],
          },
          { type: "text", key: "baseUrl", label: "Base URL" },
          {
            type: "secret",
            key: "apiKey",
            label: "API key",
            required: true,
            visibleWhen: { key: "authMode", equals: "api_key" },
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
        instanceDir?: true;
        instanceSettings?: Record<string, never> | Record<string, string>;
        env?: Record<string, string>;
      };
    } = {},
  ) {
    return createInProcessInstancePort({
      id: "claude-work",
      baseProvider: "claude",
      hooks: options.hooks ?? makeHooks(),
      override: options.override ?? {},
      storage,
    });
  }

  test("fails closed when a visible required secret is missing", async () => {
    let resolved = 0;
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => {
          resolved += 1;
          return {};
        },
      }),
      override: { instanceSettings: { authMode: "api_key" } },
    });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
    await expect(port.resolveRuntime()).rejects.toThrow(/apiKey/);
    expect(resolved).toBe(0);
  });

  test("a required secret hidden by visibleWhen does not block launch", async () => {
    const port = makePort({ override: { instanceSettings: { authMode: "login" } } });

    await expect(port.resolveRuntime()).resolves.toMatchObject({ env: expect.any(Object) });
  });

  test("storing the missing secret lets the next launch through", async () => {
    const port = makePort({ override: { instanceSettings: { authMode: "api_key" } } });
    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);

    expect(await port.setSecrets({ apiKey: "sk-1" })).toEqual({ apiKey: true });

    await expect(port.resolveRuntime()).resolves.toBeDefined();
  });

  test("clearing a secret puts the instance back in error", async () => {
    const port = makePort({ override: { instanceSettings: { authMode: "api_key" } } });
    await port.setSecrets({ apiKey: "sk-1" });
    await port.resolveRuntime();

    expect(await port.setSecrets({ apiKey: null })).toEqual({ apiKey: false });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
  });

  test("rejects secret updates for keys the provider never declared", async () => {
    const port = makePort();

    await expect(port.setSecrets({ nope: "x" })).rejects.toThrow(/nope/);
    await expect(port.setSecrets({ authMode: "x" })).rejects.toThrow(/authMode/);
  });

  test("rejects settings the provider's schema does not accept", async () => {
    const port = makePort({ override: { instanceSettings: { authMode: "oauth" } } });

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
          credentialBindingKey: "key-1",
        }),
      }),
      override: { env: { EXPLICIT: "user" } },
    });

    await expect(port.resolveRuntime()).resolves.toEqual({
      env: { CLAUDE_CONFIG_DIR: "/instance" },
      unsetEnv: ["AMBIENT"],
      args: ["--home", "x"],
      credentialBindingKey: "key-1",
    });
  });

  test("runs the sign-in command hook with the resolved launch", async () => {
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => ({ env: { HOME_DIR: "/instance" } }),
        signInCommand: (_ctx, resolved) => [
          "claude",
          "auth",
          "login",
          resolved.env?.HOME_DIR ?? "",
        ],
      }),
    });

    await expect(port.signInCommand()).resolves.toEqual(["claude", "auth", "login", "/instance"]);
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
    await storage.secrets.set("claude-work", { apiKey: "sk-1", stale: "old" });

    await makePort({
      hooks,
      override: { instanceSettings: { authMode: "login" } },
    }).resolveRuntime();
    await makePort({
      hooks,
      override: { instanceDir: true, instanceSettings: { authMode: "api_key", apiKey: "leak" } },
    }).resolveRuntime();

    expect(seen[0]).toMatchObject({
      id: "claude-work",
      baseProvider: "claude",
      settings: { authMode: "login" },
    });
    expect(seen[0].secrets).toEqual({});
    expect(seen[0]).not.toHaveProperty("instanceDir");
    expect(seen[1]).toMatchObject({
      instanceDir: path.join(home, "providers", "claude-work"),
      settings: { authMode: "api_key" },
    });
    expect(seen[1].secrets).toEqual({ apiKey: "sk-1" });
    expect(seen[1].settings).not.toHaveProperty("apiKey");
  });

  test("an instance without hooks adds nothing to a launch", async () => {
    const port = createInProcessInstancePort({
      id: "proxy",
      baseProvider: "claude",
      override: { env: { ANTHROPIC_BASE_URL: "https://proxy" } },
      storage,
    });

    await expect(port.resolveRuntime()).resolves.toEqual({ env: {}, unsetEnv: [], args: [] });
    expect(await port.describeSettings()).toBeUndefined();
  });

  test("describes settings with values and secret presence, never a secret", async () => {
    await storage.secrets.set("claude-work", { apiKey: "sk-1" });
    const port = makePort({
      override: { instanceSettings: { authMode: "api_key", baseUrl: "https://x", apiKey: "leak" } },
    });

    const described = await port.describeSettings();

    expect(described?.fields.map((field) => field.key)).toEqual(["authMode", "baseUrl", "apiKey"]);
    expect(described?.values).toEqual({ authMode: "api_key", baseUrl: "https://x" });
    expect(described?.secretStatus).toEqual({ apiKey: true });
    expect(JSON.stringify(described)).not.toContain("sk-1");
    expect(JSON.stringify(described)).not.toContain("leak");
  });

  test("cleanup runs the hook, then removes the directory, then the secrets", async () => {
    const order: string[] = [];
    const dir = await storage.directories.ensure("claude-work");
    const port = makePort({
      hooks: makeHooks({
        resolveInstance: () => ({ args: ["resolved"] }),
        async cleanupInstance(ctx, resolved) {
          order.push(
            `hook dir=${existsSync(dir)} secrets=${Object.keys(await storage.secrets.get("claude-work")).length} dir-arg=${ctx.instanceDir === dir} args=${resolved.args?.join()}`,
          );
        },
      }),
      override: { instanceDir: true, instanceSettings: { authMode: "login" } },
    });
    await port.setSecrets({ apiKey: "sk-1" });

    await port.cleanup();

    expect(order).toEqual(["hook dir=true secrets=1 dir-arg=true args=resolved"]);
    expect(existsSync(dir)).toBe(false);
    expect(await storage.secrets.get("claude-work")).toEqual({});
  });

  test("cleanup still removes files, then reports, when the hook fails", async () => {
    const dir = await storage.directories.ensure("claude-work");
    const port = makePort({
      hooks: makeHooks({
        async cleanupInstance() {
          throw new Error("keychain locked");
        },
      }),
      override: { instanceDir: true },
    });
    await port.setSecrets({ apiKey: "sk-1" });

    await expect(port.cleanup()).rejects.toThrow("keychain locked");

    expect(existsSync(dir)).toBe(false);
    expect(await storage.secrets.get("claude-work")).toEqual({});
  });

  test("cleanup works for an instance that was missing its secret", async () => {
    const port = makePort({ override: { instanceSettings: { authMode: "api_key" } } });

    await expect(port.cleanup()).resolves.toBeUndefined();
  });
});

describe("instance secrets storage", () => {
  test("an ID or key named like an Object property is not a stored secret", async () => {
    await storage.secrets.set("constructor", { apiKey: "k" });

    expect(await storage.secrets.secretStatus("constructor", ["apiKey", "toString"])).toEqual({
      apiKey: true,
      toString: false,
    });
    expect(await storage.secrets.get("toString")).toEqual({});
    expect(await storage.secrets.secretStatus("toString", ["apiKey"])).toEqual({ apiKey: false });
  });

  test("an empty value is not a secret", async () => {
    await storage.secrets.set("work", { apiKey: "" });

    expect(await storage.secrets.secretStatus("work", ["apiKey"])).toEqual({ apiKey: false });
  });

  test("an unreadable file is reported without echoing its content", async () => {
    writeFileSync(
      path.join(home, "provider-secrets.json"),
      '{"version":1,"instances":{"a":{"apiKey":"sk-leaky"}} not json',
    );

    const error = await storage.secrets.get("a").catch((caught: Error) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/not valid/);
    expect((error as Error).message).not.toContain("sk-leaky");
    expect((error as Error).message).not.toContain("not json");
    expect(JSON.stringify(error)).not.toContain("sk-leaky");
    expect((error as Error).cause).toBeUndefined();
  });
});

/** Storage whose directory deletion always fails, as when another process holds a file open. */
function stuckDirectoryStorage(): ProviderInstanceStorage {
  return createProviderInstanceStorage({
    paseoHome: home,
    directories: {
      ...storage.directories,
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
    const options = { id: "work", baseProvider: "claude", override: {}, storage };
    const removed = createInProcessInstancePort({ ...options, hooks });
    await storage.claim("work", "claude");
    await storage.secrets.set("work", { apiKey: "old" });

    const removing = removed.cleanup();
    await cleanupStarted.promise;
    const replacement = createInProcessInstancePort({ ...options, hooks: makeSecretHooks() });
    const saved = replacement.setSecrets({ apiKey: "new" });
    finishCleanup.resolve();
    await removing;

    expect(await saved).toEqual({ apiKey: true });
    expect(await storage.secrets.get("work")).toEqual({ apiKey: "new" });
    await expect(removed.resolveRuntime()).rejects.toThrow(/was removed/);
  });

  test("a replacement is refused, and never reads the old keys, when the old state could not be deleted", async () => {
    const options = {
      id: "work",
      baseProvider: "claude",
      override: {},
      storage: stuckDirectoryStorage(),
    };
    const removed = createInProcessInstancePort({ ...options, hooks: makeSecretHooks() });
    await storage.secrets.set("work", { apiKey: "old" });

    await expect(removed.cleanup()).rejects.toThrow(/EBUSY/);

    expect(await storage.secrets.get("work")).toEqual({});
    const replacement = createInProcessInstancePort({ ...options, hooks: makeSecretHooks() });
    await expect(replacement.setSecrets({ apiKey: "new" })).rejects.toThrow(
      ProviderInstanceConfigurationError,
    );
    await expect(replacement.resolveRuntime()).rejects.toThrow(/removing the previous instance/);
  });

  test("an ID that now belongs to another provider starts without the old provider's keys and files", async () => {
    const options = { id: "work", override: { instanceDir: true as const }, storage };
    const before = createInProcessInstancePort({
      ...options,
      baseProvider: "claude",
      hooks: makeSecretHooks(),
    });
    await before.setSecrets({ apiKey: "claude-key" });
    const directory = await storage.directories.ensure("work");
    writeFileSync(path.join(directory, "login"), "claude-login");

    // The daemon restarted with `extends` changed, so nothing in memory remembers the old owner.
    const restarted = createProviderInstanceStorage({ paseoHome: home });
    const after = createInProcessInstancePort({
      ...options,
      storage: restarted,
      baseProvider: "codex",
      hooks: makeSecretHooks(),
    });

    expect(await after.describeSettings()).toMatchObject({ secretStatus: { apiKey: false } });
    expect(await restarted.secrets.get("work")).toEqual({});
    expect(existsSync(path.join(directory, "login"))).toBe(false);
    await expect(after.setSecrets({ apiKey: "codex-key" })).resolves.toEqual({ apiKey: true });
    const same = createInProcessInstancePort({
      ...options,
      storage: createProviderInstanceStorage({ paseoHome: home }),
      baseProvider: "codex",
      hooks: makeSecretHooks(),
    });
    expect(await same.describeSettings()).toMatchObject({ secretStatus: { apiKey: true } });
  });
});

describe("cleaning up an instance after its owner changed", () => {
  function cleanupSpy() {
    const seen: Array<{ secrets: Readonly<Record<string, string>>; instanceDir?: string }> = [];
    const hooks: ProviderInstanceHooks = {
      ...makeSecretHooks(),
      cleanupInstance: async (ctx) => {
        seen.push({ secrets: ctx.secrets, instanceDir: ctx.instanceDir });
      },
    };
    return { seen, hooks };
  }

  async function leaveClaudeStateBehind() {
    const claude = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      hooks: makeSecretHooks(),
      override: { instanceDir: true },
      storage,
    });
    await claude.setSecrets({ apiKey: "claude-key" });
    await claude.resolveRuntime();
    const directory = storage.directories.pathFor("work");
    writeFileSync(path.join(directory, "login"), "claude-login");
    return directory;
  }

  test("a provider that took over the ID never sees the previous provider's keys or directory", async () => {
    const directory = await leaveClaudeStateBehind();
    // The daemon restarted with `extends` changed, so nothing in memory remembers the old owner.
    const restarted = createProviderInstanceStorage({ paseoHome: home });
    const { seen, hooks } = cleanupSpy();
    const codex = createInProcessInstancePort({
      id: "work",
      baseProvider: "codex",
      hooks,
      override: { instanceDir: true },
      storage: restarted,
    });

    await codex.cleanup();

    expect(seen).toEqual([]);
    expect(existsSync(directory)).toBe(false);
    expect(await restarted.secrets.get("work")).toEqual({});
    expect(await restarted.secrets.owner("work")).toBeUndefined();
  });

  test("the owner's cleanup after a restart still receives its own keys and directory", async () => {
    const directory = await leaveClaudeStateBehind();
    const restarted = createProviderInstanceStorage({ paseoHome: home });
    const { seen, hooks } = cleanupSpy();
    const claude = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      hooks,
      override: { instanceDir: true },
      storage: restarted,
    });

    await claude.cleanup();

    expect(seen).toEqual([{ secrets: { apiKey: "claude-key" }, instanceDir: directory }]);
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
      assertLaunchable: async () => {
        await Promise.resolve();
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
    expect(await storage.secrets.owner("remote")).toBeUndefined();
  });

  test("a launch the adapter refuses starts nothing and creates no directory", async () => {
    let resolved = 0;
    const port = createInstancePort({
      id: "remote",
      baseProvider: "plugin",
      override: { instanceDir: true },
      storage,
      adapter: {
        contextFor: ({ settings }) => ({ settings, secrets: {} }),
        assertLaunchable: async () => {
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
  const workerDir = path.dirname(fileURLToPath(import.meta.url));

  test("a resolved instance keeps working when a newer worker adds a field", () => {
    const parsed = ResolvedInstanceSchema.parse({ env: { A: "1" }, futureField: true });

    expect(parsed.env).toEqual({ A: "1" });
  });

  const forbiddenImport =
    /^(node:)?fs(\/promises)?$|private-files|\/(directories|secrets|symlinks)\.js$/;

  /** Every module specifier the entry's emitted imports reach; allowed local files are followed. */
  function reachableImports(entry: string): string[] {
    const seen = new Set<string>();
    const queue = [entry];
    const reached: string[] = [];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      for (const statement of source.statements) {
        const specifier = runtimeModuleSpecifier(statement);
        if (specifier === undefined) continue;
        reached.push(specifier);
        if (specifier.startsWith(".") && !forbiddenImport.test(specifier)) {
          queue.push(path.join(path.dirname(file), specifier.replace(/\.js$/, ".ts")));
        }
      }
    }
    return reached;
  }

  /** The module an import or re-export loads when the code runs; type-only ones load nothing. */
  function runtimeModuleSpecifier(statement: ts.Statement): string | undefined {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      const bindings = clause?.namedBindings;
      const onlyTypes =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length > 0 &&
            bindings.elements.every((element) => element.isTypeOnly)));
      return onlyTypes ? undefined : statement.moduleSpecifier.text;
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      return statement.moduleSpecifier.text;
    }
    return undefined;
  }

  test("the worker entry reaches no filesystem or storage code", () => {
    const reached = reachableImports(path.join(workerDir, "worker.ts"));

    expect(reached.filter((fileName) => forbiddenImport.test(fileName))).toEqual([]);
  });

  test("the check sees a side-effect import and a re-export of storage code, and ignores type-only imports", () => {
    writeFileSync(path.join(home, "helper.ts"), 'import "node:fs";\n');
    writeFileSync(
      path.join(home, "entry.ts"),
      [
        'export { createInstanceSecrets } from "./internal/secrets.js";',
        'export * from "./helper.js";',
        'import type { InstanceSecrets } from "./internal/secrets.js";',
        'import { type Stats } from "node:fs";',
        "",
      ].join("\n"),
    );

    const reached = reachableImports(path.join(home, "entry.ts"));

    expect(reached.filter((fileName) => forbiddenImport.test(fileName))).toEqual([
      "./internal/secrets.js",
      "node:fs",
    ]);
  });
});

describe("removing an instance while it is in use", () => {
  test("a launch already preparing finishes before its directory is deleted, even with no cleanup hook", async () => {
    const order: string[] = [];
    const removeCalled = Promise.withResolvers<void>();
    const observed: ProviderInstanceStorage = {
      ...storage,
      directories: {
        ...storage.directories,
        remove: async (id) => {
          order.push("remove");
          removeCalled.resolve();
          await storage.directories.remove(id);
        },
      },
    };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      hooks: {
        prepareInstance: async () => {
          entered.resolve();
          await release.promise;
          order.push("prepared");
        },
      },
      override: { instanceDir: true },
      storage: observed,
    });
    const launching = port.resolveRuntime();
    await entered.promise;

    const cleaning = port.cleanup();
    // A cleanup that does not wait calls `remove` within microtasks; give it the chance to.
    await Promise.race([removeCalled.promise, new Promise((resolve) => setTimeout(resolve, 50))]);
    release.resolve();
    await launching;
    await cleaning;

    expect(order).toEqual(["prepared", "remove"]);
    expect(existsSync(storage.directories.pathFor("work"))).toBe(false);
  });

  test("an instance deleted before a launch reaches its directory never gets one, and keeps no owner", async () => {
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const port = createInstancePort({
      id: "work",
      baseProvider: "claude",
      override: { instanceDir: true },
      storage,
      adapter: {
        contextFor: ({ settings }) => ({ settings, secrets: {} }),
        assertLaunchable: async () => {
          paused.resolve();
          await release.promise;
        },
      },
    });
    const launching = port.resolveRuntime().catch((error: unknown) => error);
    await paused.promise;
    const cleaning = port.cleanup();
    release.resolve();

    expect(await launching).toBeInstanceOf(ProviderInstanceConfigurationError);
    await cleaning;

    expect(existsSync(storage.directories.pathFor("work"))).toBe(false);
    expect(await storage.secrets.owner("work")).toBeUndefined();
    await expect(port.resolveRuntime()).rejects.toThrow(/was removed/);
    expect(existsSync(storage.directories.pathFor("work"))).toBe(false);
  });

  test("a launch that never started cannot recreate the directory or claim the ID after removal", async () => {
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      override: { instanceDir: true },
      storage,
    });
    await port.cleanup();

    await expect(port.resolveRuntime()).rejects.toThrow(/was removed/);
    await expect(port.describeSettings()).resolves.toBeUndefined();

    expect(existsSync(storage.directories.pathFor("work"))).toBe(false);
    expect(await storage.secrets.owner("work")).toBeUndefined();
  });

  test("a directory that could not be deleted is removed by the next claim of the ID, even by the same provider after a restart", async () => {
    const options = {
      id: "work",
      baseProvider: "claude",
      hooks: makeSecretHooks(),
      override: { instanceDir: true as const },
    };
    const removed = createInProcessInstancePort({ ...options, storage: stuckDirectoryStorage() });
    await removed.setSecrets({ apiKey: "old" });
    await removed.resolveRuntime();
    const directory = storage.directories.pathFor("work");
    writeFileSync(path.join(directory, "login"), "stale-login");
    await expect(removed.cleanup()).rejects.toThrow(/EBUSY/);

    const restarted = createProviderInstanceStorage({ paseoHome: home });
    await createInProcessInstancePort({ ...options, storage: restarted }).resolveRuntime();

    expect(existsSync(path.join(directory, "login"))).toBe(false);
    expect(await restarted.secrets.get("work")).toEqual({});
  });

  test("a settings read still claiming the ID cannot erase a replacement's key", async () => {
    const claude = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      hooks: makeSecretHooks(),
      override: { instanceDir: true },
      storage,
    });
    await claude.setSecrets({ apiKey: "claude-key" });
    // The ID is owned by claude while this reader belongs to codex, so its claim must delete
    // claude's state, and its first deletion is where it pauses.
    const removing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let pauseNext = true;
    const restarted = createProviderInstanceStorage({
      paseoHome: home,
      directories: {
        ...storage.directories,
        remove: async (id) => {
          if (pauseNext) {
            pauseNext = false;
            removing.resolve();
            await resume.promise;
          }
          await storage.directories.remove(id);
        },
      },
    });
    const reader = createInProcessInstancePort({
      id: "work",
      baseProvider: "codex",
      hooks: makeSecretHooks(),
      override: { instanceDir: true },
      storage: restarted,
    });
    const reading = reader.describeSettings().catch((error: unknown) => error);
    await removing.promise;

    const cleaning = reader.cleanup();
    const replacement = createInProcessInstancePort({
      id: "work",
      baseProvider: "codex",
      hooks: makeSecretHooks(),
      override: { instanceDir: true },
      storage: restarted,
    });
    const saving = replacement.setSecrets({ apiKey: "new-key" });
    // Without serialization the removal and the save finish here, while the claim is still paused.
    await Promise.race([
      Promise.all([cleaning, saving]),
      new Promise((resolve) => setTimeout(resolve, 50)),
    ]);
    resume.resolve();
    await reading;
    await cleaning;
    await saving;

    expect(await restarted.secrets.get("work")).toEqual({ apiKey: "new-key" });
    expect(await restarted.secrets.owner("work")).toBe("codex");
  });

  test("cleanup after a required key was cleared never runs the resolve hook", async () => {
    let resolved = 0;
    const cleanedWith: unknown[] = [];
    const hooks: ProviderInstanceHooks = {
      instanceSettings: {
        schema: z.object({}),
        fields: [{ type: "secret", key: "apiKey", label: "API key", required: true }],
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

describe("secret lookups ignore inherited properties", () => {
  const fields = [{ type: "secret" as const, key: "constructor", label: "Key", required: true }];

  test("a required secret named like an Object property is missing until it is stored", async () => {
    const hooks: ProviderInstanceHooks = {
      instanceSettings: { schema: z.object({}), fields },
    };
    const port = createInProcessInstancePort({
      id: "work",
      baseProvider: "claude",
      hooks,
      override: {},
      storage,
    });

    await expect(port.resolveRuntime()).rejects.toThrow(ProviderInstanceConfigurationError);
    await port.setSecrets({ constructor: "sk" });
    await expect(port.resolveRuntime()).resolves.toBeDefined();
  });

  test("a visibleWhen key named like an Object property is not satisfied by the prototype", () => {
    const hidden = visibleFields(
      [{ type: "text", key: "x", label: "X", visibleWhen: { key: "constructor", equals: "a" } }],
      {},
    );

    expect(hidden).toEqual([]);
  });
});

function makeSecretHooks(): ProviderInstanceHooks {
  return {
    instanceSettings: {
      schema: z.object({}),
      fields: [{ type: "secret", key: "apiKey", label: "API key" }],
    },
  };
}
