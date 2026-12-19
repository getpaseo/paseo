import path from "node:path";
import { beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import type { ProviderInstanceHooks } from "@getpaseo/plugin/server/provider";

import { createTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentCapabilityFlags, AgentClient } from "./agent-sdk-types.js";
import {
  createInProcessInstancePort,
  createProviderInstanceStorage,
  type ProviderInstanceStorage,
} from "./provider-instances/index.js";
import { buildProviderRegistry, type RegisteredProviderDefinition } from "./provider-registry.js";
import type { ProviderOverride, ProviderRuntimeSettings } from "./provider-launch-config.js";

const CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: true,
  supportsMcpServers: true,
  supportsReasoningStream: true,
  supportsToolInvocations: true,
};

const HOOKS: ProviderInstanceHooks = {
  instanceSettings: {
    schema: z.object({ baseUrl: z.string().optional() }),
    fields: [
      { type: "text", key: "baseUrl", label: "Base URL" },
      { type: "secret", key: "apiKey", label: "API key", required: true },
    ],
  },
  resolveInstance: (ctx) => ({
    env: { CONFIG_DIR: ctx.instanceDir ?? "", API_KEY: ctx.secrets.apiKey ?? "", SHARED: "hook" },
    unsetEnv: ["AMBIENT_KEY"],
    args: ["--home", ctx.instanceDir ?? ""],
  }),
};

