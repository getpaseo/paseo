import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type { ProviderInstanceSettingsSnapshot } from "@getpaseo/protocol/provider-config";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import { createInstanceDirectories, type InstanceDirectories } from "./internal/directories.js";
import { missingRequiredSecrets, visibleSecrets } from "./internal/fields.js";
import { createInstanceSecrets, type InstanceSecrets } from "./internal/secrets.js";
import { isWorkerInstanceHooks } from "./internal/worker-hooks.js";

export { applyInstanceRuntime, createInstanceRuntimeClient } from "./internal/runtime-client.js";
export { createWorkerInstanceHooks, type WorkerInstanceCall } from "./internal/worker-hooks.js";
export {
  WORKER_INSTANCE_OPERATIONS,
  type WorkerInstanceMetadata,
  type WorkerInstanceOperation,
} from "./worker.js";
export { linkStaticEntries, SymlinkUnavailableError } from "./internal/symlinks.js";
export type { StaticEntryResult, StaticEntryStatus } from "./internal/symlinks.js";

/** The instance cannot launch until the user fixes its configuration. */
export class ProviderInstanceConfigurationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderInstanceConfigurationError";
  }
}

export interface ProviderInstanceStorage {
  directories: InstanceDirectories;
  secrets: InstanceSecrets;
  /**
   * Run the end of instance `id`: deleting what it owns. A new instance that reuses the ID waits
   * for it, so it never reads or loses state that belongs to the instance being removed.
   */
  retire(id: string, work: () => Promise<void>): Promise<void>;
  /**
   * Resolves once no instance with this ID is being retired. Rejects when the last retirement
   * failed, because what it left behind may still belong to the removed instance.
   */
  whenRetired(id: string): Promise<void>;
  /**
   * Record that `id` belongs to `baseProvider`. An ID last used with another provider, such as
   * after `extends` changed while the daemon was stopped, starts empty instead of handing that
   * provider's keys and files to this one.
   */
  claim(id: string, baseProvider: string): Promise<void>;
}

/** The daemon-home files instances own: `providers/<id>/` and `provider-secrets.json`. */
export function createProviderInstanceStorage(options: {
  paseoHome: string;
}): ProviderInstanceStorage {
  const retiring = new Map<string, Promise<void>>();
  const failed = new Map<string, unknown>();
  const directories = createInstanceDirectories(options.paseoHome);
  const secrets = createInstanceSecrets(options.paseoHome);
  return {
    directories,
    secrets,
    retire(id, work) {
      const previous = retiring.get(id) ?? Promise.resolve();
      const run = (async () => {
        await previous;
        await work();
        failed.delete(id);
      })();
      const settled: Promise<void> = run
        .catch((error: unknown) => {
          failed.set(id, error);
        })
        .finally(() => {
          if (retiring.get(id) === settled) retiring.delete(id);
        });
      retiring.set(id, settled);
      return run;
    },
    async claim(id, baseProvider) {
      const owner = await secrets.owner(id);
      if (owner === baseProvider) return;
      if (owner !== undefined) {
        await directories.remove(id);
        await secrets.deleteInstance(id);
      }
      await secrets.setOwner(id, baseProvider);
    },
    async whenRetired(id) {
      await (retiring.get(id) ?? Promise.resolve());
      if (failed.has(id)) {
        throw new ProviderInstanceConfigurationError(
          `Provider "${id}" cannot start: removing the previous instance with this ID failed, so its files or keys may remain.`,
          { cause: failed.get(id) },
        );
      }
    },
  };
}

/** The user's saved configuration for one instance (`agents.providers.<id>`). */
export interface ProviderInstanceOverride {
  instanceDir?: true;
  instanceSettings?: Readonly<Record<string, JsonValue>>;
  env?: Readonly<Record<string, string>>;
}

/**
 * What the instance adds to a launch. The launcher layers it: inherited environment, then
 * `unsetEnv`, then `env`, then the user's explicit `agents.providers.<id>.env`.
 */
export interface ProviderInstanceRuntime {
  env: Readonly<Record<string, string>>;
  unsetEnv: readonly string[];
  args: readonly string[];
  credentialBindingKey?: string;
}

