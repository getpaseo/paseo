import type {
  ProviderInstanceContext,
  ProviderInstanceHooks,
  ResolvedProviderInstance,
} from "@getpaseo/plugin/server/provider";
import type { JsonValue } from "@getpaseo/protocol/agent-types";
import type {
  ProviderInstanceSettingsSnapshot,
  ProviderOverride,
} from "@getpaseo/protocol/provider-config";
import { createInstanceDirectories, type InstanceDirectories } from "./internal/directories.js";
import {
  ProviderInstanceConfigurationError,
  type InstanceHookAdapter,
  type InstanceHookView,
} from "./internal/hook-adapter.js";
import { createInProcessAdapter } from "./internal/in-process-adapter.js";
import { createInstanceSecrets, type InstanceSecrets } from "./internal/secrets.js";

export { linkStaticEntries, SymlinkUnavailableError } from "./internal/symlinks.js";
export type { StaticEntryResult, StaticEntryStatus } from "./internal/symlinks.js";
export { ProviderInstanceConfigurationError };
export type {
  InstanceHookAdapter,
  InstanceHookInput,
  InstanceHookView,
} from "./internal/hook-adapter.js";

export interface ProviderInstanceStorage {
  directories: InstanceDirectories;
  secrets: InstanceSecrets;
  /**
   * Run the end of instance `id`: deleting what it owns. A new instance that reuses the ID waits
   * for it, so it never reads or loses state that belongs to the instance being removed. Claims
   * of the same ID run in the same queue.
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
  /** How instance directories are created and removed. Defaults to `providers/<id>/` under the home. */
  directories?: InstanceDirectories;
}): ProviderInstanceStorage {
  const queues = new Map<string, Promise<void>>();
  const failed = new Map<string, unknown>();
  const directories = options.directories ?? createInstanceDirectories(options.paseoHome);
  const secrets = createInstanceSecrets(options.paseoHome);

  // Everything that deletes an ID's state runs here, one at a time per ID, so a claim and a
  // retirement of the same ID never interleave.
  function enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const run = previous.then(work);
    const settled: Promise<void> = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (queues.get(id) === settled) queues.delete(id);
      });
    queues.set(id, settled);
    return run;
  }

  return {
    directories,
    secrets,
    retire(id, work) {
      return enqueue(id, async () => {
        try {
          await work();
          failed.delete(id);
        } catch (error) {
          failed.set(id, error);
          throw error;
        }
      });
    },
    claim(id, baseProvider) {
      return enqueue(id, async () => {
        const owner = await secrets.owner(id);
        if (owner === baseProvider) return;
        if (owner !== undefined) {
          await directories.remove(id);
          await secrets.deleteInstance(id);
        }
        await secrets.setOwner(id, baseProvider);
      });
    },
    async whenRetired(id) {
      await (queues.get(id) ?? Promise.resolve());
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
export type ProviderInstanceOverride = Readonly<
  Pick<ProviderOverride, "instanceDir" | "instanceSettings" | "env">
>;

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

export interface CreateInstancePortOptions extends CreateProviderInstancePortInput {
  adapter: InstanceHookAdapter;
}

export interface CreateInProcessInstancePortOptions extends CreateProviderInstancePortInput {
  hooks?: ProviderInstanceHooks;
}

/** The port of an instance whose hooks run in the daemon, validated here against their schema. */
export function createInProcessInstancePort(
  options: CreateInProcessInstancePortOptions,
): ProviderInstancePort {
  const { hooks, ...input } = options;
  return createInstancePort({ ...input, adapter: createInProcessAdapter({ id: input.id, hooks }) });
}

interface ResolvedRuntime {
  runtime: ProviderInstanceRuntime;
  resolved: ResolvedProviderInstance;
}

/** The port of one instance: storage, ownership and sequencing, over hooks the adapter invokes. */
export function createInstancePort(options: CreateInstancePortOptions): ProviderInstancePort {
  const { id, baseProvider, adapter, override, storage } = options;
  const fields = adapter.fields ?? [];
  const secretKeys = fields.filter((field) => field.type === "secret").map((field) => field.key);
  const secretKeySet = new Set(secretKeys);
  let pending: Promise<ResolvedRuntime> | undefined;
  let removed = false;
  let claimed: Promise<void> | undefined;
  // Everything that touches the instance's state while it is live. Cleanup waits for all of it, so
  // a launch that was already running never writes into an ID that has been released.
  const active = new Set<Promise<unknown>>();

  function track<T>(work: Promise<T>): Promise<T> {
    const settled: Promise<unknown> = work
      .catch(() => {})
      .finally(() => {
        active.delete(settled);
      });
    active.add(settled);
    return work;
  }

  function assertNotRemoved(): void {
    if (removed) {
      throw new ProviderInstanceConfigurationError(`Provider "${id}" was removed.`);
    }
  }

  // Secrets reach hooks only through `ctx.secrets`, so a secret saved in the settings is ignored.
  function savedSettings(): Record<string, JsonValue> {
    return Object.fromEntries(
      Object.entries(override.instanceSettings ?? {}).filter(([key]) => !secretKeySet.has(key)),
    );
  }

  async function readView(): Promise<InstanceHookView> {
    return await adapter.contextFor({
      settings: savedSettings(),
      stored: await storage.secrets.get(id),
    });
  }

  function contextFrom(
    view: InstanceHookView,
    instanceDir: string | undefined,
  ): ProviderInstanceContext {
    return {
      id,
      baseProvider,
      ...(instanceDir ? { instanceDir } : {}),
      settings: view.settings,
      secrets: view.secrets,
      env: override.env ?? {},
    };
  }

  function instanceDirectory(): string | undefined {
    return override.instanceDir ? storage.directories.pathFor(id) : undefined;
  }

  async function waitUntilUsable(): Promise<void> {
    assertNotRemoved();
    await storage.whenRetired(id);
    assertNotRemoved();
    claimed ??= storage.claim(id, baseProvider).catch((error: unknown) => {
      claimed = undefined;
      throw error;
    });
    await claimed;
    assertNotRemoved();
  }

  async function resolve(): Promise<ResolvedRuntime> {
    await waitUntilUsable();
    const view = await readView();
    await adapter.assertLaunchable(view);
    assertNotRemoved();
    const instanceDir = override.instanceDir ? await storage.directories.ensure(id) : undefined;
    const ctx = contextFrom(view, instanceDir);
    const resolved = (await adapter.resolve?.(ctx)) ?? {};
    assertNotRemoved();
    await adapter.prepare?.(ctx);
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
    assertNotRemoved();
    if (!pending) {
      const attempt: Promise<ResolvedRuntime> = resolve().catch((error: unknown) => {
        if (pending === attempt) pending = undefined;
        throw error;
      });
      pending = track(attempt);
    }
    return pending;
  }

  /**
   * Run the provider's cleanup with what this instance owns. State recorded under another
   * provider is not this instance's: the hook never sees its secrets or directory.
   */
  async function runCleanupHook(inFlight: Promise<ResolvedRuntime> | undefined): Promise<void> {
    if (!adapter.cleanup) return;
    if ((await storage.secrets.owner(id)) !== baseProvider) return;
    const view = await readView();
    const ctx = contextFrom(view, instanceDirectory());
    await adapter.cleanup(ctx, await resolvedForCleanup(inFlight, view, ctx));
  }

  /**
   * What the provider's cleanup receives. Cleanup also runs for an instance that can no longer
   * launch, such as one whose required key was cleared: its resolve hook is not run, and cleanup
   * gets an empty result.
   */
  async function resolvedForCleanup(
    inFlight: Promise<ResolvedRuntime> | undefined,
    view: InstanceHookView,
    ctx: ProviderInstanceContext,
  ): Promise<ResolvedProviderInstance> {
    try {
      if (inFlight) return (await inFlight).resolved;
      await adapter.assertLaunchable(view);
      return (await adapter.resolve?.(ctx)) ?? {};
    } catch {
      return {};
    }
  }

  /**
   * Delete the directory and the secrets even when one fails, so one stuck file never keeps the
   * keys. A directory that cannot be deleted leaves the ID marked, so whichever provider claims it
   * next removes the directory first, including after a daemon restart.
   */
  async function removeOwnedState(): Promise<void> {
    const failures: unknown[] = [];
    let directoryRemoved = true;
    try {
      await storage.directories.remove(id);
    } catch (error) {
      directoryRemoved = false;
      failures.push(error);
    }
    try {
      await (directoryRemoved ? storage.secrets.deleteInstance(id) : storage.secrets.abandon(id));
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, `Removing provider instance "${id}" failed.`);
    }
  }

  return {
    async resolveRuntime() {
      return (await resolveOnce()).runtime;
    },

    async signInCommand() {
      if (!adapter.signInCommand) return undefined;
      const { resolved } = await resolveOnce();
      const ctx = contextFrom(await readView(), instanceDirectory());
      return adapter.signInCommand(ctx, resolved);
    },

    async describeSettings() {
      if (!adapter.fields) return undefined;
      await waitUntilUsable();
      return {
        fields: [...fields],
        values: Object.fromEntries(
          Object.entries(savedSettings()).filter(([key]) =>
            fields.some((field) => field.key === key),
          ),
        ),
        secretStatus: await storage.secrets.secretStatus(id, secretKeys),
      };
    },

    async setSecrets(updates) {
      const unknown = Object.keys(updates).filter((key) => !secretKeySet.has(key));
      if (unknown.length > 0) {
        throw new Error(`Provider "${id}" has no secret fields named: ${unknown.join(", ")}.`);
      }
      return track(
        (async () => {
          await waitUntilUsable();
          await storage.secrets.set(id, updates);
          pending = undefined;
          return storage.secrets.secretStatus(id, secretKeys);
        })(),
      );
    },

    async cleanup() {
      removed = true;
      // Read before the retirement starts: a launch that begins later must not hold it up.
      const inFlight = pending;
      let hookFailure: { error: unknown } | undefined;
      // Only the deletion blocks a replacement. A provider hook that fails leaves the daemon's
      // files removed, so the failure is reported once they are.
      await storage.retire(id, async () => {
        // A launch already under way finishes first; nothing it wrote survives the deletion below.
        await Promise.all(active);
        try {
          await runCleanupHook(inFlight);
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