describe("provider registry instances", () => {
  let home: string;
  let storage: ProviderInstanceStorage;
  let launches: Array<ProviderRuntimeSettings | undefined>;
  let calls: string[];
  let created: AgentClient[];
  let retired: AgentClient[];
  let availabilityArgs: unknown[][];

  beforeEach(async () => {
    home = await createTempDir("provider-registry-instances-");
    storage = createProviderInstanceStorage({ paseoHome: home });
    launches = [];
    calls = [];
    created = [];
    retired = [];
    availabilityArgs = [];
  });

  function fakeProvider(options: {
    withHooks: boolean;
    detailedAvailability?: boolean;
  }): RegisteredProviderDefinition {
    return {
      id: "fake",
      label: "Fake",
      description: "A provider with instances",
      docsUrl: null,
      defaultModeId: null,
      modes: [],
      supportsLaunchWrap: false,
      ...(options.withHooks
        ? {
            createInstancePort: (input) => createInProcessInstancePort({ ...input, hooks: HOOKS }),
          }
        : {}),
      retireClient: (client) => retired.push(client),
      createClient: (_logger, runtimeSettings) => {
        launches.push(runtimeSettings);
        const client: AgentClient = {
          provider: "fake",
          capabilities: CAPABILITIES,
          isAvailable: async (...args) => {
            availabilityArgs.push(args);
            return true;
          },
          ...(options.detailedAvailability === false
            ? {}
            : {
                checkAvailability: async () => {
                  calls.push("checkAvailability");
                  return { status: "available" as const };
                },
              }),
          fetchCatalog: async () => {
            calls.push("fetchCatalog");
            return { models: [], modes: [] };
          },
          createSession: async () => {
            calls.push("createSession");
            throw new Error("fake sessions are not implemented");
          },
          resumeSession: async () => {
            calls.push("resumeSession");
            throw new Error("fake sessions are not implemented");
          },
          resolveUsageLaunch: async () => {
            calls.push("resolveUsageLaunch");
            return undefined;
          },
        };
        created.push(client);
        return client;
      },
    };
  }

  function buildWorkInstance(
    override: Partial<ProviderOverride> = {},
    withHooks = true,
  ): AgentClient {
    const registry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { fake: fakeProvider({ withHooks }) },
      instanceStorage: storage,
      providerOverrides: {
        "fake-work": {
          extends: "fake",
          label: "Fake (Work)",
          instanceDir: true,
          instanceSettings: { baseUrl: "https://proxy.test" },
          env: { SHARED: "user", USER_ONLY: "u" },
          ...override,
        },
      },
    });
    return registry["fake-work"]!.createClient(createTestLogger());
  }

  test("a launch layers the instance over the base provider's settings and the user's env", async () => {
    await storage.secrets.set("fake-work", { apiKey: "sk-work" });
    const client = buildWorkInstance();

    await client.fetchCatalog({ scope: "global" });

    const instanceDir = path.join(home, "providers", "fake-work");
    expect(launches.at(-1)).toEqual({
      env: { CONFIG_DIR: instanceDir, API_KEY: "sk-work", SHARED: "user", USER_ONLY: "u" },
      unsetEnv: ["AMBIENT_KEY"],
      command: { mode: "append", args: ["--home", instanceDir] },
    });
  });

  test("a missing required secret fails closed before anything launches", async () => {
    const client = buildWorkInstance();

    await expect(client.checkAvailability?.()).resolves.toMatchObject({
      status: "error",
      message: expect.stringContaining("apiKey"),
    });
    await expect(client.fetchCatalog({ scope: "global" })).rejects.toThrow(/apiKey/);
    await expect(client.createSession({ provider: "fake-work", cwd: "/tmp" })).rejects.toThrow(
      /apiKey/,
    );
    await expect(client.resumeSession({ provider: "fake-work", sessionId: "s" })).rejects.toThrow(
      /apiKey/,
    );
    await expect(client.resolveUsageLaunch?.()).rejects.toThrow(/apiKey/);

    expect(calls).toEqual([]);
  });

  test("setting the missing secret lets the same client launch next", async () => {
    const registry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { fake: fakeProvider({ withHooks: true }) },
      instanceStorage: storage,
      providerOverrides: { "fake-work": { extends: "fake", label: "Work", instanceDir: true } },
    });
    const definition = registry["fake-work"]!;
    const client = definition.createClient(createTestLogger());
    await expect(client.fetchCatalog({ scope: "global" })).rejects.toThrow(/apiKey/);

    await definition.instancePort!.setSecrets({ apiKey: "sk-late" });

    await expect(client.fetchCatalog({ scope: "global" })).resolves.toBeDefined();
    expect(launches.at(-1)?.env?.API_KEY).toBe("sk-late");
  });

  test("a client the instance's new runtime replaced is handed back to its provider", async () => {
    const registry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { fake: fakeProvider({ withHooks: true }) },
      instanceStorage: storage,
      providerOverrides: { "fake-work": { extends: "fake", label: "Work", instanceDir: true } },
    });
    const definition = registry["fake-work"]!;
    const client = definition.createClient(createTestLogger());
    await definition.instancePort!.setSecrets({ apiKey: "first" });
    await client.fetchCatalog({ scope: "global" });
    const launchedFirst = created.at(-1);

    await definition.instancePort!.setSecrets({ apiKey: "second" });
    await client.fetchCatalog({ scope: "global" });
    await client.fetchCatalog({ scope: "global" });

    expect(created.at(-1)).not.toBe(launchedFirst);
    expect(retired).toEqual([launchedFirst]);
  });

  test("an availability check forwards its signal and options when the client has no detailed check", async () => {
    await storage.secrets.set("fake-work", { apiKey: "sk" });
    const registry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { fake: fakeProvider({ withHooks: true, detailedAvailability: false }) },
      instanceStorage: storage,
      providerOverrides: { "fake-work": { extends: "fake", label: "Work", instanceDir: true } },
    });
    const signal = new AbortController().signal;

    const availability = await registry["fake-work"]!.createClient(
      createTestLogger(),
    ).checkAvailability?.(signal, { scope: "global" });

    expect(availability).toEqual({ status: "available" });
    expect(availabilityArgs).toEqual([[signal, { scope: "global" }]]);
  });

  test("an instance of a provider without instance hooks launches exactly as before", async () => {
    const client = buildWorkInstance(
      { instanceDir: undefined, instanceSettings: undefined },
      false,
    );

    await client.fetchCatalog({ scope: "global" });

    expect(launches.at(-1)).toEqual({ env: { SHARED: "user", USER_ONLY: "u" } });
  });

  test("a provider with instance hooks gets a port, and a built-in provider without instance configuration does not", () => {
    const registry = buildProviderRegistry(createTestLogger(), {
      pluginProviders: { fake: fakeProvider({ withHooks: true }) },
      instanceStorage: storage,
      providerOverrides: { "fake-work": { extends: "fake", label: "Work", instanceDir: true } },
    });

    expect(registry["fake-work"]!.instancePort).toBeDefined();
    expect(registry.fake!.instancePort).toBeDefined();
    expect(registry.claude!.instancePort).toBeUndefined();
  });
});
