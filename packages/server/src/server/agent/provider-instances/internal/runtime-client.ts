import {
  checkClientAvailability,
  type AgentClient,
  type AgentClientAvailability,
  type AgentClientInstallation,
  type AgentModelDefinition,
} from "../../agent-sdk-types.js";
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
 * A "runtime" member is forwarded through an async call, so it must already return a promise;
 * classifying a synchronous member as "runtime" would change its return type and fails to compile.
 */
type MemberPhase<K extends keyof AgentClient> =
  | "static"
  | "negotiated"
  | (NonNullable<AgentClient[K]> extends (...args: never[]) => Promise<unknown>
      ? "runtime"
      : never);

/**
 * Where each client member runs. "runtime" members start a process or read the environment, so
 * they wait for the resolved runtime; "static" members answer without launching anything;
 * "negotiated" members describe what a launched client learned, so they read from the client that
 * launched last and fall back to the static one before anything has. The record covers every
 * member, so a new `AgentClient` member fails to compile until classified.
 */
const MEMBER_PHASE: { [K in keyof AgentClient]-?: MemberPhase<K> } = {
  createSession: "runtime",
  resumeSession: "runtime",
  fetchCatalog: "runtime",
  onCatalogPublished: "static",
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
  capabilities: "negotiated",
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
  /**
   * Called once for each client a new runtime replaced. The wrapper never shuts it down itself:
   * sessions started under the old runtime may still be running, and a built-in client's
   * `shutdown()` ends every discovery. The provider releases it when it is idle.
   */
  retire?: (client: AgentClient) => void;
}

/**
 * A client that waits for the instance to resolve before it launches anything. A failed resolution
 * (a missing secret, invalid settings) fails every launching call and starts no process.
 */
export function createInstanceRuntimeClient(options: InstanceRuntimeClientOptions): AgentClient {
  const { port, createClient, retire } = options;
  const staticClient = createClient(undefined);
  // Only the client for the newest runtime is current; a new runtime retires the one before it.
  let launched: { runtime: ProviderInstanceRuntime; client: AgentClient } | undefined;

  async function resolvedClient(): Promise<AgentClient> {
    const runtime = await port.resolveRuntime();
    if (launched?.runtime !== runtime) {
      // A new runtime means the settings or secrets changed; the client built on the old one is stale.
      if (launched) retire?.(launched.client);
      launched = { runtime, client: createClient(runtime) };
    }
    return launched.client;
  }

  function resolved(member: string | symbol): unknown {
    return async (...args: unknown[]) => {
      const client = await resolvedClient();
      const method = Reflect.get(client, member) as (...args: unknown[]) => unknown;
      return method.apply(client, args);
    };
  }

  async function checkAvailability(
    ...args: Parameters<NonNullable<AgentClient["checkAvailability"]>>
  ): Promise<AgentClientAvailability> {
    try {
      return await checkClientAvailability(await resolvedClient(), ...args);
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** The same callback on the client the resolved runtime built. */
  async function resolvedInstallation<K extends "inspect" | "checkForUpdates" | "update">(
    name: K,
  ): Promise<NonNullable<AgentClientInstallation[K]>> {
    const owner = (await resolvedClient()).installation;
    const callback = owner?.[name];
    if (!owner || !callback) {
      throw new Error(`Provider "${staticClient.provider}" does not support installation ${name}.`);
    }
    return callback.bind(owner) as NonNullable<AgentClientInstallation[K]>;
  }

  /**
   * The links answer without launching, but inspecting and updating run the provider's own
   * tooling, so they wait for the resolved runtime like a launch does.
   */
  function installation(): AgentClientInstallation | undefined {
    const links = staticClient.installation;
    if (!links) return undefined;
    return {
      installUrl: links.installUrl,
      updateUrl: links.updateUrl,
      ...(links.inspect
        ? { inspect: async (context) => (await resolvedInstallation("inspect"))(context) }
        : {}),
      ...(links.checkForUpdates
        ? {
            checkForUpdates: async (context) =>
              (await resolvedInstallation("checkForUpdates"))(context),
          }
        : {}),
      ...(links.update
        ? { update: async (context) => (await resolvedInstallation("update"))(context) }
        : {}),
    };
  }

  const members: Record<string, unknown> = {
    get installation() {
      return installation();
    },
    checkAvailability,
    async isAvailable(...args: Parameters<AgentClient["isAvailable"]>) {
      return (await checkAvailability(...args)).status === "available";
    },
    async shutdown() {
      await Promise.all([staticClient, launched?.client].map((client) => client?.shutdown?.()));
    },
    onCatalogPublished(models: readonly AgentModelDefinition[]) {
      staticClient.onCatalogPublished?.(models);
      launched?.client.onCatalogPublished?.(models);
    },
  };

  return new Proxy(staticClient, {
    get(target, member) {
      if (typeof member === "string" && Object.hasOwn(members, member)) return members[member];
      const phase = Object.hasOwn(MEMBER_PHASE, member)
        ? MEMBER_PHASE[member as keyof AgentClient]
        : "static";
      const source = phase === "negotiated" ? (launched?.client ?? target) : target;
      const value = Reflect.get(source, member) as unknown;
      if (typeof value !== "function") return value;
      return phase === "runtime" ? resolved(member) : value.bind(source);
    },
  });
}
