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

/** Members that start a process or read the environment, so they wait for the resolved runtime. */
const RUNTIME_MEMBERS = new Set<PropertyKey>([
  "createSession",
  "resumeSession",
  "fetchCatalog",
  "isAvailable",
  "checkAvailability",
  "resolveUsageLaunch",
  "getDiagnostic",
  "getCatalogCacheKey",
  "getCatalogBinaryFingerprint",
  "resolveDefaultModeId",
  "listCommands",
  "listControls",
  "listImportableSessions",
  "importSession",
  "archiveNativeSession",
  "unarchiveNativeSession",
  "requireLaunchWrap",
]);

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
      if (typeof member === "string" && member in members) return members[member];
      const value = Reflect.get(target, member) as unknown;
      if (typeof value !== "function") return value;
      return RUNTIME_MEMBERS.has(member) ? resolved(member) : value.bind(target);
    },
  });
}
