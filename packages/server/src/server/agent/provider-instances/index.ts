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
import {
  ProviderInstanceConfigurationError,
  type InstanceHookAdapter,
  type InstanceHookView,
} from "./internal/hook-adapter.js";
import { missingRequiredSecrets } from "./internal/fields.js";
import { createInProcessAdapter } from "./internal/in-process-adapter.js";
import { createWorkerInstanceAdapter } from "./internal/worker-adapter.js";
import type { WorkerInstanceCall, WorkerInstanceMetadata } from "./worker.js";
import {
  createProviderInstanceStorage,
  type InstanceState,
  type OwnedInstanceAccess,
  type ProviderInstanceStorage,
} from "./internal/storage.js";

export { applyInstanceRuntime, createInstanceRuntimeClient } from "./internal/runtime-client.js";
export type { InstanceRuntimeClientOptions } from "./internal/runtime-client.js";
export type { WorkerInstanceCall, WorkerInstanceMetadata } from "./worker.js";
export { linkStaticEntries, SymlinkUnavailableError } from "./internal/symlinks.js";
export type { StaticEntryResult, StaticEntryStatus } from "./internal/symlinks.js";
export { createProviderInstanceStorage, ProviderInstanceConfigurationError };
export type { InstanceState, OwnedInstanceAccess, ProviderInstanceStorage };
export type {
  InstanceHookAdapter,
  InstanceHookInput,
  InstanceHookView,
} from "./internal/hook-adapter.js";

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

/**
 * Delete the saved files and secrets of an instance that has no live port, such as a plugin's own
 * ID while the plugin is offline. The provider's cleanup hook cannot run without the plugin, so
 * only what the daemon stored is removed.
 */
export function removeSavedInstance(
  input: Pick<CreateProviderInstancePortInput, "id" | "baseProvider" | "storage">,
): Promise<void> {
  return createInProcessInstancePort({ ...input, override: {} }).cleanup();
}

export interface CreateWorkerInstancePortOptions extends CreateProviderInstancePortInput {
  metadata: WorkerInstanceMetadata;
  call: WorkerInstanceCall;
}

/** The port of an instance whose hooks run in a plugin's worker, which validates its settings. */
export function createWorkerInstancePort(
  options: CreateWorkerInstancePortOptions,
): ProviderInstancePort {
  const { metadata, call, ...input } = options;
  return createInstancePort({
    ...input,
    adapter: createWorkerInstanceAdapter({ id: input.id, metadata, call }),
  });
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
  // Claimed on first use: building a port must not displace the one in service for this ID, since
  // a rebuilt registry keeps the old definition of every provider that did not change.
  let claimed: InstanceState | undefined;
  function state(): InstanceState {
    claimed ??= storage.forInstance(id, baseProvider);
    return claimed;
  }
  function assertNotRemoved(): void {
    if (state().isRetired()) {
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
      stored: await state().readSecrets(),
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
    return override.instanceDir ? state().directoryPath() : undefined;
  }

  function assertLaunchable(view: InstanceHookView): void {
    const missing = missingRequiredSecrets(fields, view.settings, view.secrets);
    if (missing.length > 0) {
      throw new ProviderInstanceConfigurationError(
        `Provider "${id}" is missing required secrets: ${missing.join(", ")}.`,
      );
    }
  }

  async function resolve(): Promise<ResolvedRuntime> {
    const view = await readView();
    assertLaunchable(view);
    assertNotRemoved();
    const instanceDir = override.instanceDir ? await state().ensureDirectory() : undefined;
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
      pending = state().track(attempt);
    }
    return pending;
  }

  /**
   * Run the provider's cleanup with what this instance owns. State recorded under another
   * provider is not this instance's: the hook never sees its secrets or directory.
   */
  async function runCleanupHook(
    inFlight: Promise<ResolvedRuntime> | undefined,
    owned: OwnedInstanceAccess,
  ): Promise<void> {
    if (!adapter.cleanup) return;
    const stored = await owned.readSecrets();
    if (!stored) return;
    const view = await adapter.contextFor({ settings: savedSettings(), stored });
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
      assertLaunchable(view);
      return (await adapter.resolve?.(ctx)) ?? {};
    } catch {
      return {};
    }
  }

  return {
    async resolveRuntime() {
      return (await resolveOnce()).runtime;
    },

    async signInCommand() {
      if (!adapter.signInCommand) return undefined;
      const signInCommand = adapter.signInCommand;
      return state().track(
        (async () => {
          const { resolved } = await resolveOnce();
          const ctx = contextFrom(await readView(), instanceDirectory());
          return signInCommand(ctx, resolved);
        })(),
      );
    },

    async describeSettings() {
      if (!adapter.fields) return undefined;
      return {
        fields: [...fields],
        values: Object.fromEntries(
          Object.entries(savedSettings()).filter(([key]) =>
            fields.some((field) => field.key === key),
          ),
        ),
        secretStatus: await state().secretStatus(secretKeys),
      };
    },

    async setSecrets(updates) {
      const unknown = Object.keys(updates).filter((key) => !secretKeySet.has(key));
      if (unknown.length > 0) {
        throw new Error(`Provider "${id}" has no secret fields named: ${unknown.join(", ")}.`);
      }
      return state().track(
        (async () => {
          await state().setSecrets(updates);
          pending = undefined;
          return state().secretStatus(secretKeys);
        })(),
      );
    },

    async cleanup() {
      // Read before the retirement starts: a launch that begins later must not hold it up.
      const inFlight = pending;
      // Only the deletion blocks a replacement. A provider hook that fails leaves the daemon's
      // files removed, and the failure is reported once they are.
      await state().retire(async (owned) => {
        try {
          await runCleanupHook(inFlight, owned);
        } finally {
          pending = undefined;
        }
      });
    },
  };
}
