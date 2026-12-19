import type { AgentClient } from "../../agent-sdk-types.js";
import type { ProviderCommand, ProviderRuntimeSettings } from "../../provider-launch-config.js";
import type { ProviderInstancePort, ProviderInstanceRuntime } from "../index.js";

/** Add the instance's launch contribution under the settings the user already configured. */
export function applyInstanceRuntime(
  settings: ProviderRuntimeSettings | undefined,
  runtime: ProviderInstanceRuntime,
): ProviderRuntimeSettings {
  const env = { ...runtime.env, ...settings?.env };
  const unsetEnv = [...(settings?.unsetEnv ?? []), ...runtime.unsetEnv];
  return {
    ...settings,
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(unsetEnv.length > 0 ? { unsetEnv } : {}),
    ...(runtime.args.length > 0 ? { command: appendArgs(settings?.command, runtime.args) } : {}),
  };
}

function appendArgs(
  command: ProviderCommand | undefined,
  args: readonly string[],
): ProviderCommand {
  if (command?.mode === "replace") {
    return { mode: "replace", argv: [...command.argv, ...args] };
  }
  const existing = command?.mode === "append" ? (command.args ?? []) : [];
  return { mode: "append", args: [...existing, ...args] };
}

/**
 * Where each client member runs. "runtime" members start a process or read the environment, so
 * they wait for the resolved runtime; "static" members answer without launching anything. The
 * record covers every member, so a new `AgentClient` member fails to compile until classified.
 */
const MEMBER_PHASE: Record<keyof AgentClient, "runtime" | "static"> = {
  createSession: "runtime",
  resumeSession: "runtime",
  fetchCatalog: "runtime",
  isAvailable: "runtime",
  checkAvailability: "runtime",
  resolveUsageLaunch: "runtime",
  getDiagnostic: "runtime",
  getCatalogCacheKey: "runtime",
  getCatalogBinaryFingerprint: "runtime",
  resolveDefaultModeId: "runtime",
  listCommands: "runtime",
  listControls: "runtime",
  listImportableSessions: "runtime",
  importSession: "runtime",
  archiveNativeSession: "runtime",
  unarchiveNativeSession: "runtime",
  requireLaunchWrap: "runtime",
  shutdown: "static",
  provider: "static",
  capabilities: "static",
  catalogRefresh: "static",
  supportsLaunchWrap: "static",
  installation: "static",
  nativeSessionStoreKey: "static",
  resolveConfiguredModel: "static",
  resolveCreateConfig: "static",
  isCreateConfigUnattended: "static",
  effectiveOptions: "static",
  resolveCapabilities: "static",
};

export interface InstanceRuntimeClientOptions {
  port: ProviderInstancePort;
  /** Build the provider's client; `undefined` builds the one that only answers static questions. */
  createClient: (runtime: ProviderInstanceRuntime | undefined) => AgentClient;
}

/**
 * A client that waits for the instance to resolve before it launches anything. A failed resolution
 * (a missing secret, invalid settings) fails every launching call and starts no process.
 */
export function createInstanceRuntimeClient(options: InstanceRuntimeClientOptions): AgentClient {
  const { port, createClient } = options;
  const staticClient = createClient(undefined);
  const launching = new Map<ProviderInstanceRuntime, AgentClient>();

  async function resolvedClient(): Promise<AgentClient> {
    const runtime = await port.resolveRuntime();
    // A new runtime means the settings or secrets changed; clients built on the old one are stale.
    for (const superseded of launching.keys()) {
      if (superseded !== runtime) launching.delete(superseded);
    }
    let client = launching.get(runtime);
    if (!client) {
      client = createClient(runtime);
      launching.set(runtime, client);
    }
    return client;
  }

  function resolved(member: string | symbol): unknown {
    return async (...args: unknown[]) => {
      const client = await resolvedClient();
      const method = Reflect.get(client, member) as (...args: unknown[]) => unknown;
      return method.apply(client, args);
    };
  }

  const members: Record<string, unknown> = {
    async checkAvailability(...args: unknown[]) {
      try {
        const client = await resolvedClient();
        return (
          (await client.checkAvailability?.(
            ...(args as Parameters<NonNullable<AgentClient["checkAvailability"]>>),
          )) ?? { status: (await client.isAvailable()) ? "available" : "unavailable" }
        );
      } catch (error) {
        return { status: "error", message: error instanceof Error ? error.message : String(error) };
      }
    },
    async isAvailable(...args: unknown[]) {
      try {
        const client = await resolvedClient();
        return await client.isAvailable(...(args as Parameters<AgentClient["isAvailable"]>));
      } catch {
        return false;
      }
    },
    async shutdown() {
      await Promise.all([staticClient, ...launching.values()].map((client) => client.shutdown?.()));
    },
  };

  return new Proxy(staticClient, {
    get(target, member) {
      if (typeof member === "string" && Object.hasOwn(members, member)) return members[member];
      const value = Reflect.get(target, member) as unknown;
      if (typeof value !== "function") return value;
      return Object.hasOwn(MEMBER_PHASE, member) &&
        MEMBER_PHASE[member as keyof AgentClient] === "runtime"
        ? resolved(member)
        : value.bind(target);
    },
  });
}
