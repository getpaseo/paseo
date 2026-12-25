import {
  checkClientAvailability,
  type AgentClient,
  type AgentClientAvailability,
  type AgentClientInstallation,
} from "../../agent-sdk-types.js";
import type { ProviderCommand, ProviderRuntimeSettings } from "../../provider-launch-config.js";
import type { ProviderInstancePort, ProviderInstanceRuntime } from "../index.js";
import { MissingSecretsError } from "./hook-adapter.js";

/**
 * Add the instance's launch contribution to the settings the provider inherits. The environment is
 * layered: inherited, then the instance's `unsetEnv`, then its `env`.
 */
export function applyInstanceRuntime(
  settings: ProviderRuntimeSettings | undefined,
  runtime: ProviderInstanceRuntime,
): ProviderRuntimeSettings {
  const removed = new Set(runtime.unsetEnv);
  const inherited = Object.fromEntries(
    Object.entries(settings?.env ?? {}).filter(([name]) => !removed.has(name)),
  );
  const unsetEnv = [...(settings?.unsetEnv ?? []), ...runtime.unsetEnv];
  return {
    ...settings,
    env: { ...inherited, ...runtime.env },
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
  retire: "static",
  provider: "static",
  capabilities: "negotiated",
  catalogRefresh: "static",
  supportsLaunchWrap: "static",
  installation: "static",
  nativeSessionStoreKey: "static",
  declareConfiguredModels: "static",
  resolveConfiguredModel: "static",
  resolveCreateConfig: "static",
  isCreateConfigUnattended: "static",
  effectiveOptions: "static",
  resolveCapabilities: "static",
};

export interface InstanceRuntimeClientOptions {
  port: ProviderInstancePort;
  /**
   * Build the provider's client. `undefined` builds the one without the instance's contribution,
   * which answers static questions, and the installation while a secret is missing.
   */
  createClient: (runtime: ProviderInstanceRuntime | undefined) => AgentClient;
}

/**
 * A client that waits for the instance to resolve before it launches anything. A failed resolution
 * (a missing secret, invalid settings) fails every launching call and starts no process. Only the
 * installation still answers without a secret, from the launch the user configured.
 */
export function createInstanceRuntimeClient(options: InstanceRuntimeClientOptions): AgentClient {
  const { port, createClient } = options;
  const staticClient = createClient(undefined);
  // Only the client for the newest runtime is current; a new runtime retires the one before it.
  let launched: { runtime: ProviderInstanceRuntime; client: AgentClient } | undefined;
  let retired = false;
  const retiredClients = new WeakSet<AgentClient>();

  /** The one way a client built here is retired, so that each one is told once. */
  function retireClient(client: AgentClient): void {
    if (retiredClients.has(client)) return;
    retiredClients.add(client);
    client.retire?.();
  }

  async function resolvedClient(): Promise<AgentClient> {
    const runtime = await port.resolveRuntime();
    if (launched?.runtime !== runtime) {
      // A new runtime means the settings or secrets changed; the client built on the old one is stale.
      if (launched) retireClient(launched.client);
      launched = { runtime, client: createClient(runtime) };
    }
    return launched.client;
  }

  /**
   * A credential doesn't change which program is installed, so while one is missing the client
   * without the instance's contribution answers for the installation.
   */
  async function installationClient(): Promise<AgentClient> {
    try {
      return await resolvedClient();
    } catch (error) {
      if (error instanceof MissingSecretsError) return staticClient;
      throw error;
    }
  }

  /**
   * Run `run` on the client `resolve` answers with, by default the one for the current runtime. A
   * launch still resolving when the wrapper is retired builds its client afterwards, so that client
   * is released once `run` is done with it.
   */
  async function withClient<T>(
    run: (client: AgentClient) => Promise<T>,
    resolve: () => Promise<AgentClient> = resolvedClient,
  ): Promise<T> {
    const client = await resolve();
    try {
      return await run(client);
    } finally {
      if (retired) retireClient(client);
    }
  }

  function resolved(member: string | symbol): unknown {
    return (...args: unknown[]) =>
      withClient(async (client) => {
        const method = Reflect.get(client, member) as (...args: unknown[]) => unknown;
        return method.apply(client, args);
      });
  }

  async function checkAvailability(
    ...args: Parameters<NonNullable<AgentClient["checkAvailability"]>>
  ): Promise<AgentClientAvailability> {
    try {
      return await withClient((client) => checkClientAvailability(client, ...args));
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Run the same callback on the client that answers for the installation. */
  function onInstallation<K extends "inspect" | "checkForUpdates" | "update", Result>(
    name: K,
    run: (callback: NonNullable<AgentClientInstallation[K]>) => Promise<Result>,
  ): Promise<Result> {
    return withClient(async (client) => {
      const owner = client.installation;
      const callback = owner?.[name];
      if (!owner || !callback) {
        throw new Error(
          `Provider "${staticClient.provider}" does not support installation ${name}.`,
        );
      }
      return run(callback.bind(owner) as NonNullable<AgentClientInstallation[K]>);
    }, installationClient);
  }

  /**
   * The links answer without launching, but inspecting and updating run the provider's own
   * tooling, so they wait for the resolved runtime like a launch does, unless only a secret is
   * missing.
   */
  function installation(): AgentClientInstallation | undefined {
    const links = staticClient.installation;
    if (!links) return undefined;
    return {
      installUrl: links.installUrl,
      updateUrl: links.updateUrl,
      ...(links.inspect
        ? { inspect: (context) => onInstallation("inspect", (inspect) => inspect(context)) }
        : {}),
      ...(links.checkForUpdates
        ? {
            checkForUpdates: (context) =>
              onInstallation("checkForUpdates", (check) => check(context)),
          }
        : {}),
      ...(links.update
        ? { update: (context) => onInstallation("update", (update) => update(context)) }
        : {}),
    };
  }

  const members: Record<string, unknown> = {
    get installation() {
      return installation();
    },
    get nativeSessionStoreKey() {
      const providerKey = staticClient.nativeSessionStoreKey?.bind(staticClient);
      if (!providerKey) return undefined;
      const { directories, env } = port;
      return () => providerKey({ directories, env });
    },
    checkAvailability,
    async isAvailable(...args: Parameters<AgentClient["isAvailable"]>) {
      return (await checkAvailability(...args)).status === "available";
    },
    retire() {
      retired = true;
      retireClient(staticClient);
      if (launched) retireClient(launched.client);
    },
    async shutdown() {
      await Promise.all([staticClient, launched?.client].map((client) => client?.shutdown?.()));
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
