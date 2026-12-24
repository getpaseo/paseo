import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { resolveDaemonVersion } from "../daemon-version.js";

const PLUGIN_ID = "instance-fixture-plugin";
const BASE_PROVIDER = "instance-fixture";
const WORK_PROVIDER = "instance-work";
const isPosix = process.platform !== "win32";

async function createInstanceFixturePlugin(root: string, logPath: string): Promise<string> {
  const directory = path.join(root, "plugin");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "paseo-plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      requirements: { paseo: `>=${resolveDaemonVersion(import.meta.url)}` },
    }),
  );
  await writeFile(
    path.join(directory, "index.server.ts"),
    `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DirectoryFieldValueSchema } from "@getpaseo/plugin/server/provider";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";

const LOG = ${JSON.stringify(logPath)};
const log = (entry: unknown) => appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const CAPABILITIES = ["prompt.message", "session.persistence"];

const provider: ProviderRegistration = {
  id: ${JSON.stringify(BASE_PROVIDER)},
  label: "Instance fixture",
  command: [${JSON.stringify(process.execPath)}],
  // A shared catalogue key is resolved before any launch, so a missing secret must still surface its settings.
  async getCatalogCacheKey() { return "instance-fixture-shared"; },
  instance: {
    instanceSettings: {
      // The schema, not the field descriptor, decides that an unset mode means API key.
      schema: z.object({ config: DirectoryFieldValueSchema.optional(), cache: DirectoryFieldValueSchema.optional(), mode: z.enum(["login", "api_key"]).default("api_key"), region: z.string().default("eu") }),
      fields: [
        { type: "directory", key: "config", label: "Config" },
        { type: "directory", key: "cache", label: "Cache" },
        {
          type: "select",
          key: "mode",
          label: "Sign-in",
          options: [
            { value: "login", label: "Login" },
            { value: "api_key", label: "API key" },
          ],
        },
        { type: "text", key: "region", label: "Region" },
        {
          type: "secret",
          key: "apiKey",
          label: "API key",
          required: true,
          visibleWhen: { key: "mode", equals: "api_key" },
        },
        { type: "secret", key: "token", label: "Token", required: true, visibleWhen: { key: "config", equals: { mode: "managed" } } },
      ],
    },
    resolveInstance: (ctx) => ({
      env: {
        FIXTURE_ID: ctx.id,
        FIXTURE_CONFIG: ctx.directories.config?.path,
        FIXTURE_CACHE: ctx.directories.cache?.path,
        FIXTURE_REGION: String(ctx.settings.region),
        FIXTURE_KEY: ctx.secrets.apiKey ?? "",
        FIXTURE_SHARED: "hook",
      },
      unsetEnv: ["FIXTURE_AMBIENT"],
      args: ["--fixture-home", ctx.directories.config?.path ?? "none"],
    }),
    prepareInstance: async (ctx) => {
      if (ctx.directories.config?.path) writeFileSync(path.join(ctx.directories.config?.path, "prepared"), "yes");
    },
    cleanupInstance: async (ctx) => {
      log({ cleanup: ctx.id, managedDirPath: ctx.managedDirPath, dirExisted: ctx.managedDirPath ? existsSync(ctx.managedDirPath) : false });
    },
  },
  async connect(request) {
    const { command, args, env } = request.launch;
    log({ connect: { command, args, env: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("FIXTURE_"))) } });
    let listener: ((event: ProviderEvent) => void) | null = null;
    const emit = (event: ProviderEvent) => listener?.(event);
    return {
      version: 1,
      capabilities: CAPABILITIES,
      async send(input: ProviderInput) {
        if (input.type === "catalog") {
          emit({
            type: "catalog",
            requestId: input.requestId,
            catalog: { models: [{ id: "fixture-model", label: "Fixture" }], modes: [], thinkingOptions: [], defaultModel: "fixture-model" },
          });
        }
        if ("requestId" in input) emit({ type: "request.completed", requestId: input.requestId });
      },
      onEvent(next: (event: ProviderEvent) => void) {
        listener = next;
        return () => {
          if (listener === next) listener = null;
        };
      },
      async close() {},
    };
  },
};

export default function contribute(server: { registerProvider(p: ProviderRegistration): void }) {
  server.registerProvider(provider);
  return () => undefined;
}`,
  );
  return directory;
}