export interface ProviderInstancePort {
  /**
   * Resolve how the instance launches. Runs once and is shared by every caller until a secret
   * changes; a failure is not remembered. Rejects with `ProviderInstanceConfigurationError` when
   * the settings are invalid or a required secret is missing.
   */
  resolveRuntime(): Promise<ProviderInstanceRuntime>;
  /** The command a user runs in a terminal to sign this instance in, when the provider has one. */
  signInCommand(): Promise<readonly string[] | undefined>;
  /** What a client needs to edit this instance. Undefined when the provider declares no settings. */
  describeSettings(): Promise<ProviderInstanceSettingsSnapshot | undefined>;
  /** Store (string) or clear (null) secrets of declared secret fields. Returns which are set. */
  setSecrets(updates: Readonly<Record<string, string | null>>): Promise<Record<string, boolean>>;
  /** Run the provider's cleanup, then delete the instance's directory and secrets. */
  cleanup(): Promise<void>;
}

/** What a provider needs to build the port of one configured instance. */
export interface CreateProviderInstancePortInput {
  id: string;
  baseProvider: string;
  override: ProviderInstanceOverride;
  storage: ProviderInstanceStorage;
}

export interface CreateInProcessInstancePortOptions extends CreateProviderInstancePortInput {
  hooks?: ProviderInstanceHooks;
}

interface ResolvedRuntime {
  runtime: ProviderInstanceRuntime;
  resolved: ResolvedProviderInstance;
}