interface ConnectLog {
  connect?: { command: string; args: string[]; env: Record<string, string> };
  cleanup?: string;
  managedDirPath?: string;
  dirExisted?: boolean;
}

async function readLog(logPath: string): Promise<ConnectLog[]> {
  const text = await readFile(logPath, "utf8");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ConnectLog);
}

test("a plugin provider's instance fails closed without its secret, then launches layered and cleans up on delete", async () => {
  const root = await createTempDir("plugin-provider-instances-");
  const logPath = path.join(root, "calls.log");
  const pluginDirectory = await createInstanceFixturePlugin(root, logPath);
  // The plugin appends to this file when it connects; an unreadable log must fail the test, not look empty.
  await writeFile(logPath, "");
  vi.stubEnv("FIXTURE_AMBIENT", "ambient-login");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: path.join(root, "daemon"),
    workDir: path.join(root, "static"),
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: pluginDirectory, enabled: true } },
  });
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemon.port}/ws`,
    appVersion: "0.9.1",
  });
  onTestFinished(async () => {
    await client.close();
    await daemon.close();
  });
  await client.connect();

  async function snapshotEntry(provider: string) {
    const snapshot = await client.getProvidersSnapshot();
    return snapshot.entries.find((entry) => entry.provider === provider);
  }
  const workEntry = () => snapshotEntry(WORK_PROVIDER);
  const settledWorkEntry = () => settledEntry(WORK_PROVIDER);
  async function settledEntry(provider: string) {
    let entry = await snapshotEntry(provider);
    await expect
      .poll(
        async () => {
          entry = await snapshotEntry(provider);
          return entry?.status;
        },
        { timeout: 20_000 },
      )
      .toMatch(/^(ready|error|unavailable)$/);
    return entry;
  }

  // The user adds an instance that needs an API key it does not have yet.
  await client.patchDaemonConfig({
    providers: {
      [WORK_PROVIDER]: {
        extends: BASE_PROVIDER,
        label: "Instance fixture (Work)",
        instanceSettings: {
          region: "us",
          config: { mode: "managed" },
          cache: { mode: "custom", path: daemon.paseoHome },
        },
        env: { FIXTURE_SHARED: "user" },
      },
    },
  });

  const failed = await settledWorkEntry();
  expect(failed).toMatchObject({
    status: "error",
    error: expect.stringContaining("apiKey"),
    instanceSettings: {
      managedDirPath: path.join(daemon.paseoHome, "providers", WORK_PROVIDER),
      values: { region: "us" },
      secretStatus: { apiKey: false, token: false },
    },
  });
  expect(failed?.error).toContain("token");
  expect(failed?.instanceSettings?.fields.map((field) => field.key)).toEqual([
    "config",
    "cache",
    "mode",
    "region",
    "apiKey",
    "token",
  ]);
  // Both the base provider and the instance need an API key, so neither may connect without one.
  // The base provider's check is separate from the instance's, so wait for it to settle too.
  await settledEntry(BASE_PROVIDER);
  expect((await readLog(logPath)).filter((entry) => entry.connect)).toEqual([]);

  // Saving the secret never echoes it, and the next check launches the instance.
  const saved = await client.setProviderInstanceSecrets(WORK_PROVIDER, {
    apiKey: "sk-test-secret",
    token: "tok-test-secret",
  });
  expect(saved).toMatchObject({
    provider: WORK_PROVIDER,
    secretStatus: { apiKey: true, token: true },
    error: null,
  });
  expect(JSON.stringify(saved)).not.toContain("sk-test-secret");
  expect(JSON.stringify(saved)).not.toContain("tok-test-secret");
  expect(
    await client.setProviderInstanceSecrets("no-such-provider", { apiKey: "x" }),
  ).toMatchObject({
    secretStatus: null,
    error: expect.stringContaining("no-such-provider"),
  });

  await expect.poll(async () => (await workEntry())?.status, { timeout: 20_000 }).toBe("ready");
  const ready = await workEntry();
  expect(ready?.instanceSettings?.secretStatus).toEqual({ apiKey: true, token: true });
  expect(JSON.stringify(ready)).not.toContain("sk-test-secret");

  const managedPath = path.join(daemon.paseoHome, "providers", WORK_PROVIDER);
  if (isPosix) expect((await stat(managedPath)).mode & 0o777).toBe(0o700);
  expect(await readFile(path.join(managedPath, "prepared"), "utf8")).toBe("yes");
  const launched = (await readLog(logPath)).find(
    (entry) => entry.connect?.env.FIXTURE_ID === WORK_PROVIDER,
  )?.connect;
  expect(launched?.args).toEqual(["--fixture-home", managedPath]);
  expect(launched?.env).toMatchObject({
    FIXTURE_CONFIG: managedPath,
    FIXTURE_CACHE: daemon.paseoHome,
    FIXTURE_REGION: "us",
    FIXTURE_KEY: "sk-test-secret",
    FIXTURE_SHARED: "user",
  });
  expect(launched?.env).not.toHaveProperty("FIXTURE_AMBIENT");

  // The secret lives in the private SQLite database, never in config.json or provider-secrets.json.
  const dbPath = path.join(daemon.paseoHome, "paseo.db");
  if (isPosix) expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
  expect(existsSync(path.join(daemon.paseoHome, "provider-secrets.json"))).toBe(false);
  expect(await readFile(path.join(daemon.paseoHome, "config.json"), "utf8")).not.toContain(
    "sk-test-secret",
  );
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) throw new Error("node:sqlite is required");
  const readSecrets = () => {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare("SELECT instance_id, secret_key, secret_value FROM provider_instance_secrets")
        .all();
    } finally {
      db.close();
    }
  };
  expect(readSecrets()).toEqual([
    { instance_id: WORK_PROVIDER, secret_key: "apiKey", secret_value: "sk-test-secret" },
    { instance_id: WORK_PROVIDER, secret_key: "token", secret_value: "tok-test-secret" },
  ]);

  // Deleting the instance runs the provider's cleanup, then removes its directory and secrets,
  // even after the user cleared the key the instance needs to launch.
  expect(await client.setProviderInstanceSecrets(WORK_PROVIDER, { apiKey: null })).toMatchObject({
    secretStatus: { apiKey: false, token: true },
    error: null,
  });
  await client.patchDaemonConfig({ removeProviders: [WORK_PROVIDER] });
  await expect
    .poll(async () => (await readLog(logPath)).find((entry) => entry.cleanup === WORK_PROVIDER), {
      timeout: 20_000,
    })
    .toEqual({ cleanup: WORK_PROVIDER, managedDirPath: managedPath, dirExisted: true });
  await expect
    .poll(
      async () =>
        stat(managedPath).then(
          () => "present",
          (error: NodeJS.ErrnoException) => error.code,
        ),
      { timeout: 20_000 },
    )
    .toBe("ENOENT");
  expect(await workEntry()).toBeUndefined();
  expect(readSecrets()).toEqual([]);

  // The token was never cleared by the user, so only deleting the instance can have removed it:
  // the same instance, created again, starts with neither key.
  await client.patchDaemonConfig({
    providers: { [WORK_PROVIDER]: { extends: BASE_PROVIDER, label: "Instance fixture (Work)" } },
  });
  await expect
    .poll(async () => (await workEntry())?.instanceSettings?.secretStatus, { timeout: 20_000 })
    .toEqual({ apiKey: false, token: false });
});