export function createInProcessInstancePort(
  options: CreateInProcessInstancePortOptions,
): ProviderInstancePort {
  const { id, baseProvider, hooks, override, storage } = options;
  const fields = hooks?.instanceSettings?.fields ?? [];
  const secretKeys = fields.filter((field) => field.type === "secret").map((field) => field.key);
  const secretKeySet = new Set(secretKeys);
  // A plugin worker owns its settings schema, so it validates settings and picks the visible
  // secrets; the daemon passes everything saved and leaves those decisions to the worker.
  const validatedByWorker = isWorkerInstanceHooks(hooks);
  let pending: Promise<ResolvedRuntime> | undefined;
  let removed = false;
  let claimed: Promise<void> | undefined;

  // Secrets reach hooks only through `ctx.secrets`, so a secret saved in the settings is ignored.
  function savedSettings(): Record<string, JsonValue> {
    return Object.fromEntries(
      Object.entries(override.instanceSettings ?? {}).filter(([key]) => !secretKeySet.has(key)),
    );
  }

  function parseSettings(): Record<string, JsonValue> {
    const schema = hooks?.instanceSettings?.schema;
    if (!schema || validatedByWorker) return savedSettings();
    const parsed = schema.safeParse(savedSettings());
    if (!parsed.success) {
      throw new ProviderInstanceConfigurationError(
        `Provider "${id}" has invalid settings: ${parsed.error.message}`,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  async function buildContext(
    settings: Record<string, JsonValue>,
    instanceDir: string | undefined,
  ): Promise<ProviderInstanceContext> {
    const stored = await storage.secrets.get(id);
    const secrets = validatedByWorker
      ? Object.fromEntries(
          secretKeys.filter((key) => stored[key] !== undefined).map((key) => [key, stored[key]]),
        )
      : visibleSecrets(fields, settings, stored);
    return {
      id,
      baseProvider,
      ...(instanceDir ? { instanceDir } : {}),
      settings,
      secrets,
      env: override.env ?? {},
    };
  }

  function assertRequiredSecrets(
    settings: Record<string, JsonValue>,
    ctx: ProviderInstanceContext,
  ): void {
    if (validatedByWorker) return;
    const missing = missingRequiredSecrets(fields, settings, ctx.secrets);
    if (missing.length > 0) {
      throw new ProviderInstanceConfigurationError(
        `Provider "${id}" is missing required secrets: ${missing.join(", ")}.`,
      );
    }
  }

  async function waitUntilUsable(): Promise<void> {
    if (removed) {
      throw new ProviderInstanceConfigurationError(`Provider "${id}" was removed.`);
    }
    await storage.whenRetired(id);
    claimed ??= storage.claim(id, baseProvider).catch((error: unknown) => {
      claimed = undefined;
      throw error;
    });
    await claimed;
  }

  async function resolve(): Promise<ResolvedRuntime> {
    await waitUntilUsable();
    const settings = parseSettings();
    const instanceDir = override.instanceDir ? await storage.directories.ensure(id) : undefined;
    const ctx = await buildContext(settings, instanceDir);
    assertRequiredSecrets(settings, ctx);
    const resolved = (await hooks?.resolveInstance?.(ctx)) ?? {};
    await hooks?.prepareInstance?.(ctx);
    return {
      resolved,
      runtime: {
        env: resolved.env ?? {},
        unsetEnv: resolved.unsetEnv ?? [],
        args: resolved.args ?? [],
        ...(resolved.credentialBindingKey
          ? { credentialBindingKey: resolved.credentialBindingKey }
          : {}),
      },
    };
  }

  function resolveOnce(): Promise<ResolvedRuntime> {
    if (!pending) {
      const attempt: Promise<ResolvedRuntime> = resolve().catch((error: unknown) => {
        if (pending === attempt) pending = undefined;
        throw error;
      });
      pending = attempt;
    }
    return pending;
  }

  function instanceDirectory(): string | undefined {
    return override.instanceDir ? storage.directories.pathFor(id) : undefined;
  }

  /** Delete both even when the first fails, so one stuck file never keeps the keys. */
  async function removeOwnedState(): Promise<void> {
    const failures: unknown[] = [];
    for (const remove of [
      () => storage.directories.remove(id),
      () => storage.secrets.deleteInstance(id),
    ]) {
      try {
        await remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, `Removing provider instance "${id}" failed.`);
    }
  }

  /**
   * What the provider's cleanup receives. Cleanup also runs for an instance that can no longer
   * launch, such as one whose required key was cleared, and then gets an empty result.
   */
  async function resolvedForCleanup(
    inFlight: Promise<ResolvedRuntime> | undefined,
    ctx: ProviderInstanceContext,
  ): Promise<ResolvedProviderInstance> {
    try {
      return inFlight ? (await inFlight).resolved : ((await hooks?.resolveInstance?.(ctx)) ?? {});
    } catch {
      return {};
    }
  }

  return {
    async resolveRuntime() {
      return (await resolveOnce()).runtime;
    },

    async signInCommand() {
      if (!hooks?.signInCommand) return undefined;
      const { resolved } = await resolveOnce();
      const ctx = await buildContext(parseSettings(), instanceDirectory());
      return hooks.signInCommand(ctx, resolved);
    },

    async describeSettings() {
      if (!hooks?.instanceSettings) return undefined;
      await waitUntilUsable();
      const values = savedSettings();
      return {
        fields: [...fields],
        values: Object.fromEntries(
          Object.entries(values).filter(([key]) => fields.some((field) => field.key === key)),
        ),
        secretStatus: await storage.secrets.secretStatus(id, secretKeys),
      };
    },

    async setSecrets(updates) {
      const unknown = Object.keys(updates).filter((key) => !secretKeySet.has(key));
      if (unknown.length > 0) {
        throw new Error(`Provider "${id}" has no secret fields named: ${unknown.join(", ")}.`);
      }
      await waitUntilUsable();
      await storage.secrets.set(id, updates);
      pending = undefined;
      return storage.secrets.secretStatus(id, secretKeys);
    },

    async cleanup() {
      removed = true;
      // Read before the retirement starts: a launch that begins later must not hold it up.
      const inFlight = pending;
      let hookFailure: { error: unknown } | undefined;
      // Only the deletion blocks a replacement. A provider hook that fails leaves the daemon's
      // files removed, so the failure is reported once they are.
      await storage.retire(id, async () => {
        try {
          const ctx = await buildContext(parseSettings(), instanceDirectory());
          await hooks?.cleanupInstance?.(ctx, await resolvedForCleanup(inFlight, ctx));
        } catch (error) {
          hookFailure = { error };
        }
        pending = undefined;
        await removeOwnedState();
      });
      if (hookFailure) throw hookFailure.error;
    },
  };
}
